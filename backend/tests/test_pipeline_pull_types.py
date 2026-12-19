"""盘后管道「A股 / ETF / 指数」拉取开关回归测试。

覆盖 issue #216: `get_pipeline_pull_a_share()` 硬编码 True 且 A股键不在
`set_pipeline_pull_types()` 白名单内, 导致取消勾选 A 股完全不生效。

纯逻辑, 不触网, 不依赖真实数据源。
"""
from __future__ import annotations

import pytest

from app.services import preferences


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    path = tmp_path / "preferences.json"
    monkeypatch.setattr(preferences, "_path", lambda: path)
    preferences._invalidate_cache()
    yield path
    preferences._invalidate_cache()


def test_a_share_defaults_to_true_when_unset():
    """未设置时三个开关的默认值: A股/指数 默认开, ETF 默认关。"""
    assert preferences.get_pipeline_pull_a_share() is True
    assert preferences.get_pipeline_pull_index() is True
    assert preferences.get_pipeline_pull_etf() is False


def test_a_share_toggle_off_is_honored():
    """写入 False 后 getter 必须返回 False(修复前硬编码 True)。"""
    preferences.save({"pipeline_pull_a_share": False})
    assert preferences.get_pipeline_pull_a_share() is False


def test_set_pipeline_pull_types_persists_a_share():
    """setter 必须接受并落盘 A 股开关(修复前白名单遗漏该键, 被静默丢弃)。"""
    result = preferences.set_pipeline_pull_types({"pipeline_pull_a_share": False})
    assert result["pipeline_pull_a_share"] is False
    # 落盘后重新读取仍为 False
    preferences._invalidate_cache()
    assert preferences.get_pipeline_pull_a_share() is False
    assert preferences.get_pipeline_pull_types()["pipeline_pull_a_share"] is False


def test_set_pipeline_pull_types_independent_switches():
    """三个开关互相独立: 关 A 股不影响 ETF / 指数。"""
    result = preferences.set_pipeline_pull_types(
        {
            "pipeline_pull_a_share": False,
            "pipeline_pull_etf": True,
            "pipeline_pull_index": False,
        }
    )
    assert result == {
        "pipeline_pull_a_share": False,
        "pipeline_pull_etf": True,
        "pipeline_pull_index": False,
    }


def test_foreign_scope_api_is_market_specific_and_rejects_unsupported_scopes(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.api import settings as settings_api
    from app.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    app = FastAPI()
    app.include_router(settings_api.router)
    app.dependency_overrides[settings_api.require_management] = lambda: None
    client = TestClient(app)
    endpoint = "/api/settings/preferences/market-pipeline-pull-types"
    domestic = preferences.set_pipeline_pull_types({"pipeline_pull_etf": True, "pipeline_pull_index": False})
    default = {"stock": True, "index": False}
    assert client.get("/api/settings/preferences").json()["market_pipeline_pull_types"] == {
        "hk": default, "us": default,
    }
    for body in [
        {"market": "cn", **default}, {"market": "us", **default, "etf": True},
        {"market": "us", "stock": False, "index": False},
    ]:
        assert client.put(endpoint, json=body).status_code in (400, 422)
    assert client.put(endpoint, json={"market": "us", "stock": False, "index": True}).status_code == 200
    assert client.put(endpoint, json={"market": "hk", "stock": True, "index": True}).status_code == 200
    preferences._invalidate_cache()
    assert client.get("/api/settings/preferences").json()["market_pipeline_pull_types"] == {
        "us": {"stock": False, "index": True}, "hk": {"stock": True, "index": True},
    }
    assert preferences.get_pipeline_pull_types() == domestic


def test_changing_next_sync_scope_does_not_invalidate_active_provider(tmp_path, monkeypatch):
    from app.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    before = preferences.data_source_stamp()
    preferences.set_market_pipeline_pull_types("hk", stock=False, index=True)
    assert preferences.data_source_stamp() == before
    preferences.save({"market_data_providers": {"us": {"daily_data_provider": "other"}}})
    assert preferences.data_source_stamp() != before
