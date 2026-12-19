from datetime import date
from types import SimpleNamespace

import polars as pl
import pytest

from app.repository import DataStore, KlineRepository
from app.services import market_sync, preferences

DAY = date(2026, 12, 4)
SYMBOLS = ["AAPL.US", "MSFT.US", "BROKEN.US"]


def bars(symbols, day=DAY):
    return pl.DataFrame({
        "symbol": symbols, "date": [day] * len(symbols), "open": [10.] * len(symbols),
        "high": [11.] * len(symbols), "low": [9.] * len(symbols),
        "close": [10.] * len(symbols), "volume": [100.] * len(symbols),
        "amount": [1000.] * len(symbols),
    })


@pytest.fixture
def sync_setup(tmp_path, monkeypatch):
    from app.config import settings
    from app.data_providers import rate_limits
    from app.data_providers.tickflow_provider import TickFlowProvider

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "tickflow")
    repo = KlineRepository(DataStore(tmp_path, defer_database=True))
    monkeypatch.setattr(market_sync.instrument_sync, "sync_instruments", lambda *args, **kwargs: 3)
    monkeypatch.setattr(repo, "get_instruments_asset", lambda *args: pl.DataFrame({"symbol": SYMBOLS}))
    monkeypatch.setattr(repo, "refresh_cache", lambda: None)
    monkeypatch.setattr(rate_limits, "resolve_limit", lambda *args, **kwargs: SimpleNamespace(batch=100, rpm=60))
    calls = []

    def forward(self, symbols, start, end, **kwargs):
        calls.append(symbols)
        return bars(symbols).with_columns(
            *[pl.col(column) / 2 for column in ("open", "high", "low", "close")],
        )

    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", forward)
    return repo, calls


@pytest.mark.parametrize("rows", [0, 25])
def test_stock_and_index_scope_preserves_stock_publication_and_reports_index_result(sync_setup, monkeypatch, rows):
    from app.services import index_sync_market

    repo, _ = sync_setup
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([bars(SYMBOLS)]))
    monkeypatch.setattr(index_sync_market, "sync_market_indices", lambda *args, **kwargs: rows)
    result = market_sync.run_market_sync("us", repo, object(), scope={"stock": True, "index": True})
    assert result["enriched_rows"] == len(SYMBOLS)
    assert result["index_daily_rows"] == rows
    assert any("指数" in message for message in result["warnings"]) == (rows == 0)


def test_index_only_with_no_data_fails_instead_of_reporting_success(sync_setup, monkeypatch):
    from app.services import index_sync_market

    repo, _ = sync_setup
    monkeypatch.setattr(index_sync_market, "sync_market_indices", lambda *args, **kwargs: 0)
    with pytest.raises(RuntimeError, match="指数"):
        market_sync.run_market_sync("us", repo, object(), scope={"stock": False, "index": True})


def test_bad_us_security_does_not_block_other_valid_securities(sync_setup, monkeypatch):
    repo, forward_calls = sync_setup
    raw = bars(SYMBOLS).with_columns(
        pl.when(pl.col("symbol") == "BROKEN.US").then(8.).otherwise(pl.col("high")).alias("high"),
    )
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    result = market_sync.run_market_sync("us", repo, object())
    assert result["received_symbols"] == 2
    assert result["missing_symbols"] == 1
    assert result["rejected_symbols"] == 1
    assert result["rejected_rows"] == 1
    assert any("BROKEN.US" in warning for warning in result["warnings"])
    assert result["validation_issues"][0]["date"] == str(DAY)
    assert "最高价" in result["validation_issues"][0]["reason"]
    assert forward_calls == [["AAPL.US", "MSFT.US"]]
    stored = pl.read_parquet(repo.store.data_dir / "kline_daily_us" / f"date={DAY}" / "part.parquet")
    published = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_us" / f"date={DAY}" / "part.parquet")
    assert set(stored["symbol"]) == {"AAPL.US", "MSFT.US"}
    assert published["raw_close"].to_list() == [10., 10.]
    assert published["close"].to_list() == [5., 5.]


def test_all_invalid_us_bars_fail_with_symbol_and_reason_without_writing(sync_setup, monkeypatch):
    repo, forward_calls = sync_setup
    raw = bars(SYMBOLS).with_columns(pl.lit(-1.).alias("volume"))
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    with pytest.raises(RuntimeError, match="成交量"):
        market_sync.run_market_sync("us", repo, object())
    assert forward_calls == []
    assert not list((repo.store.data_dir / "kline_daily_us").glob("date=*/*.parquet"))
    assert not list((repo.store.data_dir / "kline_daily_enriched_us").glob("date=*/*.parquet"))


def test_unreturned_and_retired_local_symbols_do_not_break_current_forward_join(sync_setup, monkeypatch):
    repo, forward_calls = sync_setup
    old = bars(["RETIRED.US", "BROKEN.US"])
    repo.append_daily(old, market="us")
    old_enriched = old.with_columns(
        pl.col("close").alias("raw_close"), pl.col("high").alias("raw_high"), pl.col("low").alias("raw_low"),
    )
    repo.append_enriched(old_enriched, market="us")
    raw = bars(SYMBOLS[:2])
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    result = market_sync.run_market_sync("us", repo, object())
    assert result["received_symbols"] == 2
    assert forward_calls == [["AAPL.US", "MSFT.US"]]
    published = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_us" / f"date={DAY}" / "part.parquet")
    assert set(published["symbol"]) == {"AAPL.US", "MSFT.US", "RETIRED.US", "BROKEN.US"}
    assert published.filter(pl.col("symbol") == "RETIRED.US")["close"].to_list() == [10.]


def test_security_rejected_in_later_chunk_is_not_published(sync_setup, monkeypatch):
    repo, forward_calls = sync_setup
    good = bars(SYMBOLS)
    bad = bars(["BROKEN.US"], date(2026, 12, 3)).with_columns(pl.lit(-1.).alias("volume"))
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([good, bad]))
    result = market_sync.run_market_sync("us", repo, object())
    assert result["received_symbols"] == 2
    assert forward_calls == [["AAPL.US", "MSFT.US"]]
    published = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_us" / f"date={DAY}" / "part.parquet")
    assert "BROKEN.US" not in published["symbol"].to_list()


def test_invalid_forward_prices_remain_fail_closed(sync_setup, monkeypatch):
    from app.data_providers.tickflow_provider import TickFlowProvider

    repo, _ = sync_setup
    raw = bars(SYMBOLS[:2])
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", lambda *args, **kwargs: raw.with_columns(pl.lit(0.).alias("close")))
    with pytest.raises(RuntimeError, match=r"前复权.*校验"):
        market_sync.run_market_sync("us", repo, object())
    assert list((repo.store.data_dir / "kline_daily_us").glob("date=*/*.parquet"))
    assert not list((repo.store.data_dir / "kline_daily_enriched_us").glob("date=*/*.parquet"))


def test_optional_missing_amount_is_stored_as_unknown_not_a_sync_failure(sync_setup, monkeypatch):
    repo, _ = sync_setup
    raw = bars(SYMBOLS[:2]).drop("amount")
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    result = market_sync.run_market_sync("us", repo, object())
    assert result["received_symbols"] == 2
    assert any("成交额" in warning for warning in result["warnings"])
    stored = pl.read_parquet(repo.store.data_dir / "kline_daily_us" / f"date={DAY}" / "part.parquet")
    published = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_us" / f"date={DAY}" / "part.parquet")
    assert stored["amount"].null_count() == 2
    assert published["amount"].null_count() == 2


def test_rejected_security_keeps_its_previous_valid_data(sync_setup, monkeypatch):
    repo, _ = sync_setup
    old = bars(["BROKEN.US"]).with_columns(
        *[pl.col(column) * 2 for column in ("open", "high", "low", "close")],
    )
    repo.append_daily(old, market="us")
    repo.append_enriched(old.with_columns(
        pl.col("close").alias("raw_close"), pl.col("high").alias("raw_high"), pl.col("low").alias("raw_low"),
    ), market="us")
    raw = bars(SYMBOLS).with_columns(
        pl.when(pl.col("symbol") == "BROKEN.US").then(8.).otherwise(pl.col("high")).alias("high"),
    )
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    result = market_sync.run_market_sync("us", repo, object())
    assert result["rejected_symbols"] == 1
    for directory in ("kline_daily_us", "kline_daily_enriched_us"):
        stored = pl.read_parquet(repo.store.data_dir / directory / f"date={DAY}" / "part.parquet")
        assert stored.filter(pl.col("symbol") == "BROKEN.US")["close"].to_list() == [20.]


def test_forward_missing_security_is_isolated_and_others_publish(sync_setup, monkeypatch):
    from app.data_providers.tickflow_provider import TickFlowProvider

    repo, _ = sync_setup
    raw = bars(SYMBOLS)
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    forward = bars(SYMBOLS[:2]).with_columns(
        *[pl.col(column) / 2 for column in ("open", "high", "low", "close")],
    )
    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", lambda *args, **kwargs: forward)
    result = market_sync.run_market_sync("us", repo, object())
    assert result["received_symbols"] == 3
    assert result["forward_gap_symbols"] == 1
    assert result["forward_issues"][0]["symbol"] == "BROKEN.US"
    assert any("BROKEN.US" in warning for warning in result["warnings"])
    published = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_us" / f"date={DAY}" / "part.parquet")
    assert set(published["symbol"]) == {"AAPL.US", "MSFT.US"}
    assert published["close"].to_list() == [5., 5.]


def test_forward_partial_rows_isolate_whole_security(sync_setup, monkeypatch):
    from app.data_providers.tickflow_provider import TickFlowProvider

    repo, _ = sync_setup
    raw = pl.concat([bars(SYMBOLS[:2]), bars(["AAPL.US"], date(2026, 12, 3))])
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    forward = bars(SYMBOLS[:2]).with_columns(
        *[pl.col(column) / 2 for column in ("open", "high", "low", "close")],
    )
    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", lambda *args, **kwargs: forward)
    result = market_sync.run_market_sync("us", repo, object())
    assert result["forward_gap_symbols"] == 1
    assert any("AAPL.US" in warning for warning in result["warnings"])
    published = pl.read_parquet(repo.store.data_dir / "kline_daily_enriched_us" / f"date={DAY}" / "part.parquet")
    assert set(published["symbol"]) == {"MSFT.US"}


def test_forward_covering_no_security_still_fails(sync_setup, monkeypatch):
    from app.data_providers.tickflow_provider import TickFlowProvider

    repo, _ = sync_setup
    raw = bars(SYMBOLS[:2])
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    forward = bars(["OTHER.US"]).with_columns(
        *[pl.col(column) / 2 for column in ("open", "high", "low", "close")],
    )
    monkeypatch.setattr(TickFlowProvider, "get_forward_daily", lambda *args, **kwargs: forward)
    with pytest.raises(RuntimeError, match="覆盖不一致"):
        market_sync.run_market_sync("us", repo, object())
    assert list((repo.store.data_dir / "kline_daily_us").glob("date=*/*.parquet"))
    assert not list((repo.store.data_dir / "kline_daily_enriched_us").glob("date=*/*.parquet"))


def test_repeated_us_sync_reports_latest_trading_date_without_claiming_it_advanced(sync_setup, monkeypatch):
    repo, _ = sync_setup
    frame = bars(SYMBOLS)
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([frame]))

    first = market_sync.run_market_sync("us", repo, object())
    second = market_sync.run_market_sync("us", repo, object())

    assert first["latest_published_date"] == "2026-12-04"
    assert first["latest_received_date"] == "2026-12-04"
    assert second["latest_published_date"] == "2026-12-04"
    assert any("未返回更新的交易日" in warning and "2026-12-04" in warning
               for warning in second["warnings"])
