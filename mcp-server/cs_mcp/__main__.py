"""命令行入口：

    python -m cs_mcp                  # stdio，供 MCP 客户端拉起
    python -m cs_mcp --http 8765      # streamable-http，便于 curl 调试
    python -m cs_mcp --selftest       # 直连云端跑三个工具，打印结果后退出
"""

from __future__ import annotations

import argparse
import json
import sys

from . import tools
from .client import CloudClient, CloudError
from .config import ConfigError, Settings


def _selftest() -> int:
    try:
        client = CloudClient(Settings.from_env())
    except ConfigError as exc:
        print(f"配置错误：{exc}", file=sys.stderr)
        return 2

    cases = [
        ("XH20261205018", "已签收 4 天，可退"),
        ("XH20261118023", "签收 12 天，超期"),
        ("XH20261120011", "定制刻字，不可无理由退"),
        ("XH20261115009", "退款审核中"),
        ("XH99999999999", "不存在的订单"),
    ]
    actions = (
        ("lookup_order", tools.lookup_order),
        ("lookup_logistics", tools.lookup_logistics),
        ("check_return_eligibility", tools.check_return_eligibility),
    )

    failed = 0
    for order_no, expected in cases:
        print(f"\n=== {order_no}（预期：{expected}）===")
        for name, action in actions:
            try:
                result = action(client, order_no)
                brief = json.dumps(result, ensure_ascii=False)
                print(f"  {name:<26} {brief[:150]}")
            except (tools.InvalidOrderNo, CloudError) as exc:
                failed += 1
                print(f"  {name:<26} 失败：{exc}")

    print(f"\n自检完成：{len(cases)} 个订单 × 3 个工具，失败 {failed} 次")
    return 0 if failed == 0 else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="cs-mcp", description="星海科技订单查询 MCP 服务")
    parser.add_argument(
        "--http",
        nargs="?",
        const=8765,
        type=int,
        metavar="PORT",
        help="以 streamable-http 传输运行（默认端口 8765），省略则用 stdio",
    )
    parser.add_argument("--selftest", action="store_true", help="直连云端跑一遍三个工具后退出")
    args = parser.parse_args(argv)

    if args.selftest:
        return _selftest()

    from .server import mcp

    if args.http:
        mcp.settings.port = args.http
        print(f"streamable-http 监听 http://127.0.0.1:{args.http}/mcp", file=sys.stderr)
        mcp.run(transport="streamable-http")
    else:
        mcp.run(transport="stdio")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
