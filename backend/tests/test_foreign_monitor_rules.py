"""港美股后台实时监控首期: 规则市场隔离、引擎评估、告警过滤与 API 路由。"""
from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import alerts as alerts_api
from app.api import monitor_rules as monitor_rules_api
from app.services import alert_store
from app.strategy import monitor_rules
from app.strategy.monitor import MonitorRuleEngine


def _foreign_rule(**overrides):
    rule = {
        "id": "us_price_1", "name": "美股价格", "market": "us", "type": "price",
        "asset_type": "stock", "scope": "symbols", "symbols": ["SNDK.US"],
        "conditions": [{"field": "change_pct", "op": ">=", "value": 0.05}],
        "logic": "or", "cooldown_seconds": 3600, "enabled": True,
    }
    rule.update(overrides)
    return rule


def test_foreign_price_rule_validates():
    monitor_rules.validate(monitor_rules.normalize(_foreign_rule()))
    group = monitor_rules.normalize(_foreign_rule(scope="watchlist_group", symbols=[], group_id="g1"))
    monitor_rules.validate(group)


def test_foreign_date_rule_validates_for_lots_reminders():
    """持仓提醒的到期规则是纯日历窗口, 港美股同样允许 (无行情条件)。"""
    date_rule = monitor_rules.normalize({
        "id": "lot_us1_d", "name": "批次到期 · AAPL.US", "market": "us", "type": "date",
        "asset_type": "stock", "scope": "symbols", "symbols": ["AAPL.US"],
        "remind_date": "2026-12-31", "lead_days": 1, "cooldown_seconds": 86400,
        "enabled": True,
    })
    monitor_rules.validate(date_rule)


@pytest.mark.parametrize("override,match", [
    ({"type": "signal"}, "首期仅支持"),
    ({"scope": "all"}, "全市场"),
    ({"symbols": ["600000.SH"]}, "跨市场"),
    ({"conditions": [{"field": "rsi_14", "op": ">", "value": 50}]}, "仅支持"),
    ({"conditions": [{"field": "change_pct", "op": "truth"}]}, "仅支持"),
    ({"conditions": [{"field": "change_pct", "op": ">=", "value": float("nan")}]}, "有限数字"),
    ({"market": "xx"}, "market"),
])
def test_foreign_rule_validation_rejects(override, match):
    with pytest.raises(ValueError, match=match):
        monitor_rules.validate(monitor_rules.normalize(_foreign_rule(**override)))


def test_engine_evaluates_only_same_market_rules_and_tags_market():
    engine = MonitorRuleEngine()
    engine.set_rules([
        monitor_rules.normalize(_foreign_rule(cooldown_seconds=0)),
        monitor_rules.normalize({
            "id": "cn_price", "name": "A股价格", "type": "price", "scope": "symbols",
            "symbols": ["600000.SH"], "logic": "or", "cooldown_seconds": 0, "enabled": True,
            "conditions": [{"field": "change_pct", "op": ">=", "value": 0.05}],
        }),
    ])
    df = pl.DataFrame({
        "symbol": ["SNDK.US", "600000.SH"], "close": [110., 20.],
        "raw_close": [110., 20.], "change_pct": [0.1, 0.1], "name": ["闪迪", "浦发银行"],
    })
    us_events = engine.evaluate(df, market="us")
    assert [ev["symbol"] for ev in us_events] == ["SNDK.US"]
    assert us_events[0]["market"] == "us"
    cn_events = engine.evaluate(df, market="cn")
    assert [ev["symbol"] for ev in cn_events] == ["600000.SH"]
    assert cn_events[0]["market"] == "cn"


def test_foreign_raw_close_threshold_uses_raw_price():
    engine = MonitorRuleEngine()
    rule = monitor_rules.normalize(_foreign_rule(
        symbols=["AAPL.US"],
        conditions=[{"field": "raw_close", "op": ">=", "value": 100}],
        cooldown_seconds=0,
    ))
    engine.set_rules([rule])
    df = pl.DataFrame({"symbol": ["AAPL.US"], "close": [101.], "raw_close": [101.], "change_pct": [0.0]})
    events = engine.evaluate(df, market="us")
    assert len(events) == 1
    assert events[0]["price"] == 101.


def test_alerts_api_filters_counts_and_clears_by_market(tmp_path):
    import time

    data_dir = tmp_path
    now = int(time.time() * 1000)
    alert_store.append_many(data_dir, [
        {"ts": now - 2000, "rule_id": "us", "source": "price", "type": "price", "symbol": "SNDK.US",
         "name": "闪迪", "message": "美股", "market": "us"},
        {"ts": now - 1000, "rule_id": "cn", "source": "price", "type": "price", "symbol": "600000.SH",
         "name": "浦发银行", "message": "A股", "market": "cn"},
        {"ts": now, "rule_id": "old", "source": "price", "type": "price", "symbol": "000001.SZ",
         "name": "平安银行", "message": "旧A股"},
    ])
    app = FastAPI()
    app.include_router(alerts_api.router)
    app.state.repo = SimpleNamespace(store=SimpleNamespace(data_dir=data_dir))
    client = TestClient(app)
    us = client.get("/api/alerts?market=us").json()
    assert [ev["symbol"] for ev in us["alerts"]] == ["SNDK.US"]
    assert us["total"] == 1
    legacy = client.get("/api/alerts").json()
    assert [ev["symbol"] for ev in legacy["alerts"]] == ["000001.SZ", "600000.SH", "SNDK.US"]
    cleared = client.delete("/api/alerts?market=us").json()
    assert cleared["cleared"] == 1
    remaining = client.get("/api/alerts").json()
    assert [ev["symbol"] for ev in remaining["alerts"]] == ["000001.SZ", "600000.SH"]


def _monitor_app(tmp_path):
    app = FastAPI()
    app.include_router(monitor_rules_api.router)
    app.state.repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path),
        resolve_asset_type=lambda symbol: "stock",
    )
    app.state.monitor_engine = MonitorRuleEngine()
    return app


def test_foreign_rule_api_save_list_options_and_delete(tmp_path, monkeypatch):
    from app.strategy import paper_watch

    monkeypatch.setattr(paper_watch, "sync_from_state", lambda *args, **kwargs: None)
    app = _monitor_app(tmp_path)
    client = TestClient(app)
    saved = client.post("/api/monitor-rules", json=_foreign_rule())
    assert saved.status_code == 200, saved.text
    assert saved.json()["rule"]["market"] == "us"
    us = client.get("/api/monitor-rules?market=us").json()
    assert [rule["id"] for rule in us["rules"]] == ["us_price_1"]
    assert client.get("/api/monitor-rules").json()["rules"] == []
    options = client.get("/api/monitor-rules/options?market=us").json()
    assert [field["key"] for field in options["threshold_fields"]] == ["raw_close", "change_pct"]
    assert [t["key"] for t in options["types"]] == ["price"]
    assert client.delete("/api/monitor-rules/us_price_1?market=cn").status_code == 404
    assert client.delete("/api/monitor-rules/us_price_1?market=us").status_code == 200


def test_foreign_rule_api_rejects_unsupported_rule(tmp_path, monkeypatch):
    from app.strategy import paper_watch

    monkeypatch.setattr(paper_watch, "sync_from_state", lambda *args, **kwargs: None)
    app = _monitor_app(tmp_path)
    client = TestClient(app)
    bad = _foreign_rule(type="signal")
    resp = client.post("/api/monitor-rules", json=bad)
    assert resp.status_code == 400
    assert "首期仅支持" in resp.json()["detail"]


def test_foreign_monitor_evaluation_publishes_market_alert(tmp_path, monkeypatch):
    from app.services import quote_service

    engine = MonitorRuleEngine()
    engine.set_rules([monitor_rules.normalize(_foreign_rule(cooldown_seconds=0))])
    repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    state = SimpleNamespace(monitor_engine=engine, repo=repo, extension_registry=None)
    service = quote_service.QuoteService()
    service.set_app_state(state)
    service.set_repo(repo)
    monkeypatch.setattr(service, "_maybe_send_webhook", lambda events, eng: None)
    monkeypatch.setattr(service, "_broadcast_alerts", lambda alerts: None)
    monkeypatch.setattr(service, "_maybe_send_system_notifications", lambda alerts: None)
    frame = pl.DataFrame({
        "symbol": ["SNDK.US"], "close": [110.0], "change_pct": [0.1],
        "quote_ts": [1793889000000], "date": [date(2026, 11, 6)],
    })
    service._evaluate_foreign_monitors("us", frame)
    stored = alert_store.list_recent(tmp_path, market="us")
    assert [ev["symbol"] for ev in stored] == ["SNDK.US"]
    assert stored[0]["market"] == "us"
    assert stored[0]["price"] == 110.0


def test_foreign_fetch_pools_rule_symbols_into_quote_demand(tmp_path, monkeypatch):
    from app.services import preferences, quote_service, watchlist

    engine = MonitorRuleEngine()
    engine.set_rules([monitor_rules.normalize(_foreign_rule())])
    repo = SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path))
    state = SimpleNamespace(monitor_engine=engine, repo=repo)
    service = quote_service.QuoteService()
    service.set_app_state(state)
    service.set_repo(repo)
    monkeypatch.setattr(watchlist, "list_symbols", lambda: [])
    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "foreign")
    monkeypatch.setattr(preferences, "data_source_stamp", lambda: "stamp")
    monkeypatch.setattr("app.data_providers.capabilities.require_provider_market", lambda *args: None)
    monkeypatch.setattr(service, "_market_status", lambda market: {
        "realtime_allowed": True, "provider": "foreign",
    })
    provider = SimpleNamespace(get_realtime_symbols=Mock(
        return_value=[{"symbol": "SNDK.US", "last_price": 110., "prev_close": 100.,
                       "timestamp": 1793889000000}],
    ))
    monkeypatch.setattr("app.data_providers.custom.get_provider", lambda name: provider)
    monkeypatch.setattr(service, "_evaluate_foreign_monitors", lambda market, frame: None)
    monkeypatch.setattr("app.services.index_sync_market.fetch_market_index_quotes", lambda market: [])
    service._fetch_foreign_quotes("us")
    assert "SNDK.US" in service.get_market_stock_quotes("us")["symbol"].to_list()
