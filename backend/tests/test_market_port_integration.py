from datetime import date
from types import SimpleNamespace

import numpy as np
import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import indices_market, pipeline
from app.enriched_generation import (
    EnrichedGenerationUnavailableError,
    EnrichedPublication,
    get_enriched_generation,
)
from app.repository import DataStore, KlineRepository
from app.services import market_sync, preferences
from app.services.market_overview_builder import build_market_overview_market


def bars(symbol, close):
    return pl.DataFrame({
        "symbol": [symbol, symbol], "date": [date(2026, 11, 2), date(2026, 11, 3)],
        "open": close, "high": [value + 1 for value in close],
        "low": [value - 1 for value in close], "close": close,
        "volume": [1000., 1100.], "amount": [10000., 11000.],
        "raw_close": close, "raw_high": [value + 1 for value in close],
        "raw_low": [value - 1 for value in close],
        "turnover_rate": [None, None],
        "consecutive_limit_ups": [0, 0], "consecutive_limit_downs": [0, 0],
    })


@pytest.fixture
def repo(tmp_path, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    return KlineRepository(DataStore(tmp_path, defer_database=True))


def test_market_reads_isolate_symbols_dates_and_legacy_cn(repo):
    repo.append_enriched(bars("600000.SH", [10., 11.]))
    repo.append_enriched(bars("00700.HK", [20., 24.]), market="hk")
    repo.append_enriched(bars("AAPL.US", [100., 99.]), market="us")
    hk = repo.get_daily_asset("stock", "00700.HK", date(2026, 11, 2), date(2026, 11, 3))
    us = repo.get_daily_batch(["AAPL.US"], date(2026, 11, 2), date(2026, 11, 3))
    assert hk["close"].to_list() == [20., 24.]
    assert us["symbol"].unique().to_list() == ["AAPL.US"]
    assert hk["limit_up_price"].null_count() == 2
    assert repo.latest_enriched_date_market("cn") == date(2026, 11, 3)
    assert repo.get_daily("00700.HK", date(2026, 11, 3), date(2026, 11, 3))["close"].to_list() == [24.]


def test_market_publication_blocks_partial_reads_and_invalidates_cached_results(repo):
    repo.append_enriched(bars("00700.HK", [20., 24.]), market="hk")
    first, _ = repo.get_enriched_latest_market("hk")
    token = get_enriched_generation(repo.store.data_dir, "stock_hk")
    publication = EnrichedPublication(repo.store.data_dir, "stock_hk")
    publication.begin()
    with pytest.raises(EnrichedGenerationUnavailableError):
        repo.get_enriched_latest_market("hk")
    publication.abandon()
    repo.append_enriched(bars("00700.HK", [20., 30.]), market="hk")
    second, _ = repo.get_enriched_latest_market("hk")
    assert first["close"].to_list() == [24.]
    assert second["close"].to_list() == [30.]
    assert get_enriched_generation(repo.store.data_dir, "stock_hk") != token


def test_overview_does_not_mix_cn_and_foreign_market(repo):
    repo.append_enriched(bars("00700.HK", [20., 24.]), market="hk")
    repo.append_enriched(bars("AAPL.US", [100., 99.]), market="us")
    hk = build_market_overview_market(repo, "hk")
    us = build_market_overview_market(repo, "us")
    assert hk["breadth"]["up"] == 1
    assert us["breadth"]["down"] == 1
    assert hk["amount"]["total"] == 11000.
    assert hk["top_gainers"][0]["symbol"] == "00700.HK"
    assert hk["market"] == "hk"


def test_sync_preserves_raw_prices_and_stores_adjusted_projection(repo, monkeypatch):
    raw = bars("00700.HK", [20., 24.]).drop("raw_close", "raw_high", "raw_low", "turnover_rate", "consecutive_limit_ups", "consecutive_limit_downs")
    forward = raw.with_columns([pl.col(column) / 2 for column in ("open", "high", "low", "close")])
    monkeypatch.setattr(market_sync.instrument_sync, "sync_instruments", lambda *args, **kwargs: 1)
    monkeypatch.setattr(repo, "get_instruments_asset", lambda *args: pl.DataFrame({"symbol": ["00700.HK"]}))
    monkeypatch.setattr(repo, "refresh_cache", lambda: None)
    monkeypatch.setattr(preferences, "get_daily_data_provider", lambda: "tickflow")
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    from app.data_providers import rate_limits
    from app.data_providers.tickflow_provider import TickFlowProvider

    monkeypatch.setattr(rate_limits, "resolve_limit", lambda *args, **kwargs: SimpleNamespace(batch=100, rpm=60))
    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", lambda *args, **kwargs: forward)
    result = market_sync.run_market_sync("hk", repo, object())
    frame = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_hk" / "date=2026-11-03" / "part.parquet")
    assert result["enriched_rows"] == 2
    assert frame["close"].to_list() == [12.]
    assert frame["raw_close"].to_list() == [24.]
    assert pl.read_parquet(repo.store.data_dir / "kline_daily_hk" / "date=2026-11-03" / "part.parquet")["close"].to_list() == [24.]


def test_empty_forward_projection_does_not_publish_enriched(repo, monkeypatch):
    raw = bars("00700.HK", [20., 24.]).select("symbol", "date", "open", "high", "low", "close", "volume", "amount")
    monkeypatch.setattr(market_sync.instrument_sync, "sync_instruments", lambda *args, **kwargs: 1)
    monkeypatch.setattr(repo, "get_instruments_asset", lambda *args: pl.DataFrame({"symbol": ["00700.HK"]}))
    monkeypatch.setattr(repo, "refresh_cache", lambda: None)
    monkeypatch.setattr(preferences, "get_daily_data_provider", lambda: "tickflow")
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    from app.data_providers import rate_limits
    from app.data_providers.tickflow_provider import TickFlowProvider

    monkeypatch.setattr(rate_limits, "resolve_limit", lambda *args, **kwargs: SimpleNamespace(batch=100, rpm=60))
    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", lambda *args, **kwargs: pl.DataFrame())
    with pytest.raises(RuntimeError, match="前复权日K为空"):
        market_sync.run_market_sync("hk", repo, object())
    assert not list((repo.store.data_dir / "kline_daily_enriched_hk").glob("date=*/*.parquet"))


def test_market_index_api_and_market_status_route_do_not_conflict(repo):
    app = FastAPI()
    app.state.repo = repo
    app.include_router(indices_market.router)
    app.include_router(pipeline.router)
    client = TestClient(app)
    assert client.get("/api/indices/market/list?market=hk").json()["results"][0]["symbol"] == "HSI"
    assert client.get("/api/indices/market/list?market=../../").status_code == 422
    assert client.get("/api/indices/market/daily?market=us&symbol=HSI").status_code == 400
    assert client.get("/api/pipeline/market-status?market=hk").json()["trading_days"] == 0
    endpoints = [route.endpoint.__name__ for route in app.routes if getattr(route, "path", "") == "/api/pipeline/run-market"]
    assert endpoints == ["run_market_now"]


def test_foreign_price_limits_are_missing_in_numpy_and_polars():
    from app.price_limits import numpy_limit_pct_vectors, numpy_limit_price, polars_price_limit_pct

    _, limits = numpy_limit_pct_vectors(["00700.HK", "AAPL.US", "600000.SH"], ["Tencent", "Apple", "浦发银行"])
    prices = numpy_limit_price(np.array([20., 100., 10.]), limits, up=True)
    assert np.isnan(prices[:2]).all()
    assert prices[2] == pytest.approx(11.)
    frame = pl.DataFrame({"symbol": ["00700.HK"], "date": [date(2026, 11, 3)], "st": [False]})
    assert frame.select(polars_price_limit_pct(pl.col("symbol"), pl.col("date"), pl.col("st"))).to_series().null_count() == 1


def test_matrix_backtest_loads_foreign_store_without_cn_locks(repo, monkeypatch):
    from app.backtest.engine import BacktestEngine
    from app.config import settings

    monkeypatch.setattr(settings, "backtest_matrix_disk_cache_enabled", False)
    repo.append_enriched(bars("AAPL.US", [100., 130.]), market="us")
    plan = SimpleNamespace(
        execution_backend="matrix_native",
        base_columns=frozenset({"symbol", "date", "open", "high", "low", "close", "volume", "amount", "raw_close", "raw_high", "raw_low"}),
        instrument_columns=frozenset(), matrix_columns=frozenset(), fundamental_columns=frozenset(),
    )
    engine = BacktestEngine(repo)
    engine.market = "us"
    matrix = engine.load_market_data_matrix_for_backtest(None, date(2026, 11, 2), date(2026, 11, 3), plan)
    assert list(matrix.symbols) == ["AAPL.US"]
    assert matrix.close[:, 0].tolist() == [100., 130.]
    assert not matrix.limit_up_locked.any()
    assert not matrix.limit_down_locked.any()


def test_foreign_turnover_uses_share_capital_and_missing_amount_does_not_mean_zero():
    from app.indicators.pipeline import compute_all
    from app.strategy.engine import StrategyEngine

    frame = bars("00700.HK", [20., 24.]).with_columns(pl.lit(1_000_000.).alias("float_shares"))
    calculated = compute_all(frame, market="hk")
    assert calculated["turnover_rate"].to_list() == [10., 11.]
    missing = pl.DataFrame({"symbol": ["AAPL.US"], "close": [100.], "amount": [None]})
    assert StrategyEngine._apply_basic_filter(missing, {"amount_min": 1000}).height == 1
    zero = missing.with_columns(pl.lit(0.).alias("amount"))
    assert StrategyEngine._apply_basic_filter(zero, {"amount_min": 1000}).is_empty()


def test_market_environment_recompute_uses_projected_fields(repo):
    from app.services.market_regime import load_history, recompute

    repo.append_enriched(bars("00700.HK", [20., 24.]), market="hk")
    result = recompute(repo, "hk")
    assert result.height == 2
    assert load_history(repo.store.data_dir, "hk").height == 2
    assert load_history(repo.store.data_dir, "us").is_empty()
    assert result["market"].unique().to_list() == ["hk"]
