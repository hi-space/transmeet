"""Validate the standalone deployment plan without creating AWS resources."""
import copy
import importlib.util
import os
from pathlib import Path
import subprocess
import sys

import boto3
from botocore.exceptions import ClientError
from botocore.validate import validate_parameters
import pytest

SAMPLE = Path(__file__).resolve().parents[1]
MODEL = "nemotron"
REGION = "ap-northeast-2"
IMAGE = f"123456789012.dkr.ecr.{REGION}.amazonaws.com/sample-{MODEL}-streaming@sha256:" + "a" * 64
ROLE = "arn:aws:iam::123456789012:role/sample-execution"


@pytest.fixture
def deploy():
    spec = importlib.util.spec_from_file_location("sample_deploy", SAMPLE / "deploy.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_plan_is_valid_for_the_sagemaker_api_and_keeps_one_warm_instance(deploy):
    plan = deploy.make_plan(IMAGE, ROLE)
    assert plan["endpoint"]["EndpointName"] == f"sample-{MODEL}-streaming"
    assert plan["model"]["PrimaryContainer"]["Image"] == IMAGE
    assert plan["model"]["ExecutionRoleArn"] == ROLE
    assert plan["model"]["EnableNetworkIsolation"] is True
    variant = plan["endpoint_config"]["ProductionVariants"][0]
    assert variant["InitialInstanceCount"] == 1
    assert variant["ModelName"] == plan["model"]["ModelName"]
    client = boto3.client("sagemaker", region_name=REGION,
                         aws_access_key_id="testing", aws_secret_access_key="testing")
    for key, operation in [
        ("model", "CreateModel"), ("endpoint_config", "CreateEndpointConfig"),
        ("endpoint", "CreateEndpoint"),
    ]:
        validate_parameters(plan[key], client.meta.service_model.operation_model(operation).input_shape)


@pytest.mark.parametrize("endpoint", ["production-endpoint", "whisper-large", "transmeet-qwen-streaming"])
def test_unrelated_endpoint_names_are_rejected(deploy, endpoint):
    with pytest.raises(ValueError):
        deploy.make_plan(IMAGE, ROLE, endpoint=endpoint)


class SageMaker:
    def __init__(self):
        self.models, self.configs, self.endpoints, self.changes = {}, {}, {}, []

    def get(self, records, key):
        if key not in records:
            raise ClientError({"Error": {"Code": "ValidationException",
                                       "Message": "Could not find resource"}}, "Describe")
        return records[key]

    def describe_model(self, ModelName):
        return self.get(self.models, ModelName)

    def describe_endpoint_config(self, EndpointConfigName):
        return self.get(self.configs, EndpointConfigName)

    def describe_endpoint(self, EndpointName):
        return self.get(self.endpoints, EndpointName)

    def create_model(self, **values):
        self.models[values["ModelName"]] = copy.deepcopy(values)
        self.changes.append("model")

    def create_endpoint_config(self, **values):
        self.configs[values["EndpointConfigName"]] = copy.deepcopy(values)
        self.changes.append("config")

    def create_endpoint(self, **values):
        self.endpoints[values["EndpointName"]] = {
            **copy.deepcopy(values), "EndpointStatus": "InService",
        }
        self.changes.append("endpoint")

    def update_endpoint(self, **values):
        self.endpoints[values["EndpointName"]].update(copy.deepcopy(values))
        self.changes.append("update")


def test_repeated_apply_is_idempotent_and_image_replacement_requires_update(deploy):
    service = SageMaker()
    plan = deploy.make_plan(IMAGE, ROLE)
    deploy.apply_plan(service, plan)
    deploy.apply_plan(service, plan)
    assert service.changes == ["model", "config", "endpoint"]
    changed = deploy.make_plan(IMAGE.replace("a" * 64, "b" * 64), ROLE)
    with pytest.raises(ValueError):
        deploy.apply_plan(service, changed)
    assert service.changes == ["model", "config", "endpoint"]
    deploy.apply_plan(service, changed, update=True)
    assert service.endpoints[plan["endpoint"]["EndpointName"]]["EndpointConfigName"] == changed["endpoint"]["EndpointConfigName"]
    assert service.changes == ["model", "config", "endpoint", "model", "config", "update"]


def test_cli_help_does_not_depend_on_the_current_directory():
    result = subprocess.run([sys.executable, str(SAMPLE / "deploy.py"), "--help"],
                            cwd="/tmp", text=True, capture_output=True, timeout=10)
    assert result.returncode == 0, result.stderr
    assert "--apply" in result.stdout and "--image" in result.stdout
