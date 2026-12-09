"""MCP 服务定义：把三个只读工具暴露为 MCP tools（stdio / streamable-http 均可）。

错误分层：
- 输入不合法（订单号格式错）→ 抛 ToolError，协议层 isError=true
- 云端不可用 → 抛 ToolError，并提示"稍后重试/转人工"
- 订单不存在 → 正常返回 ok=false，这是业务结果，不是故障
"""

from __future__ import annotations

from typing import Any

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

from . import tools
from .client import CloudClient, CloudError
from .config import ConfigError, Settings

INSTRUCTIONS = """星海科技订单工具服务：三个工具都按订单号查询只读事实，不会修改任何数据。

使用约定：
- 用户给出 XH 开头的订单号，或问订单状态 / 金额 / 商品时，先调用 lookup_order；
- 问"到哪了""什么时候到"调用 lookup_logistics；
- 问"能不能退""还来不来得及"调用 check_return_eligibility；
- 工具返回 ok=false 时，如实告知未查到并请用户核对订单号，禁止编造状态与时效。
"""

mcp = FastMCP("cs-order-tools", instructions=INSTRUCTIONS, log_level="WARNING")


def _client() -> CloudClient:
    try:
        return CloudClient(Settings.from_env())
    except ConfigError as exc:
        raise ToolError(f"配置错误：{exc}") from exc


def _run(action, order_no: str) -> dict[str, Any]:
    try:
        return action(_client(), order_no)
    except tools.InvalidOrderNo as exc:
        raise ToolError(str(exc)) from exc
    except CloudError as exc:
        raise ToolError(f"订单服务暂时不可用（{exc}），请稍后重试或转人工客服") from exc


@mcp.tool()
def lookup_order(order_no: str) -> dict[str, Any]:
    """按订单号查询订单基本信息：状态、商品、金额、下单/发货/签收时间、是否定制商品。

    适用于用户给出订单号、询问订单状态或订单内容。

    Args:
        order_no: 订单号，XH 开头，例如 XH20261205018（大小写与空格会被自动规整）
    """
    return _run(tools.lookup_order, order_no)


@mcp.tool()
def lookup_logistics(order_no: str) -> dict[str, Any]:
    """按订单号查询物流轨迹：最近 5 个节点的时间与描述，含承运商单号。

    适用于用户询问"到哪了""什么时候送到""有没有发出"。

    Args:
        order_no: 订单号，XH 开头，例如 XH20261205018
    """
    return _run(tools.lookup_logistics, order_no)


@mcp.tool()
def check_return_eligibility(order_no: str) -> dict[str, Any]:
    """判断订单当前能否无理由退货，返回是否可退、剩余天数与具体原因。

    判定顺序：定制刻字 → 不可退；未发货 → 可直接取消；退款中/已退款 → 不可退；
    未签收 → 需签收后再算；超过 7 天窗口 → 不可退。适用于用户询问"能不能退""来不来得及"。

    Args:
        order_no: 订单号，XH 开头，例如 XH20261205018
    """
    return _run(tools.check_return_eligibility, order_no)
