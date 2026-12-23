# ASR On-Demand Samples Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add demand-based GPU provisioning to the existing single-folder Qwen, Whisper, and Nemotron sharing samples.

**Architecture:** Preserve the current single-model bidirectional streaming endpoints. `deploy.py --on-demand` prepares only model definitions and endpoint configurations. A local lifecycle helper creates the endpoint, waits for readiness, and removes only its own session endpoint after the README example finishes. Native inference-component scale-to-zero is documented separately as an unverified combination with this streaming API.

**Tech Stack:** Python 3.12, boto3, the existing SageMaker HTTP/2 SDK, pytest, Markdown.

**Spec:** The user approved adding provisioning configuration, startup handling, and documentation after asking about zero idle instances. The delivery remains `sample/sagemaker-streaming-asr/` as one folder.

## Global Constraints

- Modify only sharing samples and new planning/scratch files; preserve concurrent changes elsewhere in the repository.
- Preserve warm mode as the default and preserve inference code.
- No live AWS resource creation, deletion, inference, or image build during this task.
- Do not label endpoint deletion/recreation as native autoscaling or set an unsupported initial instance count of zero.
- Validate configuration, region, sample endpoint namespace, and session ownership before destructive operations.
- Automatic session mode refuses to borrow an already-running endpoint.
- A process kill or failed cleanup may leave a resource running; provide status/stop recovery commands.
- Keep all files needed by each model within that model directory and retain the one-folder handoff.

## Review Focus

- A prepare-only deployment must not create, update, or delete an endpoint.
- An endpoint that belongs to another session or uses another configuration must never be removed automatically.
- Startup failure, timeout, and failed inference must trigger bounded cleanup of owned resources.
- SDK credentials must be resolved after the potentially long startup wait.
- README examples, permissions, source manifests, and verification claims must match the implemented lifecycle.

### Task 1: Prepare-only deployment

- [x] Write failing tests for endpoint-free preparation and refusal to silently stop existing endpoints.
- [x] Add `--on-demand`, recorded deployment mode/region, and prepare-only `apply_plan` behavior to each model.
- [x] Run the existing and new deployment tests.

### Task 2: Endpoint lifecycle

- [x] Write tests for readiness, idempotent manual startup, ownership, races, startup failure, timeout, and cleanup.
- [x] Add `endpoint_lifecycle.py` to each sample with `status`, `start`, `stop`, and an exclusive session context.
- [x] Validate against simulated SageMaker boundaries and real SDK input shapes without network calls.

### Task 3: README integration

- [x] Add the on-demand deployment/invocation/recovery instructions and scoped caller permissions.
- [x] Extend the README snippet with input validation before provisioning and cleanup after SDK closure.
- [x] Document native scale-to-zero prerequisites and the unverified streaming compatibility, with official sources and dates.
- [x] Add settings and snippet integration tests.

### Task 4: Verify and hand off

- [x] Run the full sample suites and check documentation blocks/relative links.
- [x] Obtain an independent read-only review and resolve actionable issues.
- [x] Update source manifests and verification records.
- [x] Remove generated caches and check the final single-folder handoff.
