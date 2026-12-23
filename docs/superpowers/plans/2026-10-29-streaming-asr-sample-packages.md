# Streaming ASR Sample Packages Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Package Qwen, Whisper, and Nemotron SageMaker streaming samples as three standalone ZIPs and one combined ZIP, with Korean deployment READMEs.

**Architecture:** Copy each model's inference package and deployment script into an independent sample directory. Preserve the Docker build context and model runtime behavior, use sample resource names, and embed an executable audio send/receive example in each README without importing the TransMeet backend.

**Tech Stack:** Python 3.11+, Docker, AWS CLI v2, boto3, SageMaker Runtime HTTP/2 SDK, Markdown, ZIP.

**Spec:** User requests in this conversation: collect each model's sample code, write a README with deployment instructions, produce ZIPs, and put the audio send/receive code in a README snippet.

## Global Constraints

- The original deployment and inference files remain unchanged.
- Each model ZIP works without files from either other model or the TransMeet application.
- Include no account credentials, private configuration, deployment records, model weights, recordings, virtual environments, or caches.
- Preserve tested model/dependency versions and documented region restrictions.
- Use sample endpoint names; no examples target the application's production endpoint.
- No AWS resource creation, image pushes, model invocations, or paid deployment during packaging.
- Document the verification boundary: local package/protocol checks versus a live GPU deployment.

## Review Focus

- Docker COPY paths and relative imports resolve after extracting one ZIP alone.
- ECR image digests, execution-role input, region restrictions, and endpoint names agree across commands and scripts.
- The README snippet handles fragmented UTF-8 responses, a short final audio frame, final decoder flushing, and model errors.
- Setup instructions distinguish deployment/caller permissions from the SageMaker execution role.
- Cleanup uses recorded sample resources and does not select unrelated production resources.

### Task 1: Prepare standalone model samples

- [x] Create `sample/sagemaker-streaming-asr/{qwen,whisper,nemotron}/`.
- [x] Copy each deployment script, `inference/__init__.py`, and the complete corresponding inference package.
- [x] Adjust only sample naming and packaging inputs, recording differences from the original source.
- [x] Add minimal deployment/client dependency files and Docker build exclusions.

### Task 2: Document and exercise audio streaming

- [x] Build a self-contained README snippet for PCM16 mono 16 kHz WAV input and streamed JSON responses.
- [x] Test the snippet with simulated SDK input/output boundaries, including fragmented Korean text, model errors, premature close, invalid WAV, and short tail audio.
- [x] Check that the pinned client dependencies install and import in an isolated environment.

### Task 3: Write deployment guides

- [x] Verify the relevant AWS documentation and cite it in the READMEs.
- [x] Write per-model Korean setup, IAM, image build/push, deployment, invocation, update, troubleshooting, and cleanup instructions.
- [x] Add a top-level overview, model behavior comparison, source provenance, and verification notes.
- [x] Check shell blocks and local documentation links.

### Task 4: Validate and archive

- [x] Run local deployment/configuration and inference protocol tests against standalone copies.
- [x] Review the finished package and address concrete findings.
- [x] Create three model ZIPs plus a combined ZIP under `artifacts/sagemaker-streaming-asr/`.
- [x] Extract and validate ZIP integrity, paths, copied dependencies, and absence of private/runtime files.
- [x] Produce SHA-256 checksums and report download links with the actual validation scope.
