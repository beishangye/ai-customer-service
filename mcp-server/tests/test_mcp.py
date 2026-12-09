"""协议层测试：用官方内存客户端跑真实 MCP 握手（initialize → tools/list → tools/call）。"""

from __future__ import annotations

import json

import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from cs_mcp import server as server_module
from cs_mcp.client import CloudError

EXPECTED_TOOLS = {"lookup_order", "lookup_logistics", "check_return_eligibility"}


def _payload(result) -> dict:
    """兼容纯文本结果与 structuredContent 包装两种返回形态。"""
    data = json.loads(result.content[0].text)
    if isinstance(data, dict) and set(data) == {"result"} and isinstance(data["result"], dict):
        return data["result"]
    return data


@pytest.mark.anyio
async def test_tools_are_discoverable(monkeypatch, client):
    monkeypatch.setattr(server_module, "_client", lambda: client)

    async with create_connected_server_and_client_session(server_module.mcp) as session:
        listed = await session.list_tools()

    assert {tool.name for tool in listed.tools} == EXPECTED_TOOLS
    for tool in listed.tools:
        assert tool.description, f"{tool.name} 缺少描述"
        assert tool.inputSchema["required"] == ["order_no"]
        assert tool.inputSchema["properties"]["order_no"]["type"] == "string"


@pytest.mark.anyio
async def test_call_returns_real_facts(monkeypatch, client):
    monkeypatch.setattr(server_module, "_client", lambda: client)

    async with create_connected_server_and_client_session(server_module.mcp) as session:
        result = await session.call_tool("lookup_order", {"order_no": "xh20261205018"})
        eligibility = await session.call_tool(
            "check_return_eligibility", {"order_no": "XH20261120011"}
        )

    assert result.isError is False
    payload = _payload(result)
    assert payload["order_no"] == "XH20261205018"
    assert payload["status_cn"] == "已签收"

    assert eligibility.isError is False
    assert _payload(eligibility)["eligible"] is False
    assert "定制" in _payload(eligibility)["reason"]


@pytest.mark.anyio
async def test_not_found_is_not_a_protocol_error(monkeypatch, client):
    monkeypatch.setattr(server_module, "_client", lambda: client)

    async with create_connected_server_and_client_session(server_module.mcp) as session:
        result = await session.call_tool("lookup_order", {"order_no": "XH99999999999"})

    assert result.isError is False
    assert _payload(result)["found"] is False


@pytest.mark.anyio
async def test_invalid_order_no_becomes_tool_error(monkeypatch, client):
    monkeypatch.setattr(server_module, "_client", lambda: client)

    async with create_connected_server_and_client_session(server_module.mcp) as session:
        result = await session.call_tool("lookup_logistics", {"order_no": "bad"})

    assert result.isError is True
    assert "订单号格式不正确" in result.content[0].text


@pytest.mark.anyio
async def test_cloud_failure_is_reported_as_retryable(monkeypatch):
    class BoomClient:
        def rpc(self, fn, payload=None):
            raise CloudError("HTTP 502：bad gateway", status=502)

    monkeypatch.setattr(server_module, "_client", lambda: BoomClient())

    async with create_connected_server_and_client_session(server_module.mcp) as session:
        result = await session.call_tool("lookup_order", {"order_no": "XH20261205018"})

    assert result.isError is True
    assert "稍后重试" in result.content[0].text
