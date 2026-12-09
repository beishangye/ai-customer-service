"""冒烟验证：用官方 stdio 客户端把本服务当作子进程拉起，跑完整 MCP 握手。

    python scripts/stdio_smoke.py

这条路径和 Claude Desktop / Cursor / 任意 MCP 客户端连接服务的方式完全一致，
所以它通过了，就能说明"换任何客户端都能连"。
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main() -> int:
    root = Path(__file__).resolve().parent.parent
    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "cs_mcp"],
        cwd=str(root),
    )

    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            init = await session.initialize()
            print(f"server   : {init.serverInfo.name} {init.serverInfo.version}")
            print(f"protocol : {init.protocolVersion}")
            print(f"tools    : {', '.join(t.name for t in (await session.list_tools()).tools)}")

            result = await session.call_tool(
                "check_return_eligibility", {"order_no": "XH20261205018"}
            )
            payload = json.loads(result.content[0].text)
            print(f"isError  : {result.isError}")
            print(f"reason   : {payload.get('reason')}")
            print(f"eligible : {payload.get('eligible')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
