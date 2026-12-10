from datetime import date
from types import SimpleNamespace
from unittest.mock import Mock

import polars as pl
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.abnormal import router
from app.services.abnormal_moves import build_intraday


def repo_for(frame):
    return SimpleNamespace(
        get_enriched_latest_market=Mock(return_value=(frame, date(2026, 12, 4))),
        get_enriched_latest=Mock(return_value=(pl.DataFrame(), None)),
    )


@pytest.mark.parametrize(("market", "symbol"), [("hk", "87001.HK"), ("us", "FSLR.US")])
def test_foreign_intraday_uses_only_market_daily_and_supported_signals(market, symbol):
    repo = repo_for(pl.DataFrame({
        "symbol": [symbol, "600000.SH"], "name": ["First Solar", "A股"],
        "close": [10., 20.], "change_pct": [.035, .1], "vol_ratio_5d": [3., 4.],
        "turnover_rate": [None, 5.], "consecutive_limit_ups": [3, 4],
        "signal_limit_up": [True, True], "signal_broken_limit_up": [True, True],
        "signal_n_day_high": [True, True], "signal_n_day_low": [False, False],
        "signal_volume_surge": [True, True],
    }))
    result = build_intraday(repo, market=market)
    repo.get_enriched_latest_market.assert_called_once_with(market)
    repo.get_enriched_latest.assert_not_called()
    assert result["market"] == market
    assert result["basis"] == "daily"
    assert result["sample_count"] == 1
    assert result["supported_signals"] == ["new_high", "new_low", "volume_surge"]
    assert result["rows"][0]["symbol"] == symbol
    assert result["rows"][0]["signals"] == ["new_high", "volume_surge"]
    assert result["rows"][0]["turnover_rate"] is None
    assert "consecutive_limit_ups" not in result["rows"][0]
    assert "limit_up" not in result["counts"]


def test_missing_foreign_signal_fields_are_explicit_not_zero_counts():
    repo = repo_for(pl.DataFrame({"symbol": ["AAPL.US"], "close": [10.]}))
    result = build_intraday(repo, market="us")
    assert result["supported_signals"] == []
    assert result["missing_signals"] == ["new_high", "new_low", "volume_surge"]
    assert result["counts"] == {}
    assert result["rows"] == []
    assert result["notice"]


def test_foreign_empty_store_has_no_cn_fallback():
    repo = repo_for(pl.DataFrame())
    repo.get_enriched_latest_market.return_value = (pl.DataFrame(), None)
    result = build_intraday(repo, market="hk")
    assert result["cache_date"] is None
    assert result["rows"] == []
    assert "日K" in result["notice"]
    repo.get_enriched_latest.assert_not_called()


def test_foreign_counts_are_not_truncated_with_rows():
    repo = repo_for(pl.DataFrame({
        "symbol": ["AAPL.US", "MSFT.US"], "change_pct": [.02, -.03],
        "signal_volume_surge": [True, True],
    }))
    result = build_intraday(repo, limit=1, market="us")
    assert result["counts"] == {"volume_surge": 2}
    assert len(result["rows"]) == 1
    assert result["rows"][0]["symbol"] == "MSFT.US"


def test_api_market_routing_and_unsupported_regulatory_deviation():
    repo = repo_for(pl.DataFrame({"symbol": ["AAPL.US"], "signal_n_day_high": [True]}))
    app = FastAPI()
    app.state.repo = repo
    app.include_router(router)
    with TestClient(app) as client:
        assert client.get("/api/abnormal/intraday?market=us").json()["rows"][0]["symbol"] == "AAPL.US"
        repo.get_enriched_latest.reset_mock()
        response = client.get("/api/abnormal/overview?market=us")
        assert response.status_code == 400
        assert "不支持" in response.json()["detail"]
        repo.get_enriched_latest.assert_not_called()
        assert client.get("/api/abnormal/intraday?market=../../").status_code == 422
        assert client.get("/api/abnormal/overview?market=../../").status_code == 422
        assert client.get("/api/abnormal/intraday").json() == {
            "cache_date": None, "counts": {}, "rows": [],
        }


@pytest.mark.parametrize("symbol", ["00700.HK", "AAPL.US"])
def test_regulatory_rule_helpers_and_creation_reject_foreign_symbols(symbol):
    from app.services.abnormal_moves import rule_for
    from app.strategy import monitor_rules

    with pytest.raises(ValueError, match="不支持"):
        rule_for(symbol, "股票")
    rule = monitor_rules.normalize({
        "id": "test_foreign", "name": "监管异动", "type": "abnormal",
        "scope": "symbols", "symbols": [symbol],
    })
    with pytest.raises(ValueError, match="不支持"):
        monitor_rules.validate(rule)
    rule["symbols"] = ["600000.SH"]
    monitor_rules.validate(rule)
