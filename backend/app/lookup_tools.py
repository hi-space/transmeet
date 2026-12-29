"""메모 답변이 쓰는 바깥 자료 — 웹 검색(AgentCore Gateway)과 AWS 문서(AWS Knowledge MCP).

두 서버 모두 세션 없이 tools/call 한 번으로 답하므로 MCP 라이브러리를 쓰지 않는다.
"""
import json
from typing import Any, Dict, List

import aiohttp
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest

from .aws_clients import _session
from .config import config

MAX_QUERY_CHARS = 200  # 웹 검색 도구의 한도
MAX_PAGE_CHARS = 8000
TIMEOUT_S = 15


async def _sign(url: str, body: str, headers: Dict[str, str]) -> Dict[str, str]:
    credentials = await _session.get_credentials()
    if credentials is None:
        raise RuntimeError("no AWS credentials for the search gateway")
    request = AWSRequest(method="POST", url=url, data=body, headers=headers)
    SigV4Auth(await credentials.get_frozen_credentials(), "bedrock-agentcore", config.REGION).add_auth(request)
    return dict(request.headers)


def parse_response(raw: str) -> Any:
    """MCP 응답의 JSON 결과. 오류 응답이면 던진다."""
    if not raw.lstrip().startswith("{"):  # SSE 로 답하면 마지막 data 줄이 결과다
        raw = [line[5:] for line in raw.splitlines() if line.startswith("data:")][-1]
    message = json.loads(raw)
    result = message.get("result")
    if result is None or result.get("isError"):
        raise RuntimeError(f"tool error: {json.dumps(message.get('error') or result)[:300]}")
    return json.loads("".join(part.get("text", "") for part in result.get("content", [])))


async def _call(url: str, tool: str, arguments: dict, *, signed: bool) -> Any:
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                       "params": {"name": tool, "arguments": arguments}})
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if signed:
        headers = await _sign(url, body, headers)
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=TIMEOUT_S)) as http:
        async with http.post(url, data=body, headers=headers) as response:
            raw = await response.text()
            if response.status != 200:
                raise RuntimeError(f"{tool} HTTP {response.status}: {raw[:300]}")
    return parse_response(raw)


def _usable(results: List[dict]) -> List[dict]:
    """근거로 보여 줄 수 있게 링크와 글이 있는 결과만 남긴다."""
    return [r for r in results if str(r["url"]).startswith(("https://", "http://")) and r["text"]]


async def web_search(query: str) -> List[dict]:
    data = await _call(config.WEB_SEARCH_GATEWAY_URL, "web-search-tool___WebSearch",
                       {"query": query, "maxResults": 5}, signed=True)
    return _usable([{"url": r.get("url", ""), "title": r.get("title", ""), "text": r.get("text", ""),
                     "publishedDate": r.get("publishedDate", "")} for r in data.get("results", [])])


async def aws_docs_search(query: str) -> List[dict]:
    data = await _call(config.AWS_DOCS_MCP_URL, "aws___search_documentation",
                       {"search_phrase": query, "limit": 5}, signed=False)
    return _usable([{"url": r.get("url", ""), "title": r.get("title", ""), "text": r.get("context", "")}
                    for r in data["content"]["result"]])


async def aws_docs_read(url: str, start_index: int = 0) -> List[dict]:
    data = await _call(config.AWS_DOCS_MCP_URL, "aws___read_documentation", {"requests": [
        {"url": url, "max_length": MAX_PAGE_CHARS, "start_index": start_index}]}, signed=False)
    pages = [r for r in data["content"]["result"] if r.get("status") == "SUCCESS"]
    if not pages:
        raise RuntimeError(f"could not read {url}")
    return _usable([{"url": url, "title": "", "text": r.get("content", "")} for r in pages])
