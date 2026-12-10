"""批次 (持仓提醒) 测试: 批次→规则映射 + 校验 + sync 一致性 (锁/校验先行/级联删除)。"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import lots as lots_api
from app.strategy import lots as lots_domain
from app.strategy import monitor_rules


def _lot(**overrides):
    lot = {
        "id": "lot_test1",
        "symbol": "600519.SH",
        "qty": 100,
        "cost_price": 1500.0,
        "buy_date": "2026-08-01",
        "target_pct": 10,
        "stop_pct": 5,
        "remind_date": "2026-09-01",
        "lead_days": 2,
    }
    lot.update(overrides)
    return lot


class _EngineStub:
    def __init__(self) -> None:
        self.set_calls = 0
        self.rules = []

    def set_rules(self, rules) -> None:
        self.set_calls += 1
        self.rules = rules


def _make_request(tmp_path: Path, engine: _EngineStub):
    repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path),
        resolve_asset_type=lambda _symbol: "stock",
    )
    state = SimpleNamespace(repo=repo, monitor_engine=engine)
    return SimpleNamespace(app=SimpleNamespace(state=state))


def _lot_path(tmp_path: Path, lot_id: str) -> Path:
    return tmp_path / "user_data" / "lots" / f"{lot_id}.json"


def _patch_channels(monkeypatch) -> None:
    monkeypatch.setattr("app.services.preferences.get_webhook_default_channels", lambda: [])


# ── 纯映射: 批次 → 规则 ────────────────────────────────
def test_lot_to_rules_price_and_date():
    price, date_rule = lots_domain.lot_to_rules(_lot())
    assert price is not None and date_rule is not None
    assert price["id"] == "lot_test1_p" and price["type"] == "price"
    assert price["scope"] == "symbols" and price["symbols"] == ["600519.SH"]
    assert price["conditions"] == [
        {"field": "close", "op": ">=", "value": 1650.0},  # 1500*1.10
        {"field": "close", "op": "<=", "value": 1425.0},  # 1500*0.95
    ]
    assert price["logic"] == "or"
    assert price["cooldown_seconds"] == 86400
    assert price["lot_id"] == "lot_test1"
    assert "止盈10%" in price["message"] and "止损5%" in price["message"]
    assert date_rule["id"] == "lot_test1_d" and date_rule["type"] == "date"
    assert date_rule["remind_date"] == "2026-09-01" and date_rule["lead_days"] == 2


def test_lot_to_rules_optional_parts():
    # 只有止盈 (无止损/无到期) → 无 date 规则
    price, date_rule = lots_domain.lot_to_rules(_lot(stop_pct=0, remind_date=None))
    assert price is not None and date_rule is None
    assert len(price["conditions"]) == 1
    # 只有到期 (无止盈/止损) → 无 price 规则
    price, date_rule = lots_domain.lot_to_rules(_lot(target_pct=0, stop_pct=0))
    assert price is None and date_rule is not None


def test_lot_to_rules_foreign_market_uses_raw_close():
    """美股批次: 规则带 market=us, 价格条件用 raw_close (实时原价), 通过校验。"""
    price, date_rule = lots_domain.lot_to_rules(_lot(symbol="NVDA.US", cost_price=100, target_pct=35, stop_pct=10))
    assert price is not None and price["market"] == "us"
    assert price["conditions"] == [
        {"field": "raw_close", "op": ">=", "value": 135.0},
        {"field": "raw_close", "op": "<=", "value": 90.0},
    ]
    monitor_rules.validate(price)
    assert date_rule is not None and date_rule["market"] == "us"
    monitor_rules.validate(date_rule)
    # 港股同样
    price_hk, _ = lots_domain.lot_to_rules(_lot(symbol="00700.HK", cost_price=500, target_pct=10, stop_pct=5))
    assert price_hk is not None and price_hk["market"] == "hk"
    monitor_rules.validate(price_hk)


def test_validate_lot_rules_and_errors():
    lots_domain.validate_lot(lots_domain.normalize_lot(_lot()))
    for overrides in (
        {"symbol": " "},
        {"cost_price": 0},
        {"qty": -1},
        {"target_pct": -1},
        {"lead_days": -1},
        {"remind_date": "2026/09/01"},
        {"buy_date": "bad"},
        {"target_pct": 0, "stop_pct": 0, "remind_date": None},
    ):
        with pytest.raises(ValueError):
            lots_domain.validate_lot({**_lot(), **overrides})
    # 止跌价高于成本价 → 负的止损% (锁盈/回撤保护线), 合法
    lots_domain.validate_lot({**_lot(), "stop_pct": -5})


def test_lot_to_rules_stop_above_cost_protection_line():
    """止跌价高于成本价 → 负的止损%: 触发价高于成本, 消息标注锁盈, 规则校验通过。"""
    price, _ = lots_domain.lot_to_rules(_lot(target_pct=0, stop_pct=-5))
    assert price is not None
    assert price["conditions"] == [{"field": "close", "op": "<=", "value": 1575.0}]  # 1500 × 1.05
    assert "锁盈5%" in price["message"]
    monitor_rules.validate(price)


def test_validate_lot_fee_fields():
    """手续费字段: 固定费用非负有限, 卖出笔数非负整数, 变动手续费暂拒绝。"""
    for overrides in (
        {"buy_fee": -1},
        {"sell_fee": -1},
        {"buy_fee": float("inf")},
        {"sell_count": -1},
        {"sell_count": 1.5},
        {"fee_mode": "variable"},
        {"fee_mode": "percent"},
    ):
        with pytest.raises(ValueError):
            lots_domain.validate_lot({**_lot(), **overrides})
    lots_domain.validate_lot({**_lot(), "fee_mode": "fixed", "buy_fee": 2, "sell_fee": 2, "sell_count": 2})


def test_validate_lot_level_modes():
    """止盈/止损输入口径: 仅接受 pct / price, 非法值拒绝; 默认百分比。"""
    for overrides in ({"target_mode": "percent"}, {"target_mode": ""}, {"stop_mode": "price2"}, {"stop_mode": "fixed"}):
        with pytest.raises(ValueError):
            lots_domain.validate_lot({**_lot(), **overrides})
    lots_domain.validate_lot({**_lot(), "target_mode": "price", "stop_mode": "pct"})
    lots_domain.validate_lot({**_lot(), "target_mode": "pct", "stop_mode": "price"})


def test_validate_lot_fee_records():
    """交易手续费记录: 每笔类型 buy/sell, 金额非负有限, 日期 YYYY-MM-DD。"""
    rec = {"id": "fee_1", "kind": "buy", "amount": 2, "date": None, "note": None}
    lots_domain.validate_lot({**_lot(), "fee_records": [rec, {**rec, "id": "fee_2", "kind": "sell"}]})
    for bad in (
        "not-list",
        [{"kind": "hold", "amount": 2}],
        [{"kind": "buy", "amount": -1}],
        [{"kind": "buy", "amount": float("nan")}],
        [{"kind": "buy", "amount": 2, "date": "2026/1/1"}],
    ):
        with pytest.raises(ValueError):
            lots_domain.validate_lot({**_lot(), "fee_records": bad})


def test_normalize_lot_defaults():
    n = lots_domain.normalize_lot({"id": "lot_x", "symbol": "600519.SH", "cost_price": 10})
    assert n["qty"] == 0 and n["lead_days"] == 1
    assert n["fee_mode"] == "fixed" and n["buy_fee"] == 0 and n["sell_fee"] == 0 and n["sell_count"] == 0
    assert n["target_mode"] == "pct" and n["stop_mode"] == "pct"
    assert n["fee_records"] == []
    assert n["created_at"]
    assert n["symbol"] == "600519.SH"


def test_normalize_lot_migrates_legacy_fee_fields():
    """旧标量字段迁移为一笔买入 + N 笔卖出记录 (每笔固定金额)。"""
    n = lots_domain.normalize_lot({**_lot(), "buy_fee": 2, "sell_fee": 2, "sell_count": 2})
    kinds = [r["kind"] for r in n["fee_records"]]
    assert kinds == ["buy", "sell", "sell"]
    assert all(r["amount"] == 2 for r in n["fee_records"])
    assert lots_domain.lot_fees(n) == 6


def test_net_pnl_fee_records():
    """盈亏 = 未实现 (现价×持仓) + 已实现 (卖出成交价) − 每笔手续费记录之和。"""
    lot = {**_lot(), "cost_price": 100, "qty": 3, "fee_records": [
        {"id": "f1", "kind": "buy", "amount": 2, "qty": 3, "price": None, "date": None},
    ]}
    assert lots_domain.holding_qty(lot) == 6                            # 初始3 + 加仓3
    assert lots_domain.net_pnl(lot, 105) == 30 - 2
    lot["fee_records"].append({"id": "f2", "kind": "sell", "amount": 2, "qty": 1, "price": 110, "date": None})
    assert lots_domain.holding_qty(lot) == 5
    # 未实现 5股×5=25 + 已实现 (110−100)×1=10 − 手续费4 = 31
    assert lots_domain.net_pnl(lot, 105) == 31
    lot["fee_records"].append({"id": "f3", "kind": "sell", "amount": 2, "qty": 2, "price": 108, "date": None})
    assert lots_domain.holding_qty(lot) == 3
    # 未实现 3股×5=15 + 已实现 10+16=26 − 手续费6 = 35
    assert lots_domain.net_pnl(lot, 105) == 35
    assert lots_domain.net_pnl(lot, None) is None


def test_net_pnl_realized_after_clear():
    """全部卖出后 (持仓为 0) 仍返回已实现合计; 未建仓才返回 None。"""
    lot = {**_lot(), "cost_price": 100, "qty": 3, "fee_records": [
        {"id": "f1", "kind": "sell", "amount": 2, "qty": 3, "price": 110, "date": None},
    ]}
    assert lots_domain.holding_qty(lot) == 0
    assert lots_domain.net_pnl(lot, 105) == (110 - 100) * 3 - 2         # 已实现 30 − 手续费 2
    assert lots_domain.net_pnl({**lot, "qty": 0, "fee_records": []}, 105) is None


def test_validate_lot_rejects_oversell():
    """卖出股数合计不能超过 初始数量 + 累计买入。"""
    lot = {**_lot(), "qty": 3, "fee_records": [
        {"id": "f1", "kind": "sell", "amount": 2, "qty": 2},
        {"id": "f2", "kind": "sell", "amount": 2, "qty": 2},
    ]}
    with pytest.raises(ValueError, match="不能超过持仓数量"):
        lots_domain.validate_lot(lot)
    lots_domain.validate_lot({**lot, "fee_records": [
        {"id": "f1", "kind": "buy", "amount": 2, "qty": 1},
        {"id": "f2", "kind": "sell", "amount": 2, "qty": 4},
    ]})


# ── sync_lot 一致性 (校验先行 / 级联 / 单次重载) ─────────
def test_sync_lot_validates_rules_before_write(tmp_path, monkeypatch):
    engine = _EngineStub()
    request = _make_request(tmp_path, engine)
    _patch_channels(monkeypatch)
    reloaded = []
    monkeypatch.setattr(lots_api, "_reload_engine", lambda r: reloaded.append(1))

    def boom(_rule) -> None:
        raise ValueError("bad rule")

    monkeypatch.setattr("app.strategy.monitor_rules.validate", boom)
    with pytest.raises(HTTPException) as ei:
        lots_api.sync_lot(request, _lot())
    assert ei.value.status_code == 400
    # 批次文件、规则文件、引擎重载 都不该发生 (避免半成品)
    assert not _lot_path(tmp_path, "lot_test1").exists()
    assert reloaded == []
    rules_dir = tmp_path / "user_data" / "monitor_rules"
    assert not rules_dir.exists() or list(rules_dir.glob("*.json")) == []


def test_sync_lot_writes_lot_rules_and_reloads_once(tmp_path, monkeypatch):
    engine = _EngineStub()
    request = _make_request(tmp_path, engine)
    _patch_channels(monkeypatch)
    reloaded = []
    monkeypatch.setattr(lots_api, "_reload_engine", lambda r: reloaded.append(1))

    lots_api.sync_lot(request, _lot())
    assert _lot_path(tmp_path, "lot_test1").exists()
    price = monitor_rules.load_one(tmp_path, "lot_test1_p")
    date_rule = monitor_rules.load_one(tmp_path, "lot_test1_d")
    assert price is not None and price["lot_id"] == "lot_test1"
    assert price["conditions"][0] == {"field": "close", "op": ">=", "value": 1650.0}
    assert date_rule is not None and date_rule["remind_date"] == "2026-09-01"
    assert len(reloaded) == 1


def test_sync_lot_removes_rules_when_monitor_point_removed(tmp_path, monkeypatch):
    engine = _EngineStub()
    request = _make_request(tmp_path, engine)
    _patch_channels(monkeypatch)
    monkeypatch.setattr(lots_api, "_reload_engine", lambda r: None)
    lots_api.sync_lot(request, _lot())
    # 编辑后只剩止盈, 无到期 → date 规则应被级联删除
    lots_api.sync_lot(request, _lot(remind_date=None))
    assert monitor_rules.load_one(tmp_path, "lot_test1_d") is None
    assert monitor_rules.load_one(tmp_path, "lot_test1_p") is not None


def test_delete_lot_removes_lot_and_both_rules(tmp_path, monkeypatch):
    engine = _EngineStub()
    request = _make_request(tmp_path, engine)
    _patch_channels(monkeypatch)
    monkeypatch.setattr(lots_api, "_reload_engine", lambda r: None)
    lots_api.sync_lot(request, _lot())
    lots_api.delete_lot("lot_test1", request)
    assert not _lot_path(tmp_path, "lot_test1").exists()
    assert monitor_rules.load_one(tmp_path, "lot_test1_p") is None
    assert monitor_rules.load_one(tmp_path, "lot_test1_d") is None


def test_sync_lot_etf_resolves_asset_type(tmp_path, monkeypatch):
    engine = _EngineStub()
    repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path),
        resolve_asset_type=lambda _symbol: "etf",
    )
    state = SimpleNamespace(repo=repo, monitor_engine=engine)
    request = SimpleNamespace(app=SimpleNamespace(state=state))
    _patch_channels(monkeypatch)
    monkeypatch.setattr(lots_api, "_reload_engine", lambda r: None)
    lots_api.sync_lot(request, _lot(symbol="510300.SH"))
    # 止盈止损价格规则须走 ETF 监控轮才会触发, 故 asset_type 必须为 etf
    price = monitor_rules.load_one(tmp_path, "lot_test1_p")
    date_rule = monitor_rules.load_one(tmp_path, "lot_test1_d")
    assert price is not None and price["asset_type"] == "etf"
    assert date_rule is not None and date_rule["asset_type"] == "etf"


def test_upsert_lot_invalid_returns_400(tmp_path, monkeypatch):
    engine = _EngineStub()
    request = _make_request(tmp_path, engine)
    _patch_channels(monkeypatch)
    with pytest.raises(HTTPException) as ei:
        lots_api.upsert_lot(lots_api.LotModel(**_lot(cost_price=0)), request)
    assert ei.value.status_code == 400
    assert "cost_price" in str(ei.value.detail)
