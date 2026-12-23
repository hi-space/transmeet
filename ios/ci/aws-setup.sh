#!/usr/bin/env bash
# Creates a private Mac build machine on AWS CodeBuild. It is billed for at least 24 hours
# (about $29) once a machine is allocated, and is deleted automatically after that.
set -euo pipefail
export AWS_REGION=${1:?usage: aws-setup.sh <region>} AWS_PAGER=
account=$(aws sts get-caller-identity --query Account --output text)
name=transmeet-ios-build; bucket=$name-$account-$AWS_REGION; role=arn:aws:iam::$account:role/$name
location=(); [ "$AWS_REGION" = us-east-1 ] || location=(--create-bucket-configuration "LocationConstraint=$AWS_REGION")
aws s3api head-bucket --bucket "$bucket" 2>/dev/null || aws s3api create-bucket --bucket "$bucket" "${location[@]}" >/dev/null
aws s3api put-public-access-block --bucket "$bucket" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws iam get-role --role-name $name >/dev/null 2>&1 || { aws iam create-role --role-name $name --tags Key=project,Value=transmeet --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":["codebuild.amazonaws.com","scheduler.amazonaws.com"]},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"'"$account"'"}}}]}' >/dev/null; sleep 10; }
aws iam put-role-policy --role-name $name --policy-name build --policy-document '{"Version":"2012-10-17","Statement":[
{"Effect":"Allow","Action":["s3:GetObject","s3:GetObjectVersion","s3:PutObject","s3:GetBucketLocation","s3:ListBucket","s3:GetBucketAcl"],"Resource":["arn:aws:s3:::'"$bucket"'","arn:aws:s3:::'"$bucket"'/*"]},
{"Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],"Resource":"arn:aws:logs:'"$AWS_REGION:$account"':log-group:/aws/codebuild/'$name'*"},
{"Effect":"Allow","Action":"codebuild:DeleteFleet","Resource":"arn:aws:codebuild:'"$AWS_REGION:$account"':fleet/'$name':*"}]}'
fleet=$(aws codebuild create-fleet --name $name --base-capacity 1 --environment-type MAC_ARM --compute-type "${COMPUTE:-BUILD_GENERAL1_MEDIUM}" --image-id aws/codebuild/macos-arm-base:26 --tags key=project,value=transmeet --query fleet.arn --output text)
aws scheduler create-schedule --name $name-delete-fleet --schedule-expression "at($(date -u -d '+24 hours 10 minutes' +%Y-%m-%dT%H:%M:%S))" --flexible-time-window Mode=OFF --action-after-completion DELETE \
  --target '{"Arn":"arn:aws:scheduler:::aws-sdk:codebuild:deleteFleet","RoleArn":"'"$role"'","Input":"{\"Arn\":\"'"$fleet"'\"}"}' >/dev/null ||
  { aws codebuild delete-fleet --arn "$fleet"; echo "automatic deletion could not be scheduled; fleet removed" >&2; exit 1; }
aws codebuild create-project --name $name --source type=S3,location="$bucket/source.zip",buildspec=ios/ci/buildspec.yml \
  --artifacts type=S3,location="$bucket",path=artifacts,namespaceType=BUILD_ID,packaging=NONE,name=out \
  --environment "type=MAC_ARM,image=aws/codebuild/macos-arm-base:26,computeType=${COMPUTE:-BUILD_GENERAL1_MEDIUM},fleet={fleetArn=$fleet}" \
  --service-role "$role" --timeout-in-minutes 60 --query project.name --output text
echo "$fleet"
