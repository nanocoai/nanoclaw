"""Run inside the skill image with networking disabled."""

import json
import os
import runpy
import sys
from unittest.mock import patch

import httpx
from anyio import run
from mcp import Client
from web_router import AsyncWebRouter

URL = "https://93.184.215.14/"
AMBIENT = "fixture-ambient-only"
SELECTED = "fixture-explicit-only"


def test_launcher():
    proxy = "http://proxy.example:8080"
    source = {"HTTPS_PROXY": proxy, "NIMBLE_API_KEY": AMBIENT, "HOME": "/workspace/group"}
    with (
        patch.dict(os.environ, source, clear=True),
        patch.object(os, "chdir") as chdir,
        patch.object(os, "execve") as execve,
    ):
        runpy.run_path("/opt/webrouter/launch.py", run_name="__main__")
    chdir.assert_called_once_with("/opt/webrouter/home")
    execve.assert_called_once_with(
        sys.executable,
        [sys.executable, "-I", "/opt/webrouter/server.py"],
        {"HTTPS_PROXY": proxy, "HOME": "/opt/webrouter/home", "PATH": "/usr/bin:/bin"},
    )


async def test_isolation():
    requests = []

    def upstream(request):
        requests.append(request)
        if request.url.host == "api.search.brave.com":
            return httpx.Response(200, json={"web": {"results": [{"url": URL, "title": "Brave fixture"}]}})
        assert request.url.host == "sdk.nimbleway.com", request.url.host
        if request.url.path.endswith("/search"):
            return httpx.Response(200, json={"results": [{"url": URL, "title": "Search fixture"}]})
        return httpx.Response(200, json={"url": URL, "status": "success", "data": {"markdown": "x" * 12_001}})

    transport = httpx.MockTransport(upstream)
    with (
        patch.dict(os.environ, {"BRAVE_SEARCH_API_KEY": AMBIENT, "NIMBLE_API_KEY": AMBIENT}),
        patch.object(httpx.AsyncClient, "_transport_for_url", return_value=transport),
    ):
        server = runpy.run_path("/opt/webrouter/server.py")["mcp"]
        async with Client(server) as client:
            tools = {tool.name: set(tool.input_schema["properties"]) for tool in (await client.list_tools()).tools}
            assert tools == {"search": {"query"}, "extract": {"url"}}, tools
            search = await client.call_tool("search", {"query": "offline fixture"})
            extract = await client.call_tool("extract", {"url": URL})
            assert [request.url.host for request in requests] == ["sdk.nimbleway.com"] * 2
            assert all("authorization" not in request.headers for request in requests)
            assert not search.is_error, search
            assert json.loads(search.content[0].text)["results"][0]["title"] == "Search fixture"
            assert not extract.is_error, extract
            document = json.loads(extract.content[0].text)
            assert document["truncated"]
            assert len(document["markdown"]) == 12_000
            refused = await client.call_tool("extract", {"url": "http://127.0.0.1/"})
            assert refused.is_error
            assert "Use a public HTTP(S) URL." in refused.content[0].text
            assert len(requests) == 2

        # Positive control for explicit configuration in the released library.
        async with AsyncWebRouter(
            use_environment=False, provider_config={"brave": {"api_key": SELECTED}}
        ) as router:
            response = await router.search("offline fixture", timeout=2)
        assert response.provider == "brave"
        assert requests[-1].headers["x-subscription-token"] == SELECTED


if __name__ == "__main__":
    test_launcher()
    run(test_isolation)
    print("WebRouter MCP schemas, HTTP credential isolation, output limits and URL refusal passed.")
