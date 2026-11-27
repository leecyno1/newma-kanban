"""Run-owned MCP transport: inventory is readable; content needs one decision.

The official SDK owns protocol framing/transports. This layer only binds each
content request to the Gateway's existing approval UI, including resource reads
that Codex itself does not ask permission for.
"""
from __future__ import annotations

import asyncio
import hmac
import os
import secrets
import socket
from contextlib import AsyncExitStack, contextmanager

import httpx2
import mcp.types as types
import uvicorn
from mcp import Client, StdioServerParameters
from mcp.client.sse import sse_client
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client
from mcp.server.lowlevel import Server
from mcp.shared.exceptions import MCPError
from starlette.applications import Starlette
from starlette.responses import Response
from starlette.routing import Mount


class _LocalServer(uvicorn.Server):
    @contextmanager
    def capture_signals(self):
        yield  # The owning Desk service, not this short-lived port, owns signals.


class NativeMcpProxy:
    def __init__(self, workspace, definitions, approve, *, timeout=600, elicit=None):
        self.workspace, self.definitions, self.approve = workspace, definitions, approve
        self.elicit = elicit
        self.timeout = timeout
        self.token = secrets.token_urlsafe(32)
        self.port = None
        self.runner = None
        self.closed = False
        self.stop = asyncio.Event()
        self.ready = asyncio.get_running_loop().create_future()
        self.sessions = {}

    async def start(self):
        self.runner = asyncio.create_task(self._serve())
        try:
            await asyncio.wait_for(asyncio.shield(self.ready), timeout=35)
        except asyncio.CancelledError:
            await self.close()
            raise
        except Exception:
            await self.close()
            raise ValueError("所选 MCP 未能连接，尚未发送需求；请在原 CLI 核验配置") from None

    def codex_config(self):
        return {"mcp_servers." + name: {
            "url": f"http://127.0.0.1:{self.port}/{name}/mcp",
            "http_headers": {"Authorization": "Bearer " + self.token},
            "enabled": True, "default_tools_approval_mode": "approve",
            "startup_timeout_sec": 30, "tool_timeout_sec": 86400,
        } for name in self.definitions}

    async def _client(self, stack, name, definition):
        kind = definition["type"]
        if kind == "stdio":
            log = stack.enter_context(open(os.devnull, "w"))
            transport = stdio_client(StdioServerParameters(command=definition["command"],
                args=definition.get("args", []), env=definition.get("env"), cwd=self.workspace), errlog=log)
        elif kind == "http":
            http = await stack.enter_async_context(httpx2.AsyncClient(headers=definition.get("headers"),
                timeout=httpx2.Timeout(30, read=self.timeout), max_redirects=0))
            transport = streamable_http_client(definition["url"], http_client=http)
        elif kind == "sse":
            transport = sse_client(definition["url"], headers=definition.get("headers"), sse_read_timeout=self.timeout,
                httpx_client_factory=lambda **kwargs: httpx2.AsyncClient(max_redirects=0, **kwargs))
        else:
            raise ValueError("MCP 连接类型不支持")
        # Low-level send_request below has no auto INPUT_REQUIRED/redirect retry.
        async def elicit(context, params):
            if self.closed:
                return types.ElicitResult(action="cancel")
            values = params.model_dump(mode="json", by_alias=True, exclude_none=True)
            result = await self.elicit(name, values)
            return types.ElicitResult.model_validate(result)
        return await stack.enter_async_context(Client(transport, mode="legacy", cache=None,
            elicitation_callback=elicit if self.elicit else None, read_timeout_seconds=self.timeout))

    def _handler(self, name, client, request_type, result_type, *, confirm=False):
        async def handle(_context, params):
            request = request_type(params=params)
            if self.closed:
                raise MCPError(-32000, "本轮已结束，未执行 MCP 请求")
            if confirm:
                values = params.model_dump(mode="json", by_alias=True, exclude_none=True)
                if not await self.approve(name, request.method, values):
                    raise MCPError(-32000, "用户拒绝或已停止，本次 MCP 请求未执行")
                if self.closed:
                    raise MCPError(-32000, "本轮已停止，未执行 MCP 请求")
            try:
                # Exactly one upstream dispatch per decision; preserve cursor,
                # metadata and typed content, without SDK's high-level retries.
                return await client.session.send_request(request, result_type, request_read_timeout_seconds=self.timeout)
            except asyncio.CancelledError:
                raise
            except Exception:
                raise MCPError(-32000, "MCP 请求结果未确认，请核验原工具状态；不会自动重发") from None
        return handle

    async def _serve(self):
        listener = socket.socket()
        serve = None
        server = None
        try:
            listener.bind(("127.0.0.1", 0))
            self.port = listener.getsockname()[1]
            async with AsyncExitStack() as stack:
                routes = []
                for name, definition in self.definitions.items():
                    client = await self._client(stack, name, definition)
                    self.sessions[name] = client
                    handlers = {}
                    for capability, entries in [
                        ("tools", [("list_tools", types.ListToolsRequest, types.ListToolsResult, False),
                                   ("call_tool", types.CallToolRequest, types.CallToolResult, True)]),
                        ("resources", [("list_resources", types.ListResourcesRequest, types.ListResourcesResult, False),
                                       ("list_resource_templates", types.ListResourceTemplatesRequest, types.ListResourceTemplatesResult, False),
                                       ("read_resource", types.ReadResourceRequest, types.ReadResourceResult, True)]),
                        ("prompts", [("list_prompts", types.ListPromptsRequest, types.ListPromptsResult, False),
                                     ("get_prompt", types.GetPromptRequest, types.GetPromptResult, True)]),
                    ]:
                        if getattr(client.server_capabilities, capability) is not None:
                            for handler, request_type, result_type, confirm in entries:
                                handlers["on_" + handler] = self._handler(name, client, request_type, result_type, confirm=confirm)
                    app = Server(name, version="1", **handlers).streamable_http_app(
                        host="127.0.0.1", json_response=True, stateless_http=True)
                    await stack.enter_async_context(app.router.lifespan_context(app))
                    routes.append(Mount("/" + name, app=app))
                application = Starlette(routes=routes)
                async def authenticated(scope, receive, send):
                    headers = dict(scope.get("headers", []))
                    if not hmac.compare_digest(headers.get(b"authorization", b""), ("Bearer " + self.token).encode()):
                        await Response(status_code=401)(scope, receive, send)
                        return
                    await application(scope, receive, send)
                server = _LocalServer(uvicorn.Config(authenticated, lifespan="off", log_config=None,
                    access_log=False, timeout_graceful_shutdown=1))
                serve = asyncio.create_task(server.serve(sockets=[listener]))
                try:
                    while not server.started:
                        if serve.done():
                            await serve
                            raise RuntimeError("MCP 本机入口未启动")
                        await asyncio.sleep(.01)
                    self.ready.set_result(None)
                    await self.stop.wait()
                finally:
                    server.should_exit = True
                    try:
                        await asyncio.wait_for(asyncio.shield(serve), timeout=3)
                    except TimeoutError:
                        serve.cancel()
                        await asyncio.gather(serve, return_exceptions=True)
        except BaseException:
            if not self.ready.done():
                self.ready.set_exception(ValueError("MCP 连接未就绪"))
            raise
        finally:
            self.sessions.clear()
            listener.close()

    async def close(self):
        self.closed = True
        self.stop.set()
        if self.runner:
            try:
                await asyncio.wait_for(asyncio.shield(asyncio.gather(self.runner, return_exceptions=True)), timeout=8)
            except TimeoutError:
                self.runner.cancel()
            finally:
                await asyncio.gather(self.runner, return_exceptions=True)
