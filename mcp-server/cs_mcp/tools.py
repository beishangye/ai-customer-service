"""三个只读工具的纯逻辑：只依赖一个可注入的 rpc 客户端，方便单测。

判定规则必须与前端 assets/agent-core.js 的 eligibilityOf 保持一致——
同一个订单在网页里和 MCP 里给出不同答案，是最难查的一类线上问题。
tests/test_tools.py 里有一张规则对照表专门锁住这个契约。
"""

from __future__ import annotations

import re
from typing import Any, Protocol

ORDER_NO_RE = re.compile(r"^XH\d{6,}$")

STATUS_CN = {
    "paid": "待发货",
    "shipped": "已发货",
    "in_transit": "运输中",
    "delivered": "已签收",
    "refunding": "退款审核中",
    "refunded": "已退款",
    "cancelled": "已取消",
}


class RpcClient(Protocol):
    """任何提供 rpc(fn, payload) 的对象——CloudClient 或测试替身。"""

    def rpc(self, fn: str, payload: dict[str, Any] | None = None) -> Any: ...


class InvalidOrderNo(ValueError):
    """订单号格式不合法（属于输入错误，不是业务结果）。"""


def normalize_order_no(raw: Any) -> str:
    text = str(raw or "").strip().upper().replace(" ", "")
    if not ORDER_NO_RE.match(text):
        raise InvalidOrderNo("订单号格式不正确，应为 XH 开头的数字串，例如 XH20261205018")
    return text


def eligibility_of(order: dict[str, Any]) -> dict[str, Any]:
    """无理由退货资格判定。顺序不能调整：定制优先于一切状态。"""
    if order.get("customized"):
        return {"eligible": False, "reason": "定制刻字商品不支持无理由退货"}

    status = order.get("status")
    if status == "paid":
        return {"eligible": True, "reason": "尚未发货，可直接取消订单"}
    if status == "refunding":
        return {"eligible": False, "reason": "退款申请审核中，请等待审核结果"}
    if status == "refunded":
        return {"eligible": False, "reason": "该订单已退款完成"}
    if not order.get("delivered_at"):
        return {"eligible": False, "reason": "运输中，签收后 7 天内可申请无理由退货"}

    window = order.get("return_window_days") or 7
    try:
        days = int(order.get("days_left"))
    except (TypeError, ValueError):
        days = 0
    if days <= 0:
        return {"eligible": False, "reason": f"已超过 {window} 天无理由退货期"}

    return {
        "eligible": True,
        "reason": f"签收后第 {window - days + 1} 天，还剩 {days} 天",
        "days_left": days,
    }


def _fetch(client: RpcClient, order_no: Any) -> tuple[str, dict[str, Any] | None]:
    normalized = normalize_order_no(order_no)
    order = client.rpc("cs_lookup_order", {"p_order_no": normalized})
    if not isinstance(order, dict) or not order.get("found"):
        return normalized, None
    return normalized, order


def _not_found(order_no: str) -> dict[str, Any]:
    return {
        "ok": False,
        "found": False,
        "order_no": order_no,
        "hint": "系统中没有这个订单号，请让用户核对后重试",
    }


def lookup_order(client: RpcClient, order_no: Any) -> dict[str, Any]:
    normalized, order = _fetch(client, order_no)
    if order is None:
        return _not_found(normalized)
    status = order.get("status")
    return {
        "ok": True,
        "found": True,
        "order_no": order.get("order_no"),
        "status": status,
        "status_cn": STATUS_CN.get(status, status),
        "items": order.get("items"),
        "amount": order.get("amount"),
        "customized": bool(order.get("customized")),
        "created_at": order.get("created_at"),
        "shipped_at": order.get("shipped_at"),
        "delivered_at": order.get("delivered_at"),
        "return_window_days": order.get("return_window_days") or 7,
    }


def lookup_logistics(client: RpcClient, order_no: Any) -> dict[str, Any]:
    normalized, order = _fetch(client, order_no)
    if order is None:
        return _not_found(normalized)

    events = []
    for event in (order.get("events") or [])[:5]:
        if isinstance(event, dict):
            events.append(
                {
                    "at": event.get("at"),
                    "status": event.get("status"),
                    "desc": event.get("desc"),
                }
            )
    return {
        "ok": True,
        "found": True,
        "order_no": order.get("order_no"),
        "status": order.get("status"),
        "has_tracking": bool(events),
        "events": events,
    }


def check_return_eligibility(client: RpcClient, order_no: Any) -> dict[str, Any]:
    normalized, order = _fetch(client, order_no)
    if order is None:
        return _not_found(normalized)
    return {
        "ok": True,
        "found": True,
        "order_no": order.get("order_no"),
        "status": order.get("status"),
        **eligibility_of(order),
    }
