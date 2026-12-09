from __future__ import annotations

import pytest

from cs_mcp import tools


class TestNormalizeOrderNo:
    @pytest.mark.parametrize(
        "raw,expected",
        [
            ("XH20261205018", "XH20261205018"),
            ("  xh20261205018  ", "XH20261205018"),
            ("XH 2026 1205 018", "XH20261205018"),
        ],
    )
    def test_normalizes(self, raw, expected):
        assert tools.normalize_order_no(raw) == expected

    @pytest.mark.parametrize("bad", ["", None, "123456", "XH12", "XH2026", "AB2026120501", "XH2026-1205"])
    def test_rejects(self, bad):
        with pytest.raises(tools.InvalidOrderNo):
            tools.normalize_order_no(bad)


class TestEligibility:
    """规则表：锁定与前端 agent-core.js 一致的判定顺序。"""

    @pytest.mark.parametrize(
        "order,eligible,keyword",
        [
            ({"customized": True, "status": "delivered", "delivered_at": "x", "days_left": 5}, False, "定制"),
            ({"status": "paid"}, True, "取消订单"),
            ({"status": "refunding", "delivered_at": "x", "days_left": 3}, False, "审核中"),
            ({"status": "refunded", "delivered_at": "x", "days_left": 3}, False, "已退款"),
            ({"status": "shipped", "delivered_at": None}, False, "运输中"),
            ({"status": "delivered", "delivered_at": "x", "days_left": 0}, False, "超过"),
            ({"status": "delivered", "delivered_at": "x", "days_left": -2}, False, "超过"),
            ({"status": "delivered", "delivered_at": "x", "days_left": None}, False, "超过"),
            ({"status": "delivered", "delivered_at": "x", "days_left": 4, "return_window_days": 7}, True, "还剩 4 天"),
        ],
    )
    def test_rules(self, order, eligible, keyword):
        result = tools.eligibility_of(order)
        assert result["eligible"] is eligible
        assert keyword in result["reason"]

    def test_customized_wins_over_everything(self):
        order = {"customized": True, "status": "paid", "delivered_at": "x", "days_left": 9}
        assert tools.eligibility_of(order)["eligible"] is False

    def test_day_index_counts_from_one(self):
        order = {"status": "delivered", "delivered_at": "x", "days_left": 4, "return_window_days": 7}
        assert tools.eligibility_of(order)["reason"].startswith("签收后第 4 天")


class TestLookupOrder:
    def test_returns_core_fields(self, client):
        result = tools.lookup_order(client, "xh20261205018")
        assert result["ok"] is True
        assert result["status_cn"] == "已签收"
        assert result["amount"] == 1899.0
        assert result["customized"] is False
        assert client.calls == [("cs_lookup_order", {"p_order_no": "XH20261205018"})]

    def test_not_found_is_business_result_not_error(self, client):
        result = tools.lookup_order(client, "XH99999999999")
        assert result["ok"] is False
        assert result["found"] is False
        assert "核对" in result["hint"]

    def test_invalid_input_raises(self, client):
        with pytest.raises(tools.InvalidOrderNo):
            tools.lookup_order(client, "not-an-order")
        assert client.calls == []


class TestLookupLogistics:
    def test_returns_at_most_five_events(self, client):
        result = tools.lookup_logistics(client, "XH20261205018")
        assert result["ok"] is True
        assert result["has_tracking"] is True
        assert len(result["events"]) <= 5
        assert result["events"][0]["desc"] == "已签收（本人签收）"

    def test_paid_order_has_no_tracking(self, client):
        result = tools.lookup_logistics(client, "XH20261208002")
        assert result["has_tracking"] is False
        assert result["events"] == []


class TestCheckReturnEligibility:
    def test_eligible_order(self, client):
        result = tools.check_return_eligibility(client, "XH20261205018")
        assert result["eligible"] is True
        assert result["days_left"] == 4
        assert result["order_no"] == "XH20261205018"

    def test_customized_order(self, client):
        result = tools.check_return_eligibility(client, "XH20261120011")
        assert result["eligible"] is False
        assert "定制" in result["reason"]

    def test_expired_order(self, client):
        result = tools.check_return_eligibility(client, "XH20261118023")
        assert result["eligible"] is False
        assert "超过" in result["reason"]

    def test_not_found(self, client):
        result = tools.check_return_eligibility(client, "XH99999999999")
        assert result["ok"] is False
        assert "eligible" not in result
