from __future__ import annotations

from typing import Any

import pytest

# 与数据库里 seed 的 6 条演示订单一一对应（外加一条已退款订单用于覆盖分支）
ORDERS: dict[str, dict[str, Any]] = {
    "XH20261205018": {
        "order_no": "XH20261205018",
        "status": "delivered",
        "customer": "王先生",
        "items": "星海扫地机器人 X1 标准版",
        "amount": 1899.0,
        "customized": False,
        "created_at": "2026-12-03T02:20:00+00:00",
        "shipped_at": "2026-12-04T01:00:00+00:00",
        "delivered_at": "2026-12-06T07:30:00+00:00",
        "return_window_days": 7,
        "days_left": 4,
        "events": [
            {"at": "2026-12-06T07:30:00+00:00", "status": "delivered", "desc": "已签收（本人签收）"},
            {"at": "2026-12-04T01:00:00+00:00", "status": "shipped", "desc": "已从南昌仓发出，顺丰速运 SF7382019"},
            {"at": "2026-12-03T02:20:00+00:00", "status": "created", "desc": "订单已提交，支付成功"},
        ],
    },
    "XH20261124001": {
        "order_no": "XH20261124001",
        "status": "shipped",
        "items": "星海智能门锁 L3（曜石黑）",
        "amount": 1299.0,
        "customized": False,
        "delivered_at": None,
        "return_window_days": 7,
        "days_left": None,
        "events": [
            {"at": "2026-12-08T13:10:00+00:00", "status": "in_transit", "desc": "到达南昌转运中心，预计 12-10 送达"},
            {"at": "2026-12-07T03:00:00+00:00", "status": "shipped", "desc": "已从南昌仓发出，顺丰速运 SF7390456"},
        ],
    },
    "XH20261118023": {
        "order_no": "XH20261118023",
        "status": "delivered",
        "items": "星海智能网关 G2",
        "amount": 399.0,
        "customized": False,
        "delivered_at": "2026-11-27T06:00:00+00:00",
        "return_window_days": 7,
        "days_left": 0,
        "events": [{"at": "2026-11-27T06:00:00+00:00", "status": "delivered", "desc": "已签收（门口代收）"}],
    },
    "XH20261115009": {
        "order_no": "XH20261115009",
        "status": "refunding",
        "items": "星海摄像头 C1",
        "amount": 299.0,
        "customized": False,
        "delivered_at": "2026-11-19T08:45:00+00:00",
        "return_window_days": 7,
        "days_left": 2,
        "events": [{"at": "2026-11-28T01:20:00+00:00", "status": "refunding", "desc": "退款申请审核中"}],
    },
    "XH20261208002": {
        "order_no": "XH20261208002",
        "status": "paid",
        "items": "扫地机器人 X1 配件包（海帕×4）",
        "amount": 199.0,
        "customized": False,
        "delivered_at": None,
        "return_window_days": 7,
        "days_left": None,
        "events": [],
    },
    "XH20261120011": {
        "order_no": "XH20261120011",
        "status": "delivered",
        "items": "星海智能门锁 L3 定制刻字版",
        "amount": 1599.0,
        "customized": True,
        "delivered_at": "2026-12-01T02:00:00+00:00",
        "return_window_days": 7,
        "days_left": 3,
        "events": [{"at": "2026-12-01T02:00:00+00:00", "status": "delivered", "desc": "已签收"}],
    },
    "XH20261101007": {
        "order_no": "XH20261101007",
        "status": "refunded",
        "items": "星海网关 G1（旧款）",
        "amount": 259.0,
        "customized": False,
        "delivered_at": "2026-11-04T03:00:00+00:00",
        "return_window_days": 7,
        "days_left": 0,
        "events": [],
    },
}


class FakeClient:
    """替代 CloudClient：只实现 rpc()，并记录调用参数供断言。"""

    def __init__(self, orders: dict[str, dict[str, Any]] | None = None) -> None:
        self.orders = ORDERS if orders is None else orders
        self.calls: list[tuple[str, dict[str, Any] | None]] = []

    def rpc(self, fn: str, payload: dict[str, Any] | None = None) -> Any:
        self.calls.append((fn, payload))
        assert fn == "cs_lookup_order", f"未预期的 RPC：{fn}"
        order_no = (payload or {}).get("p_order_no")
        order = self.orders.get(order_no)
        if order is None:
            return {"found": False, "order_no": order_no}
        return {"found": True, **order}


@pytest.fixture
def client() -> FakeClient:
    return FakeClient()


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"
