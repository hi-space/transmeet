#!/usr/bin/env python3
"""Plan or deploy the isolated, warm Nemotron streaming endpoint.

Default invocation only prints a plan. --apply creates resources; --update
explicitly permits changing this streaming endpoint to a new immutable image.
Existing batch models, endpoints, and inference components are never deleted.
"""
import argparse
import hashlib
import json
import re
import time
from pathlib import Path

import boto3
from botocore.exceptions import ClientError
from botocore.validate import validate_parameters

ARTIFACT = (
    "s3://jumpstart-cache-prod-us-east-1/huggingface-asr/"
    "huggingface-asr-nvidia-nemotron-3-5-asr-streaming-0-6b/"
    "artifacts/inference-prepack/v1.0.2/"
)
INFERENCE_AMI = "al2-ami-sagemaker-inference-gpu-3-1"  # NVIDIA 550 / CUDA 12.4
MODEL_ENV = {
    "MODEL_DIR": "/opt/ml/model",
    "NVIDIA_VISIBLE_DEVICES": "all",
    "NVIDIA_DRIVER_CAPABILITIES": "compute,utility",
}


def make_plan(
    image, role, *, endpoint="sample-nemotron-streaming",
    instance="ml.g5.xlarge", ami=INFERENCE_AMI, fallback_instances=(), artifact_uri=ARTIFACT,
):
    if not re.fullmatch(r"sample-nemotron-streaming(?:-[a-z0-9-]{1,25})?", endpoint):
        raise ValueError("Only a scoped sample-nemotron-streaming endpoint is allowed")
    instances = [instance, *fallback_instances]
    if len(instances) > 5 or len(set(instances)) != len(instances):
        raise ValueError("Instance pools must contain at most five distinct instance types")
    pooled = len(instances) > 1
    placement = {
        "InstancePools": [
            {"InstanceType": value, "Priority": index + 1}
            for index, value in enumerate(instances)
        ],
        "VariantInstanceProvisionTimeoutInSeconds": 600,
    } if pooled else {"InstanceType": instance}
    identity = json.dumps(
        [image, role, endpoint, placement if pooled else instance, artifact_uri, ami, MODEL_ENV],
        separators=(",", ":"), sort_keys=True,
    )
    digest = hashlib.sha256(identity.encode()).hexdigest()[:12]
    name = f"{endpoint[:42]}-{digest}"
    tags = [{"Key": "Application", "Value": "StreamingASRSample"}, {"Key": "SttProvider", "Value": "nemotron-streaming"}]
    return {
        "model": {
            "ModelName": name,
            "ExecutionRoleArn": role,
            "EnableNetworkIsolation": True,
            "PrimaryContainer": {
                "Image": image,
                "ModelDataSource": {"S3DataSource": {
                    "S3Uri": artifact_uri, "S3DataType": "S3Prefix", "CompressionType": "None",
                }},
                "Environment": dict(MODEL_ENV),
            },
            "Tags": tags,
        },
        "endpoint_config": {
            "EndpointConfigName": f"{name}-cfg",
            "ProductionVariants": [{
                "VariantName": "AllTraffic", "ModelName": name,
                "InitialInstanceCount": 1, "InitialVariantWeight": 1.0,
                # g5 has local NVMe; SageMaker rejects an EBS VolumeSizeInGB override.
                **placement,
                **({"InferenceAmiVersion": ami} if ami else {}),
                "ModelDataDownloadTimeoutInSeconds": 1800,
                "ContainerStartupHealthCheckTimeoutInSeconds": 1800,
            }],
            "Tags": tags,
        },
        "endpoint": {
            "EndpointName": endpoint,
            "EndpointConfigName": f"{name}-cfg",
            "Tags": tags,
        },
    }


def _existing(method, **kwargs):
    try:
        return method(**kwargs)
    except ClientError as exc:
        if exc.response["Error"]["Code"] in ("ValidationException", "ResourceNotFound", "ResourceNotFoundException"):
            if any(term in str(exc).lower() for term in ("could not find", "not found", "does not exist")):
                return None
        raise


def _contains(actual, expected):
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            key == "Tags" or _contains(actual.get(key), value) for key, value in expected.items()
        )
    if isinstance(expected, list):
        return isinstance(actual, list) and len(actual) == len(expected) and all(
            _contains(a, b) for a, b in zip(actual, expected)
        )
    return actual == expected


def apply_plan(client, plan, *, update=False, prepare_only=False):
    desired = plan["endpoint"]
    current = _existing(client.describe_endpoint, EndpointName=desired["EndpointName"])
    if prepare_only and current is not None:
        raise ValueError("An existing endpoint must be explicitly stopped before on-demand preparation")
    changed = current and current["EndpointConfigName"] != desired["EndpointConfigName"]
    if changed and not update:
        raise ValueError("Existing endpoint has a different configuration; use --update to change it")
    for key, describe, create, name_key in (
        ("model", client.describe_model, client.create_model, "ModelName"),
        ("endpoint_config", client.describe_endpoint_config, client.create_endpoint_config, "EndpointConfigName"),
    ):
        spec = plan[key]
        existing = _existing(describe, **{name_key: spec[name_key]})
        if existing is None:
            create(**spec)
        elif not _contains(existing, spec):
            raise ValueError(f"Existing {key} has different settings: {spec[name_key]}")
    if prepare_only:
        return desired["EndpointName"]
    if current is None:
        client.create_endpoint(**desired)
    elif changed:
        client.update_endpoint(
            EndpointName=desired["EndpointName"], EndpointConfigName=desired["EndpointConfigName"],
        )
    return desired["EndpointName"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True, help="Immutable ECR image URI, preferably @sha256 digest")
    parser.add_argument("--role", required=True, help="Existing SageMaker execution role ARN")
    parser.add_argument("--endpoint", default="sample-nemotron-streaming")
    parser.add_argument("--instance", default="ml.g5.xlarge")
    parser.add_argument("--fallback-instance", action="append", default=[],
                        help="Additional instance type in fallback priority order (up to four)")
    parser.add_argument("--ami", default=INFERENCE_AMI, help="Inference AMI version, or 'default' for the instance family's default")
    parser.add_argument("--region", default="ap-northeast-2")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--on-demand", action="store_true", help="Prepare model/configuration without creating a GPU endpoint")
    parser.add_argument("--update", action="store_true")
    parser.add_argument("--wait", action="store_true")
    parser.add_argument("--record", type=Path)
    args = parser.parse_args()
    if args.on_demand and args.update:
        parser.error("--on-demand cannot be combined with --update; stop the existing endpoint explicitly")
    artifact = ARTIFACT
    if args.region != "us-east-1":
        metadata = boto3.client("sagemaker", region_name=args.region).describe_hub_content(
            HubName="SageMakerPublicHub", HubContentType="Model",
            HubContentName="huggingface-asr-nvidia-nemotron-3-5-asr-streaming-0-6b",
            HubContentVersion="1.0.2",
        )
        artifact = json.loads(metadata["HubContentDocument"])["HostingArtifactUri"]
    plan = make_plan(
        args.image, args.role, endpoint=args.endpoint, instance=args.instance,
        ami=None if args.ami == "default" else args.ami, fallback_instances=args.fallback_instance,
        artifact_uri=artifact,
    )
    plan.update(deployment_mode="on-demand" if args.on_demand else "warm", region=args.region)
    print(json.dumps(plan, indent=2), flush=True)
    if args.record:
        args.record.parent.mkdir(parents=True, exist_ok=True)
        args.record.write_text(json.dumps(plan, indent=2) + "\n")
    if not args.apply:
        return
    client = boto3.client("sagemaker", region_name=args.region)
    for key, operation in (("model", "CreateModel"), ("endpoint_config", "CreateEndpointConfig"), ("endpoint", "CreateEndpoint")):
        validate_parameters(plan[key], client.meta.service_model.operation_model(operation).input_shape)
    endpoint = apply_plan(client, plan, update=args.update, prepare_only=args.on_demand)
    if args.on_demand:
        print("Model/configuration prepared. No endpoint was created; start it with the on-demand client.")
        return
    if args.wait:
        deadline = time.monotonic() + 2700
        while time.monotonic() < deadline:
            state = client.describe_endpoint(EndpointName=endpoint)
            status = state["EndpointStatus"]
            print(f"{endpoint}: {status}", flush=True)
            if status == "InService":
                return
            if status == "Failed":
                raise RuntimeError(state.get("FailureReason", status))
            time.sleep(20)
        raise TimeoutError("Streaming endpoint is still provisioning")


if __name__ == "__main__":
    main()
