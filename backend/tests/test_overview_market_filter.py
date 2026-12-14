from datetime import date
from types import SimpleNamespace

import polars as pl

from app.services.market_overview_builder import build_market_overview, build_market_overview_market
from app.services.screener import ScreenerService

DAY = date(2026, 12, 11)


def row(symbol, change=0.01, amount=100.0, turnover=3.0):
    return {
        "symbol": symbol, "name": symbol, "close": 10.0, "change_pct": change,
        "amount": amount, "turnover_rate": turnover, "volume": 1000.0,
        "vol_ratio_5d": 1.0, "consecutive_limit_ups": 0,
        "signal_limit_up": False, "signal_broken_limit_up": False,
        "signal_limit_down": False, "ma5": 9.0, "ma20": 9.0, "ma60": 9.0,
        "high_60d": 11.0, "low_60d": 8.0,
        "signal_n_day_high": False, "signal_n_day_low": False,
    }


def _cn_overview(monkeypatch, tmp_path, rows):
    repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path),
        execute_all=lambda *args: [],
    )
    monkeypatch.setattr(ScreenerService, "latest_date", lambda self: DAY)
    monkeypatch.setattr(ScreenerService, "_load_enriched_for_date", lambda self, day: pl.DataFrame(rows))
    return build_market_overview(repo, quote_service=None, depth_service=None, as_of=None)


def test_cn_overview_excludes_foreign_symbols_from_stats_and_leaderboards(monkeypatch, tmp_path):
    rows = [
        row("600000.SH", change=0.01, amount=100.0),
        row("000001.SZ", change=-0.01, amount=200.0),
        row("00700.HK", change=0.50, amount=99999.0, turnover=88.0),
        row("AAPL.US", change=-0.30, amount=88888.0, turnover=77.0),
    ]
    result = _cn_overview(monkeypatch, tmp_path, rows)

    assert result["breadth"]["total"] == 2
    assert result["boards"] and all(b["board"] != "其他" for b in result["boards"])
    for key in ("top_gainers", "top_losers", "turnover_leaders", "active_leaders"):
        symbols = [item["symbol"] for item in result[key]]
        assert set(symbols) == {"600000.SH", "000001.SZ"}, key
        assert "00700.HK" not in symbols and "AAPL.US" not in symbols, key


def test_market_overview_keeps_only_its_own_market_rows(monkeypatch, tmp_path):
    rows = [
        row("00700.HK", change=0.02, amount=300.0),
        row("09988.HK", change=-0.02, amount=400.0),
        row("AAPL.US", change=0.90, amount=99999.0, turnover=99.0),
    ]
    repo = SimpleNamespace(
        store=SimpleNamespace(data_dir=tmp_path),
        get_instruments_asset=lambda *args: pl.DataFrame({"symbol": ["00700.HK", "09988.HK"]}),
    )
    monkeypatch.setattr(ScreenerService, "latest_date", lambda self: DAY)
    monkeypatch.setattr(ScreenerService, "_load_enriched_for_date", lambda self, day: pl.DataFrame(rows))

    result = build_market_overview_market(repo, "hk")

    assert result["breadth"]["total"] == 2
    for key in ("top_gainers", "top_losers", "turnover_leaders", "active_leaders"):
        symbols = [item["symbol"] for item in result[key]]
        assert "AAPL.US" not in symbols, key


def test_daily_pipeline_universe_is_cn_only(monkeypatch, tmp_path):
    from app.config import settings
    from app.jobs import daily_pipeline

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    (tmp_path / "instruments").mkdir()
    pl.DataFrame({
        "symbol": ["600000.SH", "000001.SZ", "00700.HK", "AAPL.US"],
    }).write_parquet(tmp_path / "instruments" / "instruments.parquet")
    monkeypatch.setattr(daily_pipeline, "get_pool", lambda name: ["600000.SH", "00700.HK", "AAPL.US"])

    universe = daily_pipeline._resolve_universe(None)

    assert universe == ["000001.SZ", "600000.SH"]


def test_extend_history_universe_is_cn_only(monkeypatch, tmp_path):
    from app.config import settings
    from app.services import extend_history
    from app.tickflow import pools

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    (tmp_path / "instruments").mkdir()
    pl.DataFrame({
        "symbol": ["600000.SH", "09988.HK", "MSFT.US"],
    }).write_parquet(tmp_path / "instruments" / "instruments.parquet")
    monkeypatch.setattr(pools, "get_pool", lambda name: ["000001.SZ", "09988.HK"])

    universe = extend_history._resolve_universe(None)

    assert universe == ["000001.SZ", "600000.SH"]
