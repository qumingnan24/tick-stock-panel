"""批次登记域 — 薄"批次"页 (持仓提醒): 只生成监控规则, 不做会计。

每行一个买入批次 → 派生两条规则: lot_{id}_p (price 止盈止损) / lot_{id}_d (date 到期提醒)。
记账/加减仓属"交易口径", 不在本模块 (issue #230)。纯函数 + 文件存储 (统一契约 Store,
收口见 app/definitions.py), 不做 API、不做引擎重载。
"""
from __future__ import annotations

import math
import uuid
from datetime import UTC, datetime
from datetime import date as _date
from pathlib import Path

from app.definitions import JsonDefinitionStore
from app.markets import market_of
from app.strategy import monitor_rules
from app.strategy.monitor import MonitorRuleEngine  # 复用条件文本拼装 (静态方法)

# id 需满足规则 id 同款正则, 且为后缀留位: 派生规则 {id}_p/_d 不得超过 40 字符
_ID = monitor_rules.ID_RE
_MAX_ID_LEN = 40 - 2  # 派生规则 id 后缀 "_p" / "_d"


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


# ── 校验与归一化 ────────────────────────────────────────
def validate_lot(lot: dict) -> None:
    """校验批次字段, 非法抛 ValueError (中文信息)。"""
    lot_id = lot.get("id")
    if lot_id is not None and (
        not isinstance(lot_id, str) or not _ID.match(lot_id) or len(lot_id) > _MAX_ID_LEN
    ):
        raise ValueError(f"批次 id 非法 (仅小写字母数字下划线, 且需为派生规则 id 留位): {lot_id!r}")
    if not (lot.get("symbol") or "").strip():
        raise ValueError("symbol 不能为空")
    cost = lot.get("cost_price")
    if isinstance(cost, bool) or not isinstance(cost, (int, float)) or cost <= 0:
        raise ValueError("cost_price 必须是正数")
    qty = lot.get("qty", 0)
    if isinstance(qty, bool) or not isinstance(qty, (int, float)) or qty < 0:
        raise ValueError("数量 不能为负数")
    for key, label in (("target_pct", "止盈%"), ("stop_pct", "止损%")):
        v = lot.get(key, 0)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            raise ValueError(f"{label} 必须是有限数字")
    if lot.get("target_pct", 0) < 0:
        raise ValueError("止盈% 不能为负数 (止盈价须高于成本价)")
    # 止损% 允许负数: 止跌价高于成本价时表示高于成本的回撤保护线 (锁盈)
    for key in ("target_mode", "stop_mode"):
        mode = lot.get(key, "pct")
        if mode not in ("pct", "price"):
            raise ValueError(f"{key} 必须是 pct(百分比) 或 price(价格)")
    lead = lot.get("lead_days", 0)
    if isinstance(lead, bool) or not isinstance(lead, int) or lead < 0:
        raise ValueError("lead_days 必须是非负整数")
    fee_mode = lot.get("fee_mode", "fixed")
    if fee_mode not in ("fixed", "variable"):
        raise ValueError("fee_mode 必须是 fixed 或 variable")
    if fee_mode != "fixed":
        raise ValueError("目前仅支持固定手续费 (fee_mode=fixed)，变动手续费暂未支持")
    for key, label in (("buy_fee", "固定买入手续费"), ("sell_fee", "固定卖出手续费")):
        v = lot.get(key, 0)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0:
            raise ValueError(f"{label} 必须是非负数字")
    sell_count = lot.get("sell_count", 0)
    if isinstance(sell_count, bool) or not isinstance(sell_count, int) or sell_count < 0:
        raise ValueError("卖出笔数必须是非负整数")
    fee_records = lot.get("fee_records")
    if fee_records is not None:
        if not isinstance(fee_records, list):
            raise ValueError("手续费记录必须是数组")
        for rec in fee_records:
            if not isinstance(rec, dict):
                raise ValueError("手续费记录格式错误")
            if rec.get("kind", "buy") not in ("buy", "sell"):
                raise ValueError("手续费记录类型必须是 buy(买入) 或 sell(卖出)")
            amount = rec.get("amount", 0)
            if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not math.isfinite(amount) or amount < 0:
                raise ValueError("手续费记录金额必须是非负数字")
            qty = rec.get("qty", 0)
            if isinstance(qty, bool) or not isinstance(qty, (int, float)) or not math.isfinite(qty) or qty < 0:
                raise ValueError("手续费记录股数必须是非负数字")
            price = rec.get("price")
            if price not in (None, "") and (
                isinstance(price, bool) or not isinstance(price, (int, float))
                or not math.isfinite(price) or price <= 0
            ):
                raise ValueError("手续费记录价格必须是正数字")
            raw = rec.get("date")
            if raw not in (None, ""):
                try:
                    _date.fromisoformat(raw)
                except ValueError:
                    raise ValueError(f"手续费记录日期必须是 YYYY-MM-DD: {raw!r}") from None
    base_qty = float(lot.get("qty", 0) or 0)
    if isinstance(fee_records, list):
        bought = sum(float(rec.get("qty") or 0) for rec in fee_records if rec.get("kind") == "buy")
        sold = sum(float(rec.get("qty") or 0) for rec in fee_records if rec.get("kind") == "sell")
        if sold > base_qty + bought:
            raise ValueError("卖出股数不能超过持仓数量 (初始数量 + 累计买入 − 累计卖出)")
    for key, label in (("buy_date", "买入日期"), ("remind_date", "到期日")):
        raw = lot.get(key)
        if raw not in (None, ""):
            try:
                _date.fromisoformat(raw)
            except ValueError:
                raise ValueError(f"{label} 必须是 YYYY-MM-DD: {raw!r}") from None
    if not (lot.get("target_pct", 0) > 0 or lot.get("stop_pct", 0) != 0 or lot.get("remind_date")):
        raise ValueError("止盈 / 止损 / 到期日 至少设置一项 (否则无监控点)")


def normalize_lot(lot: dict) -> dict:
    """补全默认字段, 返回规范化后的批次 (不校验)。"""
    d = dict(lot)
    d["symbol"] = (d.get("symbol") or "").strip()
    d.setdefault("qty", 0)
    d.setdefault("cost_price", 0)
    d.setdefault("buy_date", None)
    d.setdefault("target_pct", 0)
    d.setdefault("stop_pct", 0)
    d.setdefault("target_mode", "pct")
    d.setdefault("stop_mode", "pct")
    d.setdefault("remind_date", None)
    d.setdefault("lead_days", 1)
    d.setdefault("fee_mode", "fixed")
    d.setdefault("buy_fee", 0)
    d.setdefault("sell_fee", 0)
    d.setdefault("sell_count", 0)
    d["fee_records"] = _normalize_fee_records(d)
    d.setdefault("created_at", _now_iso())
    return d


def _normalize_fee_records(lot: dict) -> list[dict]:
    """手续费交易记录: 新字段直接归一; 旧标量字段 (buy_fee/sell_fee/sell_count) 迁移成记录。"""
    raw = lot.get("fee_records")
    if isinstance(raw, list):
        records: list[dict] = []
        for rec in raw:
            if not isinstance(rec, dict):
                continue
            records.append({
                "id": str(rec.get("id") or f"fee_{uuid.uuid4().hex[:10]}"),
                "kind": rec.get("kind", "buy"),
                "amount": float(rec.get("amount") or 0),
                "qty": float(rec.get("qty") or 0),
                "price": float(rec["price"]) if isinstance(rec.get("price"), (int, float)) and not isinstance(rec.get("price"), bool) else None,
                "date": rec.get("date") or None,
                "note": rec.get("note") or None,
            })
        return records
    # 旧字段: 一笔买入 + N 笔卖出 (每笔固定金额, 与股数无关)
    buy = float(lot.get("buy_fee") or 0)
    sell = float(lot.get("sell_fee") or 0)
    count = int(lot.get("sell_count") or 0)
    records = []
    if buy > 0:
        records.append({"id": f"fee_{uuid.uuid4().hex[:10]}", "kind": "buy", "amount": buy, "qty": 0, "price": None, "date": None, "note": "由旧字段迁移"})
    for _ in range(count):
        if sell > 0:
            records.append({"id": f"fee_{uuid.uuid4().hex[:10]}", "kind": "sell", "amount": sell, "qty": 0, "price": None, "date": None, "note": "由旧字段迁移"})
    return records


def holding_qty(lot: dict) -> float:
    """当前持仓数量 = 初始数量 + 累计买入股数 − 累计卖出股数 (下限 0)。"""
    base = float(lot.get("qty") or 0)
    records = lot.get("fee_records")
    if isinstance(records, list):
        bought = sum(float(rec.get("qty") or 0) for rec in records if isinstance(rec, dict) and rec.get("kind") == "buy")
        sold = sum(float(rec.get("qty") or 0) for rec in records if isinstance(rec, dict) and rec.get("kind") == "sell")
        return max(0.0, base + bought - sold)
    return max(0.0, base)


def lot_fees(lot: dict) -> float:
    """手续费合计 = 全部买入/卖出交易记录金额之和。"""
    records = lot.get("fee_records")
    if isinstance(records, list):
        return sum(float(rec.get("amount") or 0) for rec in records if isinstance(rec, dict))
    return float(lot.get("buy_fee") or 0) + float(lot.get("sell_fee") or 0) * int(lot.get("sell_count") or 0)


def pnl_breakdown(lot: dict, close: float | None) -> dict | None:
    """批次盈亏拆分 (纯函数, 供展示/工具复用)。

    未实现 = (现价 − 成本) × 当前持仓; 已实现 = 每笔卖出 (成交价 − 成本) × 卖出股数
    (未填成交价时按现价计); 手续费 = 每笔交易记录金额之和; 合计 = 未实现 + 已实现 − 手续费。
    无现价、成本或完全未建仓时返回 None (不伪造成 0); 已清仓仍返回已实现合计。
    """
    if close is None:
        return None
    cost = lot.get("cost_price")
    holding = holding_qty(lot)
    if not isinstance(cost, (int, float)) or cost <= 0:
        return None
    records = lot.get("fee_records")
    record_list = records if isinstance(records, list) else []
    realized = 0.0
    for rec in record_list:
        if not isinstance(rec, dict) or rec.get("kind") != "sell":
            continue
        qty = float(rec.get("qty") or 0)
        if qty <= 0:
            continue
        price = rec.get("price")
        sell_price = float(price) if isinstance(price, (int, float)) and not isinstance(price, bool) and price > 0 else float(close)
        realized += (sell_price - float(cost)) * qty
    unrealized = (float(close) - float(cost)) * holding
    fees = lot_fees(lot)
    if holding <= 0 and realized == 0 and not record_list:
        return None
    return {"unrealized": unrealized, "realized": realized, "fees": fees, "total": unrealized + realized - fees}


def net_pnl(lot: dict, close: float | None) -> float | None:
    """实际盈亏合计 (已实现 + 未实现 − 手续费)。"""
    breakdown = pnl_breakdown(lot, close)
    return breakdown["total"] if breakdown is not None else None


# ── 持久化 (统一契约 Store; normalize_lot 在上方定义) ────
# 只认 lot_*.json — 目录里的其他文件 (误放的导出等) 不进读取面。
_LOT_STORE = JsonDefinitionStore(
    "user_data/lots", glob_pattern="lot_*.json", label="lot", normalize=normalize_lot
)


def load_all(data_dir: Path) -> list[dict]:
    """读取全部批次。损坏的文件被跳过。"""
    return _LOT_STORE.load_all(data_dir)


def save_one(data_dir: Path, lot: dict) -> None:
    _LOT_STORE.save_one(data_dir, lot)


def delete_one(data_dir: Path, lot_id: str) -> bool:
    return _LOT_STORE.delete_one(data_dir, lot_id)


# ── 批次 → 监控规则 (纯映射) ───────────────────────────
def lot_to_rules(lot: dict) -> tuple[dict | None, dict | None]:
    """批次 → (price 止盈止损规则, date 到期规则); 无对应监控点时返回 None。

    纯映射不做 I/O; 规则 id 派生自批次 id ({lot_id}_p/_d), 保证稳定可级联。
    """
    symbol = lot["symbol"]
    lot_id = lot["id"]
    market = market_of(symbol)
    cost = float(lot["cost_price"])
    target = float(lot.get("target_pct", 0))
    stop = float(lot.get("stop_pct", 0))
    qty = float(lot.get("qty", 0) or 0)
    qty_text = f" · {qty:g}股" if qty > 0 else ""
    # A股价格规则用前复权 close; 港美股实时快照只有原价, 用 raw_close 口径
    price_field = "raw_close" if market != "cn" else "close"

    conds: list[dict] = []
    if target > 0:
        conds.append({"field": price_field, "op": ">=", "value": round(cost * (1 + target / 100), 4)})
    if stop != 0:
        conds.append({"field": price_field, "op": "<=", "value": round(cost * (1 - stop / 100), 4)})
    price_rule = None
    if conds:
        msg = f"批次止盈止损 · 成本{cost:g}"
        if target > 0:
            msg += f" · 止盈{target:g}%"
        if stop > 0:
            msg += f" · 止损{stop:g}%"
        elif stop < 0:
            msg += f" · 锁盈{-stop:g}%"
        msg += qty_text
        cond_text = MonitorRuleEngine._format_conditions_text({"logic": "or"}, conds)
        if cond_text:
            msg += f" · {cond_text}"
        price_rule = {
            "id": f"{lot_id}_p",
            "name": f"批次止盈止损 · {symbol}",
            "type": "price",
            "asset_type": "stock",
            "scope": "symbols",
            "symbols": [symbol],
            "conditions": conds,
            "logic": "or",
            "cooldown_seconds": 86400,
            "severity": "warn",
            "message": msg,
            "enabled": True,
            "lot_id": lot_id,
            "market": market,
        }

    date_rule = None
    if lot.get("remind_date"):
        lead = int(lot.get("lead_days", 1))
        date_rule = {
            "id": f"{lot_id}_d",
            "name": f"批次到期 · {symbol}",
            "type": "date",
            "asset_type": "stock",
            "scope": "symbols",
            "symbols": [symbol],
            "remind_date": lot["remind_date"],
            "lead_days": lead,
            "cooldown_seconds": 86400,
            "severity": "info",
            # 提前天数由引擎 evaluate_date_rules 统一追加, 这里只放静态部分
            "message": f"批次到期提醒 · {lot['remind_date']}{qty_text}",
            "enabled": True,
            "lot_id": lot_id,
            "market": market,
        }
    return price_rule, date_rule
