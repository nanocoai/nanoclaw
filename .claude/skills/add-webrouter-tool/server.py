"""The two keyless WebRouter tools, served over stdio."""

from contextlib import asynccontextmanager
from typing import Annotated

from anyio import fail_after, to_thread
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from pydantic import Field
from web_router import AsyncWebRouter, WebRouterError
from web_router.routing.url_policy import public_only


@asynccontextmanager
async def lifespan(_server):
    async with AsyncWebRouter(use_environment=False) as router:
        yield router


mcp = MCPServer("WebRouter", lifespan=lifespan, log_level="WARNING")


@mcp.tool()
async def search(query: Annotated[str, Field(min_length=1, max_length=500)], ctx: Context) -> dict:
    """Search the public web. Return up to five links with titles and snippets."""
    router = ctx.request_context.lifespan_context
    try:
        response = await router.search(query, max_results=5, timeout=15)
    except WebRouterError:
        raise ToolError("WebRouter search failed. Check gateway access or retry later.") from None
    return {
        "provider": response.provider,
        "results": [
            {"url": result.url, "title": result.title[:300], "snippet": result.description[:500]}
            for result in response.results[:5]
        ],
    }


@mcp.tool()
async def extract(url: Annotated[str, Field(min_length=1, max_length=2048)], ctx: Context) -> dict:
    """Read one public HTTP(S) page as Markdown."""
    try:
        with fail_after(5):
            reason = await to_thread.run_sync(public_only, url, abandon_on_cancel=True)
    except TimeoutError:
        raise ToolError("The URL safety check timed out.") from None
    if reason is not None:
        raise ToolError("Use a public HTTP(S) URL.")
    router = ctx.request_context.lifespan_context
    try:
        response = await router.extract([url], format="markdown", timeout=20)
    except WebRouterError:
        raise ToolError("WebRouter extract failed. Check the URL and gateway access or retry later.") from None
    document = response.documents[0]
    return {
        "provider": response.provider,
        "url": document.url,
        "title": document.title[:300],
        "markdown": document.content[:12_000],
        "truncated": len(document.content) > 12_000,
    }


if __name__ == "__main__":
    mcp.run(transport="stdio")
