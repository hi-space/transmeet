"""On-demand behavior at the real deployment/lifecycle API boundaries."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

from botocore.exceptions import ClientError
import pytest

SAMPLE = Path(__file__).resolve().parents[1]
MODEL = json.loads((SAMPLE / "SOURCE.json").read_text())["model"]
REGION = "us-east-1" if MODEL == "whisper" else "ap-northeast-2"


def load(name):
    path = SAMPLE / f"{name}.py"
    assert path.exists(), f"Missing on-demand module: {name}"
    spec = importlib.util.spec_from_file_location(f"{MODEL}_{name}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def plan():
    deploy = load("deploy")
    image = f"123456789012.dkr.ecr.{REGION}.amazonaws.com/sample-{MODEL}@sha256:" + "a" * 64
    result = deploy.make_plan(image, "arn:aws:iam::123456789012:role/sample-execution")
    result.update(deployment_mode="on-demand", region=REGION)
    return result


def missing():
    return ClientError({"Error": {"Code": "ValidationException", "Message": "Could not find resource"}}, "Describe")


class Service:
    def __init__(self, plan, *, startup="ready", existing=False, race=False):
        self.plan = copy.deepcopy(plan)
        self.models = {}
        self.configs = {}
        self.endpoint = None
        self.tags = []
        self.changes = []
        self.startup = startup
        self.race = race
        self.polls = 0
        if existing:
            self._create(self.plan["endpoint"], [])
            self.endpoint["EndpointStatus"] = "InService"
            self.endpoint["ProductionVariants"] = [{"CurrentInstanceCount": 1}]

    def _get(self, records, name):
        if name not in records:
            raise missing()
        return records[name]

    def describe_model(self, ModelName):
        return self._get(self.models, ModelName)

    def describe_endpoint_config(self, EndpointConfigName):
        return self._get(self.configs, EndpointConfigName)

    def create_model(self, **values):
        self.models[values["ModelName"]] = copy.deepcopy(values)
        self.changes.append("model")

    def create_endpoint_config(self, **values):
        self.configs[values["EndpointConfigName"]] = copy.deepcopy(values)
        self.changes.append("config")

    def _create(self, values, tags):
        self.endpoint = {
            "EndpointName": values["EndpointName"],
            "EndpointConfigName": values["EndpointConfigName"],
            "EndpointArn": f"arn:aws:sagemaker:{REGION}:123456789012:endpoint/{values['EndpointName']}",
            "EndpointStatus": "Creating",
            "ProductionVariants": [{"CurrentInstanceCount": 0}],
        }
        self.tags = copy.deepcopy(tags)
        self.polls = 0

    def create_endpoint(self, **values):
        if self.race:
            self._create(values, [{"Key": "SampleSessionId", "Value": "another-client"}])
            self.changes.append("other-client-created")
            raise ClientError({"Error": {"Code": "ValidationException", "Message": "Endpoint already exists"}}, "CreateEndpoint")
        assert self.endpoint is None
        self._create(values, values.get("Tags", []))
        self.changes.append("create")

    def describe_endpoint(self, EndpointName):
        assert EndpointName == self.plan["endpoint"]["EndpointName"]
        if self.endpoint is None:
            raise missing()
        self.polls += 1
        if self.endpoint["EndpointStatus"] == "Deleting" and self.polls >= 2:
            self.endpoint = None
            raise missing()
        if self.endpoint["EndpointStatus"] == "Creating" and self.polls >= 2:
            if self.startup == "ready":
                self.endpoint["EndpointStatus"] = "InService"
                self.endpoint["ProductionVariants"] = [{"CurrentInstanceCount": 1}]
            elif self.startup == "failed":
                self.endpoint.update(EndpointStatus="Failed", FailureReason="GPU startup failed")
        return copy.deepcopy(self.endpoint)

    def delete_endpoint(self, EndpointName):
        assert EndpointName == self.plan["endpoint"]["EndpointName"]
        self.changes.append("delete")
        self.endpoint["EndpointStatus"] = "Deleting"
        self.polls = 0

    def list_tags(self, ResourceArn):
        assert ResourceArn == self.endpoint["EndpointArn"]
        return {"Tags": copy.deepcopy(self.tags)}


class Clock:
    def __init__(self):
        self.time = 0.0

    def now(self):
        return self.time

    def sleep(self, seconds):
        self.time += seconds


def controller(plan, service):
    clock = Clock()
    return load("endpoint_lifecycle").EndpointLifecycle(
        plan, REGION, client=service, timeout=3, poll_seconds=1,
        clock=clock.now, sleep=clock.sleep,
    )


def prepare(plan, service):
    service.models[plan["model"]["ModelName"]] = copy.deepcopy(plan["model"])
    service.configs[plan["endpoint_config"]["EndpointConfigName"]] = copy.deepcopy(plan["endpoint_config"])


def test_prepare_only_has_no_endpoint_side_effect(plan):
    service = Service(plan)
    load("deploy").apply_plan(service, plan, prepare_only=True)
    assert service.changes == ["model", "config"]
    assert service.endpoint is None
    load("deploy").apply_plan(service, plan, prepare_only=True)
    assert service.changes == ["model", "config"]


def test_prepare_only_refuses_to_replace_or_stop_existing_endpoint(plan):
    service = Service(plan, existing=True)
    with pytest.raises(ValueError, match="existing|running"):
        load("deploy").apply_plan(service, plan, prepare_only=True)
    assert service.changes == []
    assert service.endpoint is not None


def test_manual_start_waits_for_one_ready_instance_and_can_be_reused(plan):
    service = Service(plan)
    prepare(plan, service)
    lifecycle = controller(plan, service)
    state = lifecycle.start()
    assert state["EndpointStatus"] == "InService"
    assert state["ProductionVariants"] == [{"CurrentInstanceCount": 1}]
    lifecycle.start()
    assert service.changes == ["create"]


def test_exclusive_session_cleans_up_only_endpoint_after_success(plan):
    service = Service(plan)
    prepare(plan, service)
    with controller(plan, service).session():
        assert service.endpoint["EndpointStatus"] == "InService"
    assert service.endpoint is None
    assert service.changes == ["create", "delete"]
    assert len(service.models) == len(service.configs) == 1


def test_inference_failure_still_releases_own_endpoint(plan):
    service = Service(plan)
    prepare(plan, service)
    with pytest.raises(RuntimeError, match="inference failed"):
        with controller(plan, service).session():
            raise RuntimeError("inference failed")
    assert service.endpoint is None
    assert service.changes == ["create", "delete"]


@pytest.mark.parametrize("startup, error", [("failed", RuntimeError), ("stuck", TimeoutError)])
def test_startup_failure_or_timeout_releases_own_endpoint(plan, startup, error):
    service = Service(plan, startup=startup)
    prepare(plan, service)
    with pytest.raises(error):
        with controller(plan, service).session():
            pytest.fail("Unready endpoint must never reach inference")
    assert service.endpoint is None
    assert service.changes == ["create", "delete"]


def test_session_refuses_existing_endpoint_without_deleting_it(plan):
    service = Service(plan, existing=True)
    prepare(plan, service)
    with pytest.raises(RuntimeError, match="already|existing"):
        with controller(plan, service).session():
            pytest.fail("Existing endpoint cannot be borrowed by an exclusive session")
    assert service.endpoint is not None
    assert service.changes == []


def test_create_race_cannot_delete_another_clients_endpoint(plan):
    service = Service(plan, race=True)
    prepare(plan, service)
    with pytest.raises(ClientError, match="already exists"):
        with controller(plan, service).session():
            pytest.fail("Lost creation race")
    assert service.endpoint is not None
    assert service.changes == ["other-client-created"]


def test_stop_rejects_configuration_mismatch(plan):
    service = Service(plan, existing=True)
    service.endpoint["EndpointConfigName"] = "someone-elses-config"
    with pytest.raises(RuntimeError, match="configuration"):
        controller(plan, service).stop()
    assert service.changes == []


def test_missing_endpoint_stop_is_idempotent(plan):
    service = Service(plan)
    assert controller(plan, service).stop() is False
    assert service.changes == []


def test_start_refuses_missing_or_different_prepared_configuration(plan):
    service = Service(plan)
    lifecycle = controller(plan, service)
    with pytest.raises((ValueError, RuntimeError, ClientError)):
        lifecycle.start()
    prepare(plan, service)
    service.configs[plan["endpoint_config"]["EndpointConfigName"]]["ProductionVariants"][0]["ModelName"] = "different-model"
    with pytest.raises((ValueError, RuntimeError)):
        lifecycle.start()
    assert service.changes == []


@pytest.mark.parametrize("change", [
    {"deployment_mode": "warm"}, {"region": "eu-west-1"},
    {"endpoint": {"EndpointName": "production-endpoint", "EndpointConfigName": "production-config"}},
])
def test_wrong_mode_region_and_namespace_fail_before_api_calls(plan, change):
    invalid = {**plan, **change}
    with pytest.raises(ValueError):
        controller(invalid, Service(plan))


@pytest.mark.parametrize("incompatible_update", [False, True])
def test_cli_records_mode_region_and_rejects_on_demand_updates(tmp_path, incompatible_update):
    region = "us-east-1" if MODEL == "nemotron" else REGION
    image = f"123456789012.dkr.ecr.{region}.amazonaws.com/sample-{MODEL}@sha256:" + "a" * 64
    record = tmp_path / "plan.json"
    args = [
        sys.executable, str(SAMPLE / "deploy.py"),
        "--image", image, "--role", "arn:aws:iam::123456789012:role/sample-execution",
        "--region", region, "--on-demand", "--record", str(record),
    ]
    if incompatible_update:
        args.append("--update")
    environment = {
        **os.environ, "AWS_ACCESS_KEY_ID": "testing", "AWS_SECRET_ACCESS_KEY": "testing",
        "AWS_EC2_METADATA_DISABLED": "true", "PYTHONDONTWRITEBYTECODE": "1",
    }
    for key in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SESSION_TOKEN"):
        environment.pop(key, None)
    result = subprocess.run(args, cwd=tmp_path, env=environment,
                            capture_output=True, text=True, timeout=15)
    if incompatible_update:
        assert result.returncode != 0
        assert "cannot be combined" in result.stderr
        assert not record.exists()
    else:
        assert result.returncode == 0, result.stderr
        saved = json.loads(record.read_text())
        assert saved["deployment_mode"] == "on-demand"
        assert saved["region"] == region
        assert saved["endpoint"]["EndpointName"] == f"sample-{MODEL}-streaming"


def test_automatic_cleanup_leaves_an_endpoint_with_changed_ownership(plan):
    service = Service(plan)
    prepare(plan, service)
    with controller(plan, service).session():
        service.tags = [{"Key": "SampleSessionId", "Value": "new-owner"}]
    assert service.endpoint is not None
    assert service.changes == ["create"]


def test_cleanup_error_is_visible_without_hiding_inference_failure(plan, capsys):
    service = Service(plan)
    prepare(plan, service)

    def deny_delete(**kwargs):
        raise ClientError({"Error": {"Code": "AccessDeniedException", "Message": "denied"}}, "DeleteEndpoint")

    service.delete_endpoint = deny_delete
    with pytest.raises(RuntimeError, match="original inference error"):
        with controller(plan, service).session():
            raise RuntimeError("original inference error")
    assert service.endpoint is not None
    assert "cleanup failed" in capsys.readouterr().err


@pytest.mark.parametrize("field", ["timeout", "poll_seconds"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_wait_settings_must_be_finite_before_api_calls(plan, field, value):
    service = Service(plan)
    with pytest.raises(ValueError):
        load("endpoint_lifecycle").EndpointLifecycle(plan, REGION, client=service, **{field: value})
    assert service.changes == []


def test_resource_disappearing_during_ownership_read_is_successful_cleanup(plan):
    service = Service(plan)
    prepare(plan, service)
    original_tags = service.list_tags

    def tags(**kwargs):
        if service.endpoint["EndpointStatus"] == "Deleting":
            service.endpoint = None
            raise missing()
        return original_tags(**kwargs)

    service.list_tags = tags
    with controller(plan, service).session():
        pass
    assert service.endpoint is None
    assert service.changes == ["create", "delete"]


def test_transient_ownership_read_is_retried_before_deletion(plan):
    service = Service(plan)
    prepare(plan, service)
    original_tags = service.list_tags
    attempts = []

    def tags(**kwargs):
        attempts.append(1)
        if len(attempts) == 1:
            assert "delete" not in service.changes
            raise missing()
        return original_tags(**kwargs)

    service.list_tags = tags
    with controller(plan, service).session():
        pass
    assert service.endpoint is None
    assert len(attempts) >= 2
    assert service.changes == ["create", "delete"]


def test_unverifiable_ownership_times_out_without_deletion(plan):
    service = Service(plan)
    prepare(plan, service)

    def tags(**kwargs):
        raise missing()

    service.list_tags = tags
    with pytest.raises(TimeoutError, match="ownership"):
        with controller(plan, service).session():
            pass
    assert service.endpoint is not None
    assert service.changes == ["create"]
