from __future__ import annotations

from datetime import date

import polars as pl

from app.markets import get_market
from app.services.fs_utils import atomic_write_parquet
from app.services.regime_builder import STATE_LABELS, _score


def load_history(data_dir, market):
    get_market(market)
    path = data_dir / "regime" / f"history_{market}.parquet"
    return pl.read_parquet(path, glob=False) if path.exists() else pl.DataFrame()


def recompute(repo, market, start=None, end=None):
    get_market(market)
    end = end or repo.latest_enriched_date_market(market)
    if end is None:
        return pl.DataFrame()
    frame = repo.get_enriched_range_market(
        market, start or date(1970, 1, 1), end,
        columns=["symbol", "date", "close", "change_pct", "ma20", "high_60d", "low_60d", "amount"],
    )
    if frame.is_empty():
        return frame
    frame = frame.with_columns(
        pl.col("change_pct").fill_null(0),
        pl.col("high_60d").gt(0).and_(pl.col("close") >= pl.col("high_60d") * .995).fill_null(False).alias("_high"),
        pl.col("low_60d").gt(0).and_(pl.col("close") <= pl.col("low_60d") * 1.005).fill_null(False).alias("_low"),
    )
    aggregated = frame.group_by("date").agg(
        pl.len().alias("total"),
        (pl.col("change_pct") > 0).sum().alias("up_count"),
        (pl.col("change_pct") < 0).sum().alias("down_count"),
        pl.col("change_pct").mean().alias("avg_pct"),
        pl.col("change_pct").median().alias("median_pct"),
        (pl.col("change_pct") <= -.03).sum().alias("strong_down"),
        pl.col("_high").sum().alias("limit_up"), pl.col("_low").sum().alias("limit_down"),
        (pl.col("close") > pl.col("ma20")).sum().alias("above"),
        pl.col("amount").sum().alias("total_amount"),
    ).sort("date")
    rows = []
    for row in aggregated.to_dicts():
        total = row["total"]
        up_pct = row["up_count"] / total * 100
        down_pct = row["down_count"] / total * 100
        above_pct = row["above"] / total * 100
        profit = _score(up_pct, 20, 80) * .6 + _score(row["avg_pct"], -.025, .025) * .4
        momentum = _score(row["limit_up"] / total * 100, .5, 8) * .6 + _score(row["limit_up"] - row["limit_down"], -20, 40) * .4
        resilience = 100 - (_score(down_pct, 20, 80) * .55 + _score(row["strong_down"] / total * 100, 1, 12) * .45)
        trend = _score(above_pct, 20, 80) * .5 + _score(row["avg_pct"], -.025, .025) * .5
        score = round(profit * .35 + momentum * .25 + resilience * .2 + trend * .2)
        state = "strong" if score >= 70 else "lean_strong" if score >= 55 else "range" if score >= 45 else "lean_weak" if score >= 30 else "weak"
        rows.append({
            **row, "state": state, "label": STATE_LABELS[state], "score": score,
            "market": market, "profit_score": round(profit), "speculation_score": round(momentum),
            "resilience_score": round(resilience), "trend_score": round(trend),
            "above_ma20_pct": above_pct, "up_ratio": row["up_count"] / total,
            "index_pct": row["avg_pct"] * 100, "broken_limit": 0, "max_consecutive": 0,
            "seal_rate": 0., "avg_turnover": None,
        })
    result = pl.DataFrame(rows)
    previous = load_history(repo.store.data_dir, market)
    if not previous.is_empty():
        result = pl.concat([previous, result], how="diagonal_relaxed").unique("date", keep="last").sort("date")
    out = repo.store.data_dir / "regime" / f"history_{market}.parquet"
    out.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_parquet(result, out)
    return pl.DataFrame(rows)
