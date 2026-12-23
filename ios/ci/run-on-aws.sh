#!/usr/bin/env bash
# run-on-aws.sh <region>              send the working copy of ios/ and print the build ID
# run-on-aws.sh <region> <build ID>   show progress, or fetch the finished results
set -euo pipefail
cd "$(dirname "$0")/../.."
export AWS_REGION=${1:?usage: run-on-aws.sh <region> [build ID]} AWS_PAGER=
bucket=transmeet-ios-build-$(aws sts get-caller-identity --query Account --output text)-$AWS_REGION
if [ $# -eq 1 ]; then
  work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
  zip -qr "$work/source.zip" ios -x '*/xcuserdata/*' '*/DerivedData/*'
  aws s3 cp --quiet "$work/source.zip" "s3://$bucket/source.zip"
  aws codebuild start-build --project-name transmeet-ios-build --query build.id --output text
  exit
fi
id=$2; run=${id#*:}
read -r status phase < <(aws codebuild batch-get-builds --ids "$id" --query 'builds[0].[buildStatus,currentPhase]' --output text)
echo "$status $phase"
if [ "$status" = IN_PROGRESS ]; then
  aws codebuild batch-get-fleets --names transmeet-ios-build --query 'fleets[0].status' --output json
  exit
fi
result=/tmp/transmeet-ios-build/$run; mkdir -p "$result"
aws s3 cp --quiet --recursive "s3://$bucket/artifacts/$run/" "$result/" || true
aws logs get-log-events --log-group-name /aws/codebuild/transmeet-ios-build --log-stream-name "$run" --query 'events[].message' --output text | tail -120
echo "$result"
[ "$status" = SUCCEEDED ]
