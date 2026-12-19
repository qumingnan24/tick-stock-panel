"""持仓提醒：按批次回放交易、计算移动均价与盈亏，并派生止盈止损和到期规则。"""
from __future__ import annotations

import math
import uuid
from datetime import UTC, datetime
from datetime import date as _date
from pathlib import Path
from typing import NamedTuple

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
    if isinstance(cost, bool) or not isinstance(cost, (int, float)) or not math.isfinite(cost) or cost <= 0:
        raise ValueError("cost_price 必须是正数")
    qty = lot.get("qty", 0)
    if isinstance(qty, bool) or not isinstance(qty, (int, float)) or not math.isfinite(qty) or qty < 0:
        raise ValueError("数量 不能为负数")
    for key, label in (("target_pct", "止盈%"), ("stop_pct", "止损%")):
        v = lot.get(key, 0)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            raise ValueError(f"{label} 必须是有限数字")
    if lot.get("target_pct", 0) < 0 and not (
        lot.get("target_mode") == "price" and lot.get("target_price") is not None
    ):
        raise ValueError("止盈% 不能为负数 (止盈价须高于成本价)")
    # 止损% 允许负数: 止跌价高于成本价时表示高于成本的回撤保护线 (锁盈)
    for kind in ("target", "stop"):
        mode = lot.get(f"{kind}_mode", "pct")
        if mode not in ("pct", "price"):
            raise ValueError(f"{kind}_mode 必须是 pct(百分比) 或 price(价格)")
        price = lot.get(f"{kind}_price")
        if mode == "price" and price is not None and (
            isinstance(price, bool) or not isinstance(price, (int, float))
            or not math.isfinite(price) or price <= 0
        ):
            raise ValueError("指定提醒价格必须是正数")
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
    if _position(lot) is None:
        raise ValueError("卖出股数不能超过持仓数量，请检查交易日期和顺序")
    for key, label in (("buy_date", "买入日期"), ("remind_date", "到期日")):
        raw = lot.get(key)
        if raw not in (None, ""):
            try:
                _date.fromisoformat(raw)
            except ValueError:
                raise ValueError(f"{label} 必须是 YYYY-MM-DD: {raw!r}") from None
    if not (lot.get("target_pct", 0) > 0 or lot.get("stop_pct", 0) != 0 or lot.get("remind_date")
            or _fixed_price(lot, "target") or _fixed_price(lot, "stop")):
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
    for kind in ("target", "stop"):
        d[f"{kind}_price"] = _fixed_price(d, kind)
    if d["target_price"] is not None or d["stop_price"] is not None:
        position = _position(d)
        if position and position.cost > 0:
            d["target_pct"], d["stop_pct"] = _level_percentages(d, position.cost)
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


class _Position(NamedTuple):
    qty: float
    cost: float
    realized: float


def _position(lot: dict, close: float | None = None) -> _Position | None:
    qty = float(lot.get("qty") or 0)
    cost = float(lot.get("cost_price") or 0)
    realized = 0.0
    trades = [record for record in lot.get("fee_records") or [] if record.get("qty")]
    if all(record.get("date") for record in trades):
        trades.sort(key=lambda record: record["date"])
    for record in trades:
        shares = float(record["qty"])
        price = record.get("price")
        if record.get("kind", "buy") == "buy":
            if price:
                cost = (qty * cost + shares * price) / (qty + shares) if qty else float(price)
            qty += shares
        else:
            if math.isclose(qty, shares, rel_tol=1e-12):
                qty = 0.0
            elif shares > qty:
                return None
            else:
                qty -= shares
            sale = price or close
            if sale is not None:
                realized += (sale - cost) * shares
    return _Position(qty, cost, realized)


def holding_qty(lot: dict) -> float:
    position = _position(lot)
    if position is None:
        raise ValueError("卖出股数不能超过持仓数量，请检查交易日期和顺序")
    return position.qty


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
    if not isinstance(cost, (int, float)) or cost <= 0:
        return None
    position = _position(lot, close)
    if position is None:
        return None
    holding, cost, realized = position
    unrealized = float(close) * holding - cost * holding
    fees = lot_fees(lot)
    if holding <= 0 and realized == 0 and not lot.get("fee_records"):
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
def _fixed_price(lot: dict, kind: str) -> float | None:
    """旧批次只保存了相对初始成本的百分比，不能用加仓后的均价还原指定价。"""
    if lot.get(f"{kind}_mode") != "price":
        return None
    price = lot.get(f"{kind}_price")
    if price is not None:
        return price
    pct = lot.get(f"{kind}_pct", 0)
    if not pct:
        return None
    return round(lot["cost_price"] * (1 + (pct if kind == "target" else -pct) / 100), 4)


def _level_percentages(lot: dict, cost: float) -> tuple[float, float]:
    target = float(lot.get("target_pct", 0))
    stop = float(lot.get("stop_pct", 0))
    target_price = _fixed_price(lot, "target")
    stop_price = _fixed_price(lot, "stop")
    if target_price is not None:
        target = round((target_price - cost) / cost * 100, 6)
    if stop_price is not None:
        stop = round((cost - stop_price) / cost * 100, 6)
    return target, stop


def lot_to_rules(lot: dict) -> tuple[dict | None, dict | None]:
    """批次 → (price 止盈止损规则, date 到期规则); 无对应监控点时返回 None。

    纯映射不做 I/O; 规则 id 派生自批次 id ({lot_id}_p/_d), 保证稳定可级联。
    """
    symbol = lot["symbol"]
    lot_id = lot["id"]
    market = market_of(symbol)
    position = _position(lot)
    if position is None:
        raise ValueError("卖出股数不能超过持仓数量，请检查交易日期和顺序")
    qty, cost, _ = position
    target, stop = _level_percentages(lot, cost)
    target_price = _fixed_price(lot, "target")
    stop_price = _fixed_price(lot, "stop")
    qty_text = f" · {qty:g}股" if qty > 0 else ""
    # A股价格规则用前复权 close; 港美股实时快照只有原价, 用 raw_close 口径
    price_field = "raw_close" if market != "cn" else "close"

    conds: list[dict] = []
    if target_price is not None or target > 0:
        value = target_price if target_price is not None else round(cost * (1 + target / 100), 4)
        conds.append({"field": price_field, "op": ">=", "value": value})
    if stop_price is not None or stop != 0:
        value = stop_price if stop_price is not None else round(cost * (1 - stop / 100), 4)
        conds.append({"field": price_field, "op": "<=", "value": value})
    price_rule = None
    if conds:
        msg = f"批次止盈止损 · 成本{cost:g}"
        if target_price is not None or target > 0:
            msg += f" · 止盈{target:g}%"
        if stop > 0:
            msg += f" · 止损{stop:g}%"
        elif stop < 0:
            msg += f" · 锁盈{-stop:g}%"
        elif stop_price is not None:
            msg += f" · 止跌价{stop_price:g}"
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
