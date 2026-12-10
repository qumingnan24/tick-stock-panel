from __future__ import annotations

from datetime import date
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request

from app.services import index_sync_market

router = APIRouter(prefix="/api/indices/market", tags=["indices-market"])
Market = Literal["hk", "us"]


@router.get("/list")
def market_indices_list(request: Request, market: Market = "hk"):
    items = index_sync_market.list_market_indices(market)
    return {"results": items, "count": len(items)}


@router.get("/quotes")
def market_indices_quotes(request: Request, market: Market = "hk"):
    quote_service = getattr(request.app.state, "quote_service", None)
    live = quote_service.get_market_index_quotes(market) if quote_service else None
    live_rows = {row["symbol"]: row for row in live.to_dicts()} if live is not None else {}
    rows = []
    for item in index_sync_market.list_market_indices(market):
        if item["symbol"] in live_rows:
            row = live_rows[item["symbol"]]
            rows.append({**item, **row, "date": str(row["date"]), "pct": row.get("change_pct")})
            continue
        frame = request.app.state.repo.get_market_index_daily(market, item["symbol"], days=2)
        if frame.is_empty():
            continue
        latest = frame.tail(1).to_dicts()[0]
        previous = frame["close"][-2] if frame.height > 1 else None
        change = latest["close"] / previous - 1 if previous else None
        rows.append({
            **item, "date": str(latest["date"]), "close": latest["close"],
            "last_price": latest["close"], "change_pct": change, "pct": change, "source": "index_daily",
        })
    return {"rows": rows, "count": len(rows)}


@router.get("")
def market_indices(request: Request, market: Market = "hk"):
    quotes = {row["symbol"]: row for row in market_indices_quotes(request, market)["rows"]}
    return {"market": market, "items": [
        {**item, "latest": quotes.get(item["symbol"])}
        for item in index_sync_market.list_market_indices(market)
    ]}


@router.get("/daily")
@router.get("/kline")
def market_indices_daily(
    request: Request, symbol: str, market: Market = "hk",
    days: int = Query(250, ge=1, le=800), start: date | None = None, end: date | None = None,
):
    try:
        frame = request.app.state.repo.get_market_index_daily(market, symbol, start, end, days)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    rows = [{**row, "date": str(row["date"])} for row in frame.to_dicts()]
    info = next((item for item in index_sync_market.list_market_indices(market) if item["symbol"] == symbol), None)
    return {"symbol": symbol, "market": market, "rows": rows, "index_info": info}


@router.get("/minute")
def market_indices_minute(request: Request, symbol: str, market: Market = "hk"):
    return {"symbol": symbol, "rows": [], "index_info": None}


@router.post("/sync")
def market_indices_sync(request: Request, market: Market = "hk"):
    from app.services.heavy_job_limiter import shared_heavy_job_limiter

    with shared_heavy_job_limiter.slot("exclusive"):
        rows = index_sync_market.sync_market_indices(market, request.app.state.repo.store.data_dir)
    return {"ok": True, "rows": rows, "market": market}
