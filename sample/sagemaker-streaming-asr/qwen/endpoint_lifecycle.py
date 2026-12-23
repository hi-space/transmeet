"""Create/delete a sample endpoint on demand; not native scale-to-zero."""
import argparse
import copy
from contextlib import contextmanager
import json
import math
from pathlib import Path
import re
import sys
import time
import uuid

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

SESSION_TAG = "SampleSessionId"


def _missing(error):
    code = error.response["Error"]["Code"]
    return code in ("ValidationException", "ResourceNotFound", "ResourceNotFoundException") and any(
        text in str(error).lower() for text in ("could not find", "not found", "does not exist")
    )


def _matches(actual, expected):
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            key == "Tags" or _matches(actual.get(key), value) for key, value in expected.items()
        )
    if isinstance(expected, list):
        return isinstance(actual, list) and len(actual) == len(expected) and all(
            _matches(left, right) for left, right in zip(actual, expected)
        )
    return actual == expected


class EndpointLifecycle:
    """Manage only the endpoint described by a recorded on-demand plan."""

    def __init__(
        self, plan, region, *, client=None, expected_endpoint=None,
        timeout=3600, poll_seconds=15, clock=time.monotonic, sleep=time.sleep,
    ):
        if plan.get("deployment_mode") != "on-demand":
            raise ValueError("Use a plan recorded by deploy.py --on-demand")
        if not region or plan.get("region") != region:
            raise ValueError("The requested region must match the recorded plan")
        try:
            endpoint = plan["endpoint"]
            name = endpoint["EndpointName"]
            configuration = plan["endpoint_config"]
            config_name = configuration["EndpointConfigName"]
            variants = configuration["ProductionVariants"]
            if not re.fullmatch(r"sample-(qwen|whisper|nemotron)-streaming(?:-[a-z0-9-]{1,25})?", name):
                raise ValueError("Only sample streaming endpoints can be managed")
            if expected_endpoint is not None and expected_endpoint != name:
                raise ValueError("ENDPOINT does not match the recorded plan")
            if endpoint["EndpointConfigName"] != config_name or len(variants) != 1:
                raise ValueError("Inconsistent endpoint configuration in plan")
            if variants[0]["ModelName"] != plan["model"]["ModelName"]:
                raise ValueError("Inconsistent model in plan")
        except (KeyError, TypeError) as error:
            raise ValueError("Incomplete deployment plan") from error
        if not all(math.isfinite(value) and value > 0 for value in (timeout, poll_seconds)):
            raise ValueError("Timeout and polling interval must be finite and positive")
        self.plan = copy.deepcopy(plan)
        self.name = name
        self.config_name = config_name
        self.timeout = timeout
        self.poll_seconds = poll_seconds
        self.clock = clock
        self.sleep = sleep
        self.client = client if client is not None else boto3.client(
            "sagemaker", region_name=region,
            config=Config(connect_timeout=10, read_timeout=30, retries={"mode": "standard", "max_attempts": 3}),
        )

    @classmethod
    def from_file(cls, path, region, **kwargs):
        return cls(json.loads(Path(path).read_text(encoding="utf-8")), region, **kwargs)

    def _endpoint(self):
        try:
            return self.client.describe_endpoint(EndpointName=self.name)
        except ClientError as error:
            if _missing(error):
                return None
            raise

    def _check_configuration(self, state):
        if state is not None and state.get("EndpointConfigName") != self.config_name:
            raise RuntimeError("Endpoint configuration differs from the recorded plan; refusing to manage it")

    def _check_prepared_resources(self):
        actual = self.client.describe_endpoint_config(EndpointConfigName=self.config_name)
        if not _matches(actual, self.plan["endpoint_config"]):
            raise RuntimeError("Prepared endpoint configuration differs from the recorded plan")

    def _pause(self, deadline, operation):
        remaining = deadline - self.clock()
        if remaining <= 0:
            raise TimeoutError(
                f"{self.name}: {operation} timed out; inspect status and use "
                "endpoint_lifecycle.py stop if a resource remains"
            )
        self.sleep(min(self.poll_seconds, remaining))

    def _wait_ready(self):
        deadline = self.clock() + self.timeout
        previous = None
        while True:
            state = self._endpoint()
            self._check_configuration(state)
            status = state["EndpointStatus"] if state is not None else "NotCreated"
            count = sum(item.get("CurrentInstanceCount", 0) for item in (state or {}).get("ProductionVariants", []))
            if (status, count) != previous:
                print(f"{self.name}: {status}, instances={count}", file=sys.stderr, flush=True)
                previous = (status, count)
            if status == "InService" and count == 1:
                return state
            if status in ("Failed", "OutOfService", "UpdateRollbackFailed"):
                raise RuntimeError((state or {}).get("FailureReason", status))
            self._pause(deadline, "startup")

    def status(self):
        state = self._endpoint()
        self._check_configuration(state)
        return {
            "EndpointName": self.name,
            "EndpointStatus": state["EndpointStatus"] if state is not None else "NotCreated",
            "CurrentInstanceCount": sum(
                item.get("CurrentInstanceCount", 0) for item in (state or {}).get("ProductionVariants", [])
            ),
        }

    def start(self):
        """Explicit manual start; a matching existing endpoint can be reused."""
        state = self._endpoint()
        self._check_configuration(state)
        self._check_prepared_resources()
        if state is None:
            self.client.create_endpoint(**self.plan["endpoint"])
        return self._wait_ready()

    def _owned(self, state, token, deadline):
        arguments = {"ResourceArn": state["EndpointArn"]}
        while True:
            try:
                page = self.client.list_tags(**arguments)
            except ClientError as error:
                if not _missing(error):
                    raise
                # Deletion may finish after DescribeEndpoint but before ListTags.
                current = self._endpoint()
                if current is None:
                    return False
                self._check_configuration(current)
                self._pause(deadline, "ownership verification")
                arguments = {"ResourceArn": current["EndpointArn"]}
                continue
            for tag in page.get("Tags", []):
                if tag["Key"] == SESSION_TAG:
                    return tag["Value"] == token
            if not page.get("NextToken"):
                return False
            arguments["NextToken"] = page["NextToken"]

    def stop(self, *, owner_token=None):
        """Delete only this endpoint; retain the reusable model and configuration."""
        deadline = self.clock() + self.timeout
        state = self._endpoint()
        if state is None:
            return False
        self._check_configuration(state)
        if owner_token is not None and not self._owned(state, owner_token, deadline):
            return False
        if state["EndpointStatus"] != "Deleting":
            self.client.delete_endpoint(EndpointName=self.name)
        while True:
            state = self._endpoint()
            if state is None:
                return True
            self._check_configuration(state)
            # Another process may recreate the name after this endpoint is gone.
            if owner_token is not None and not self._owned(state, owner_token, deadline):
                return True
            self._pause(deadline, "deletion")

    @contextmanager
    def session(self):
        """Exclusive sample session; never borrow or auto-delete another session."""
        if self._endpoint() is not None:
            raise RuntimeError("An endpoint already exists; use another sample name or explicitly stop it first")
        self._check_prepared_resources()
        token = uuid.uuid4().hex
        endpoint = copy.deepcopy(self.plan["endpoint"])
        endpoint["Tags"] = [
            item for item in endpoint.get("Tags", []) if item["Key"] != SESSION_TAG
        ] + [{"Key": SESSION_TAG, "Value": token}]
        failure = None
        try:
            self.client.create_endpoint(**endpoint)
            self._wait_ready()
            yield self.name
        except BaseException as error:
            failure = error
            raise
        finally:
            try:
                self.stop(owner_token=token)
            except Exception as cleanup_error:
                if failure is None:
                    raise
                print(
                    f"Endpoint cleanup failed: {cleanup_error}. "
                    "Run endpoint_lifecycle.py status and stop to recover.",
                    file=sys.stderr, flush=True,
                )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "start", "stop"))
    parser.add_argument("--plan", type=Path, default=Path("deployment-plan.json"))
    parser.add_argument("--region", required=True)
    parser.add_argument("--timeout", type=float, default=3600)
    arguments = parser.parse_args()
    try:
        lifecycle = EndpointLifecycle.from_file(arguments.plan, arguments.region, timeout=arguments.timeout)
        result = getattr(lifecycle, arguments.action)()
    except (ClientError, OSError, ValueError, RuntimeError, TimeoutError) as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, indent=2, default=str))


if __name__ == "__main__":
    main()
