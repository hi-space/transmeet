#!/usr/bin/env python3
"""웹 검색 커넥터 버전을 맞춘다. 이미 맞으면 아무것도 하지 않는다.

CloudFormation 의 GatewayTarget 에는 커넥터 버전 항목이 없고(2026-12), 버전 없이 갱신하면 기존 버전이
유지된다. 그래서 deploy.sh infra 가 배포 뒤에 이 스크립트로 직접 올린다. AWS CLI·boto3 가 version 을
모르는 버전이어도 되도록 API 를 직접 부른다.
"""
import json
import time
import urllib.error
import urllib.parse
import urllib.request

import boto3
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

VERSION = "1.3.1"  # https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-connector-versions.html
REGION, GATEWAY, TARGET = "us-east-1", "transmeet-web-search", "web-search-tool"
BASE = f"https://bedrock-agentcore-control.{REGION}.amazonaws.com/gateways/"


def call(method, path, body=None):
    request = AWSRequest(method=method, url=BASE + path, data=json.dumps(body) if body else None,
                         headers={"Content-Type": "application/json"})
    credentials = boto3.Session().get_credentials().get_frozen_credentials()
    SigV4Auth(credentials, "bedrock-agentcore", REGION).add_auth(request)
    try:
        with urllib.request.urlopen(urllib.request.Request(
                request.url, data=request.data.encode() if body else None,
                headers=dict(request.headers), method=method), timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as err:
        raise SystemExit(f"{method} {path}: HTTP {err.code} {err.read().decode()}")


def find(path, name, key):
    items, token = [], ""
    while True:
        page = call("GET", path + (f"?nextToken={urllib.parse.quote(token, safe='')}" if token else ""))
        items += page["items"]
        token = page.get("nextToken")
        if not token:
            break
    matches = [item[key] for item in items if item["name"] == name]
    if len(matches) != 1:
        raise SystemExit(f"{name}: {len(matches)}개를 찾았습니다")
    return matches[0]


gateway = find("", GATEWAY, "gatewayId")
path = f"{gateway}/targets/" + find(f"{gateway}/targets/", TARGET, "targetId") + "/"
target = call("GET", path)
source = target["targetConfiguration"]["mcp"]["connector"]["source"]
if source.get("version") == VERSION:
    print(f"웹 검색 커넥터: 이미 {VERSION}")
else:
    before, source["version"] = source.get("version"), VERSION
    call("PUT", path, {key: target[key] for key in
                       ("name", "description", "targetConfiguration", "credentialProviderConfigurations") if key in target})
    for _ in range(30):
        target = call("GET", path)
        if target["status"] not in ("UPDATING", "CREATING"):
            break
        time.sleep(2)
    now = target["targetConfiguration"]["mcp"]["connector"]["source"].get("version")
    if target["status"] != "READY" or now != VERSION:
        raise SystemExit(f"웹 검색 커넥터 갱신 실패: {target['status']} {now} {target.get('statusReasons')}")
    print(f"웹 검색 커넥터: {before} → {now}")
