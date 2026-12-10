from datetime import UTC, datetime

import pytest

from app.services import preferences
from app.services.quote_demand import QuoteDemand


def test_foreign_detail_subscription_is_valid():
    demand = QuoteDemand()
    demand.subscribe("foreign", ["SNDK.US", "00700.HK"])
    with pytest.raises(ValueError):
        demand.subscribe("bad", ["../../secrets.US"])


def test_market_routes_do_not_change_cn_preferences(monkeypatch):
    monkeypatch.setattr(preferences, "_allowed_data_providers", lambda: {"fuyao", "tickflow"})
    monkeypatch.setattr(preferences, "load", lambda: {
        "daily_data_provider": "fuyao",
        "market_data_providers": {"us": {"daily_data_provider": "tickflow"}},
    })
    assert preferences.get_market_data_provider("daily", "us") == "tickflow"
    assert preferences.get_market_data_provider("daily", "hk") == "tickflow"
    assert preferences.get_daily_data_provider() == "fuyao"


@pytest.mark.parametrize("stamp,trading", [
    ("2026-07-06T13:30:00+00:00", True),
    ("2026-01-05T13:30:00+00:00", False),
    ("2026-01-05T14:30:00+00:00", True),
    ("2026-01-09T20:00:00+00:00", True),
    ("2026-01-10T15:00:00+00:00", False),
])
def test_us_session_uses_new_york_dst_and_trading_date(stamp, trading):
    from app.markets import is_realtime_session

    assert is_realtime_session("us", datetime.fromisoformat(stamp).astimezone(UTC)) is trading


def test_cn_only_provider_fails_before_fetch():
    from app.data_providers.capabilities import require_provider_market

    with pytest.raises(ValueError, match=r"fuyao.*美股"):
        require_provider_market("fuyao", "daily", "us")


def test_market_sync_rejects_cn_source_without_fetching_instruments(monkeypatch):
    from unittest.mock import Mock

    from app.services import market_sync

    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "fuyao")
    fetch = Mock()
    monkeypatch.setattr(market_sync.instrument_sync, "sync_instruments", fetch)
    with pytest.raises(ValueError, match="fuyao"):
        market_sync.run_market_sync("us", object(), object())
    fetch.assert_not_called()


def test_foreign_preparation_publishes_only_foreign_raw_and_adjusted(tmp_path, monkeypatch):
    from datetime import date
    from unittest.mock import Mock

    import polars as pl

    from app.config import settings
    from app.repository import DataStore, KlineRepository
    from app.services import daily_bootstrap, kline_sync

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    repo = KlineRepository(DataStore(tmp_path, defer_database=True))
    raw = pl.DataFrame({
        "symbol": ["SNDK.US"], "date": [date(2026, 11, 4)],
        "open": [100.], "high": [102.], "low": [98.], "close": [100.],
        "volume": [1000.], "amount": [100000.],
    })
    fetch = Mock(return_value=iter([raw]))
    monkeypatch.setattr(kline_sync, "iter_daily_frames", fetch)
    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "tickflow")
    monkeypatch.setattr("app.data_providers.rate_limits.resolve_limit", lambda *args, **kwargs: type("Limit", (), {"batch": 100, "rpm": 60})())
    monkeypatch.setattr("app.data_providers.tickflow_provider.TickFlowProvider.get_forward_daily",
                        lambda *args, **kwargs: raw.with_columns([pl.col(column) / 2 for column in ("open", "high", "low", "close")]))
    result = daily_bootstrap.prepare(repo, object(), ["SNDK.US"], date(2026, 11, 4))
    assert result[0]["status"] == "ready"
    assert fetch.call_args.kwargs["market"] == "us"
    assert not list((tmp_path / "kline_daily").rglob("*.parquet"))
    assert not list((tmp_path / "kline_daily_enriched").rglob("*.parquet"))
    assert pl.read_parquet(tmp_path / "kline_daily_us" / "date=2026-11-04" / "part.parquet")["close"][0] == 100
    enriched = pl.read_parquet(tmp_path / "kline_daily_enriched_us" / "date=2026-11-04" / "part.parquet")
    assert enriched["close"][0] == 50
    assert enriched["raw_close"][0] == 100
    assert repo.get_prepared_daily("stock", ["SNDK.US"])["close"][0] == 50
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api import watchlist

    monkeypatch.setattr(watchlist.watchlist, "list_symbols", lambda: [{"symbol": "SNDK.US"}])
    app = FastAPI()
    app.include_router(watchlist.router)
    app.state.repo = repo
    row = TestClient(app).get("/api/watchlist/enriched").json()["rows"][0]
    assert row["symbol"] == "SNDK.US"
    assert row["close"] == 50
    from types import SimpleNamespace

    live = pl.DataFrame({
        "symbol": ["SNDK.US"], "date": [date(2026, 11, 5)], "close": [110.],
        "prev_close": [100.], "change_pct": [.1], "quote_ts": [1793889000000],
        "turnover_rate": [.05],
    })
    app.state.quote_service = SimpleNamespace(get_market_stock_quotes=lambda *args: live)
    realtime = TestClient(app).get("/api/watchlist/enriched").json()["rows"][0]
    assert realtime["close"] == 110
    assert realtime["date"] == "2026-11-05"
    assert realtime["turnover_rate"] == 5
    assert realtime["open"] is None
    assert realtime["volume"] is None
    repo._bump_matrix_data_generation("stock_us")
    assert repo.get_prepared_daily("stock", ["SNDK.US"]).is_empty()


def test_foreign_quotes_use_market_provider_and_keep_cn_storage_untouched(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from app.config import settings
    from app.services import quote_service, watchlist

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(preferences, "get_market_data_provider", lambda *args: "foreign")
    monkeypatch.setattr("app.data_providers.custom.provider_has_dataset", lambda *args: True)
    now = int(datetime(2026, 11, 4, 15, tzinfo=UTC).timestamp() * 1000)
    fetch = Mock(return_value=[{"symbol": "SNDK.US", "last_price": 110., "prev_close": 100., "timestamp": now}])
    provider = SimpleNamespace(get_realtime_symbols=fetch, supported_markets=["us"])
    monkeypatch.setattr("app.data_providers.custom.get_provider", lambda *args: provider)
    monkeypatch.setattr(watchlist, "list_symbols", lambda: [{"symbol": "SNDK.US"}, {"symbol": "600000.SH"}])
    monkeypatch.setattr("app.services.index_sync_market.fetch_market_index_quotes",
                        lambda *args: [{"symbol": "SPX", "last_price": 6000., "date": datetime(2026, 11, 4).date(), "change_pct": .01}])
    service = quote_service.QuoteService()
    service.set_repo(SimpleNamespace(store=SimpleNamespace(data_dir=tmp_path)))
    service._fetch_foreign_quotes("us")
    fetch.assert_called_once_with(["SNDK.US"], asset_type="stock")
    frame = service.get_market_stock_quotes("us", ["SNDK.US"])
    assert frame["close"][0] == 110
    assert frame["date"][0].isoformat() == "2026-11-04"
    assert frame["change_pct"][0] == pytest.approx(.1)
    assert service.get_market_stock_quotes("hk").is_empty()
    assert service.get_market_index_quotes("us")["symbol"].to_list() == ["SPX"]
    assert not list(tmp_path.rglob("*.parquet"))
    service._market_quote_completed.clear()
    fetch.side_effect = RuntimeError("upstream unavailable")
    service._fetch_foreign_quotes("us")
    assert service.get_market_stock_quotes("us")["close"][0] == 110


def test_market_lease_changes_independently_of_detail_demand():
    demand = QuoteDemand()
    demand.subscribe("sidebar", [], "us")
    assert demand.markets() == {"us"}
    demand.subscribe("sidebar", [], "hk")
    assert demand.markets() == {"hk"}
    demand.unsubscribe("sidebar")
    assert demand.markets() == set()


def test_foreign_tickflow_free_key_keeps_original_watchlist_capability(monkeypatch):
    from app.data_providers.capabilities import build_capability_matrix

    monkeypatch.setattr("app.data_providers.capabilities._declared_sources", lambda: [])
    current = {"realtime_data_provider": "tickflow"}
    foreign = build_capability_matrix(current, "free", market="us")
    domestic = build_capability_matrix(current, "free")
    unavailable = build_capability_matrix(current, "none", market="us")
    def find(matrix):
        return next(cap for cap in matrix["capabilities"] if cap["id"] == "realtime")
    assert find(foreign)["usable"] is True
    assert find(domestic)["usable"] is False
    assert find(unavailable)["usable"] is False


def test_tickflow_foreign_realtime_uses_key_endpoint_and_symbol_batch_limit(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from app.data_providers.capability_set import Cap, CapabilityLimits, CapabilitySet
    from app.data_providers.tickflow_provider import TickFlowProvider

    capset = CapabilitySet({Cap.QUOTE_BY_SYMBOL: CapabilityLimits(batch=5, rpm=10)})
    get_quotes = Mock(side_effect=lambda *, symbols: [
        {"symbol": symbol, "last_price": 110., "prev_close": 100., "ext": {"change_pct": .1}}
        for symbol in symbols
    ])
    monkeypatch.setattr("app.tickflow.client.get_paid_realtime_client", lambda: SimpleNamespace(quotes=SimpleNamespace(get=get_quotes)))
    monkeypatch.setattr("app.tickflow.policy.detect_capabilities", lambda: capset)
    pace = Mock()
    monkeypatch.setattr("app.data_providers.rate_limits.sleep_between_batches", pace)
    free_client = Mock(side_effect=AssertionError("realtime must not use free-api"))
    monkeypatch.setattr("app.data_providers.tickflow_provider.get_client", free_client)
    symbols = [f"STOCK{index}.US" for index in range(8)]
    rows = TickFlowProvider().get_realtime_symbols(symbols)
    assert [len(call.kwargs["symbols"]) for call in get_quotes.call_args_list] == [5, 3]
    assert [row["symbol"] for row in rows] == symbols
    assert rows[0]["change_pct"] == .1
    assert [call.args[0] for call in pace.call_args_list] == [1, 2]
    free_client.assert_not_called()


def test_default_foreign_realtime_resumes_without_explicit_market_overrides(monkeypatch):
    from unittest.mock import Mock

    from app.services.quote_service import QuoteService

    service = QuoteService()
    monkeypatch.setattr(service, "is_realtime_allowed", lambda: False)
    monkeypatch.setattr(service, "_market_status", lambda market: {"realtime_allowed": market == "us"})
    monkeypatch.setattr(preferences, "get_realtime_quotes_enabled", lambda: True)
    monkeypatch.setattr(preferences, "load", lambda: {})
    start = Mock()
    monkeypatch.setattr(service, "start", start)
    service.boot_check()
    start.assert_called_once()
