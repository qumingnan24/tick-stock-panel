from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import polars as pl
import pytest

from app.services import market_sync, preferences
from app.services.market_overview_builder import build_market_overview_market
from app.services.screener import ScreenerService

DAY = date(2026, 12, 4)
SYMBOLS = ["00700.HK", "09988.HK", "00005.HK", "87001.HK"]


def overview(monkeypatch, rows, market="hk"):
    frame = pl.DataFrame(rows)
    symbols = SYMBOLS if market == "hk" else ["AAPL.US", "MSFT.US", "NVDA.US", "SNDK.US"]
    repo = SimpleNamespace(get_instruments_asset=lambda *args: pl.DataFrame({"symbol": symbols}))
    monkeypatch.setattr(ScreenerService, "latest_date", lambda self: DAY)
    monkeypatch.setattr(ScreenerService, "_load_enriched_for_date", lambda self, day: frame)
    return build_market_overview_market(repo, market)


def sample(symbol, change=.0156, amount=None, turnover=None):
    return {
        "symbol": symbol, "close": 10., "change_pct": change, "amount": amount,
        "turnover_rate": turnover, "vol_ratio_5d": 3.19, "ma5": 9.,
        "ma20": 11., "ma60": 12., "high_60d": 13., "low_60d": 8.,
    }


def test_one_stock_is_explicitly_a_partial_sample_not_market_emotion(monkeypatch):
    result = overview(monkeypatch, [sample("87001.HK")])
    assert result["coverage"]["expected"] == 4
    assert result["coverage"]["covered"] == 1
    assert result["coverage"]["status"] == "partial"
    assert result["breadth"]["total"] == 1
    assert result["emotion"]["score"] is None
    assert result["radar"] == []
    assert result["amount"]["total"] is None
    assert result["amount"]["avg"] is None
    assert result["activity"]["avg_turnover"] is None
    assert result["activity"]["high_turnover"] is None


def test_complete_sample_uses_real_turnover_and_even_median(monkeypatch):
    changes = [-.01, 0., .02, .03]
    result = overview(monkeypatch, [
        sample(symbol, change, amount=0., turnover=5.)
        for symbol, change in zip(SYMBOLS, changes, strict=True)
    ])
    assert result["coverage"]["status"] == "complete"
    assert result["breadth"]["median_pct"] == pytest.approx(.01)
    assert result["amount"]["total"] == 0
    assert result["activity"]["avg_turnover"] == 5
    assert result["emotion"]["score"] is not None
    assert result["emotion"]["scope"] == "market"


def test_missing_prices_are_unknown_not_flat_and_missing_ma_is_not_zero(monkeypatch):
    row = sample("87001.HK", change=None)
    row.update(ma5=None, ma20=None, ma60=None, vol_ratio_5d=None)
    result = overview(monkeypatch, [row])
    assert result["breadth"]["flat"] == 0
    assert result["breadth"]["unknown"] == 1
    assert result["breadth"]["avg_pct"] is None
    assert result["trend"]["above_ma20_pct"] is None
    assert result["activity"]["vol_ratio"] is None
    assert result["activity"]["high_vol_ratio"] is None


def test_partial_amount_coverage_does_not_invent_a_market_total(monkeypatch):
    result = overview(monkeypatch, [
        sample(SYMBOLS[0], amount=100.), sample(SYMBOLS[1], amount=None),
    ])
    assert result["amount"]["total"] is None
    assert result["amount"]["observed_total"] == 100
    assert result["amount"]["available"] == 1


def test_full_market_sync_cannot_publish_a_single_returned_stock(tmp_path, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "tickflow")
    monkeypatch.setattr(market_sync.instrument_sync, "sync_instruments", lambda *args, **kwargs: 4)
    raw = pl.DataFrame({
        "symbol": ["87001.HK"], "date": [DAY], "open": [10.], "high": [11.],
        "low": [9.], "close": [10.], "volume": [100.], "amount": [None],
    })
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    publish = Mock()
    repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path), refresh_cache=Mock(),
        latest_enriched_date_market=lambda market: None,
        get_instruments_asset=lambda *args: pl.DataFrame({"symbol": SYMBOLS}),
        append_daily=Mock(), append_enriched=publish,
    )
    with pytest.raises(RuntimeError, match="1/4"):
        market_sync.run_market_sync("hk", repo, object())
    publish.assert_not_called()


def test_partial_multi_stock_sync_reports_coverage_without_claiming_full_market(tmp_path, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "tickflow")
    monkeypatch.setattr(market_sync.instrument_sync, "sync_instruments", lambda *args, **kwargs: 4)
    raw = pl.DataFrame({
        "symbol": SYMBOLS[:2], "date": [DAY] * 2, "open": [10.] * 2, "high": [11.] * 2,
        "low": [9.] * 2, "close": [10.] * 2, "volume": [100.] * 2, "amount": [1000.] * 2,
    })
    monkeypatch.setattr(market_sync.kline_sync, "iter_daily_frames", lambda *args, **kwargs: iter([raw]))
    monkeypatch.setattr(market_sync, "scan_daily_parquet", lambda *args: raw.lazy())
    monkeypatch.setattr(market_sync, "build_market_enriched", lambda *args: (raw, []))
    monkeypatch.setattr(market_sync, "_select_storage_cols", lambda frame: frame)
    repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path), refresh_cache=Mock(),
        latest_enriched_date_market=lambda market: None,
        get_instruments_asset=lambda *args: pl.DataFrame({"symbol": SYMBOLS}),
        append_daily=Mock(), append_enriched=Mock(),
    )
    progress = Mock()
    sync_indices = Mock()
    monkeypatch.setattr(market_sync.index_sync_market, "sync_market_indices", sync_indices)
    result = market_sync.run_market_sync("hk", repo, object(), on_progress=progress)
    sync_indices.assert_not_called()
    assert "index_daily_rows" not in result
    assert result["received_symbols"] == 2
    assert result["missing_symbols"] == 2
    assert any("2/4" in warning for warning in result["warnings"])
    assert "2/4" in progress.call_args.args[2]
    repo.append_enriched.assert_called_once()


@pytest.mark.parametrize(("market", "symbols"), [
    ("hk", SYMBOLS[:2]), ("us", ["AAPL.US", "MSFT.US"]),
])
def test_partial_usable_market_shows_explicit_sample_radar(monkeypatch, market, symbols):
    result = overview(monkeypatch, [sample(symbol) for symbol in symbols], market)
    assert result["coverage"]["status"] == "partial"
    assert result["emotion"]["score"] is None
    assert result["emotion"]["scope"] == "sample"
    assert result["emotion"]["sample_score"] is not None
    assert result["emotion"]["sample_size"] == 2
    assert result["emotion"]["label"].startswith("样本")
    assert len(result["radar"]) == 4


def test_sample_radar_only_uses_rows_with_all_scoring_inputs(monkeypatch):
    rows = [sample(symbol) for symbol in SYMBOLS]
    rows[2]["vol_ratio_5d"] = None
    rows[3]["high_60d"] = None
    result = overview(monkeypatch, rows)
    assert result["coverage"]["status"] == "complete"
    assert result["emotion"]["scope"] == "sample"
    assert result["emotion"]["score"] is None
    assert result["emotion"]["sample_size"] == 2
    assert result["emotion"]["sample_score"] is not None


def test_missing_radar_inputs_have_a_specific_reason_not_a_coverage_excuse(monkeypatch):
    rows = [sample(symbol) for symbol in SYMBOLS]
    for row in rows:
        row["vol_ratio_5d"] = None
    result = overview(monkeypatch, rows)
    assert result["coverage"]["status"] == "complete"
    assert result["emotion"]["scope"] == "unavailable"
    assert result["emotion"]["sample_score"] is None
    assert "量比" in result["emotion"]["reason"]
    assert result["radar"] == []


def test_real_zero_sample_score_is_not_treated_as_missing(monkeypatch):
    rows = [sample(symbol, change=-.05) for symbol in SYMBOLS[:2]]
    for row in rows:
        row["vol_ratio_5d"] = 0.
    result = overview(monkeypatch, rows)
    assert result["emotion"]["scope"] == "sample"
    assert result["emotion"]["sample_score"] == 0
    assert all(axis["value"] == 0 for axis in result["radar"])
