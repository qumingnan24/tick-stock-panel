from __future__ import annotations

from datetime import timedelta

import polars as pl

from app.enriched_generation import EnrichedGenerationUnavailableError
from app.indicators.pipeline import _apply_adj_factor, _select_storage_cols, filter_halt_days
from app.market_time import cn_now
from app.parquet import parquet_glob, scan_daily_parquet
from app.repository import daily_dirname
from app.services import index_sync_market, instrument_sync, kline_sync, preferences


def run_market_sync(market, repo, capset, on_progress=None, count_days=400, *, scope=None):
    emit = on_progress or (lambda *args, **kwargs: None)
    if market not in ("hk", "us"):
        raise ValueError("market 必须为 hk/us")
    if scope is None:
        scope = preferences.get_market_pipeline_pull_types(market)
    if not (scope["stock"] or scope["index"]):
        raise ValueError("请在数据范围中选择股票或指数")

    result = {"market": market, "warnings": []}
    summary = []
    if scope["stock"]:
        result = _sync_market_stocks(market, repo, capset, emit, count_days)
        summary.append(
            f"原价截至 {result['latest_received_date']}，指标发布至 {result['latest_published_date']}，"
            f"覆盖 {result['received_symbols']}/{result['universe']} 只"
        )
    if scope["index"]:
        emit("sync_index", 92 if scope["stock"] else 5, "同步主要指数日K")
        try:
            rows = index_sync_market.sync_market_indices(market, repo.store.data_dir)
            if not rows:
                raise RuntimeError("未取得可写入的指数日K")
        except (OSError, ValueError, RuntimeError, pl.exceptions.PolarsError) as exc:
            if not scope["stock"]:
                raise RuntimeError(f"指数同步失败：{exc}") from exc
            rows = 0
            result["warnings"].append(f"股票日K已发布，指数同步失败：{exc}")
        result["index_daily_rows"] = rows
        summary.append(f"指数日K {rows} 行")
    emit("done", 100, "日K同步完成，" + "，".join(summary))
    return result


def _sync_market_stocks(market, repo, capset, emit, count_days):
    from app.data_providers.capabilities import require_provider_market
    from app.markets import get_market
    from app.services.data_integrity import _invalid_daily_reason, invalid_daily_rows

    market_label = get_market(market).label
    provider_name = preferences.get_market_data_provider("daily", market)
    require_provider_market(provider_name, "daily", market)
    source_stamp = preferences.data_source_stamp()
    try:
        previous_date = repo.latest_enriched_date_market(market)
    except EnrichedGenerationUnavailableError:
        previous_date = None
    emit("instruments", 5, "同步市场标的维表")
    instrument_sync.sync_instruments(repo.store.data_dir, markets=[market], provider_name=provider_name)
    repo.refresh_cache()
    instruments = repo.get_instruments_asset("stock", market)
    if instruments.is_empty():
        raise RuntimeError("当前数据源未提供所选市场的股票列表")
    symbols = sorted(set(instruments["symbol"].drop_nulls().to_list()))
    end = cn_now()
    start = end - timedelta(days=count_days)
    daily_root = repo.store.data_dir / daily_dirname("stock", market)
    prior_dates = [partition.name[5:] for partition in daily_root.glob("date=*") if any(partition.glob("*.parquet"))]
    if prior_dates:
        from datetime import datetime

        start = min(start, datetime.fromisoformat(min(prior_dates)).replace(tzinfo=end.tzinfo))
    daily_rows = 0
    latest_received_date = None
    received_symbols = set()
    rejected_symbols = set()
    rejected_rows = 0
    validation_issues = []

    def progress(current, total):
        emit("sync_daily", 10 + int(45 * current / max(total, 1)), f"日K批次 {current}/{total}")

    for frame in kline_sync.iter_daily_frames(
        symbols, capset, start_time=start, end_time=end, on_chunk_done=progress, market=market,
        provider_name=provider_name,
    ):
        if preferences.data_source_stamp() != source_stamp:
            raise RuntimeError("数据源配置已变化，请重新同步")
        frame = kline_sync._normalize_daily(frame)
        frame = frame.filter(pl.col("symbol").is_in(symbols))
        if frame.is_empty():
            continue
        try:
            invalid = invalid_daily_rows(frame)
        except ValueError as exc:
            raise RuntimeError(f"{market_label}原价日K字段不完整，未发布本批数据") from exc
        if not invalid.is_empty():
            rejected_symbols.update(invalid["symbol"].to_list())
            rejected_rows += invalid.height
            for index in range(min(invalid.height, 10 - len(validation_issues))):
                sample = invalid.slice(index, 1)
                row = sample.row(0, named=True)
                validation_issues.append({
                    "symbol": row["symbol"], "date": str(row["date"]),
                    "reason": _invalid_daily_reason(sample, row["date"]),
                })
            frame = frame.filter(~pl.col("symbol").is_in(rejected_symbols))
        if frame.is_empty():
            continue
        if "amount" not in frame.columns:
            frame = frame.with_columns(pl.lit(None, dtype=pl.Float64).alias("amount"))
        if {"amount", "volume"}.issubset(frame.columns):
            frame = frame.with_columns(
                pl.when((pl.col("amount") == 0) & (pl.col("volume") > 0))
                .then(None).otherwise(pl.col("amount")).alias("amount"),
            )
        repo.append_daily(frame, market=market)
        frame_date = frame["date"].max()
        latest_received_date = max(frame_date, latest_received_date or frame_date)
        daily_rows += frame.height
        received_symbols.update(frame["symbol"].to_list())
    received_symbols -= rejected_symbols
    issue_details = "；".join(
        f"{issue['symbol']} {issue['date']}: {issue['reason']}" for issue in validation_issues
    )
    if rejected_symbols:
        emit("validate_daily", 55, f"隔离{len(rejected_symbols)}只异常标的、{rejected_rows}行异常日K：{issue_details}")
    if not daily_rows:
        if rejected_symbols:
            raise RuntimeError(f"{market_label}原价日K校验失败，没有可发布的有效标的：{issue_details}")
        raise RuntimeError(f"日K数据源 {provider_name} 未返回{market}市场数据，请核对数据源覆盖、权限与代码格式")
    if len(symbols) > 1 and len(received_symbols) < 2:
        raise RuntimeError(
            f"日K数据源 {provider_name} 仅返回 {len(received_symbols)}/{len(symbols)} 只标的，"
            "不能作为全市场同步发布；已取得原价保留，指标未发布，请检查数据源覆盖"
            + (f"；异常校验：{issue_details}" if rejected_symbols else ""),
        )
    if not received_symbols:
        raise RuntimeError(f"{market_label}原价日K校验失败，没有可发布的有效标的：{issue_details}")
    accepted_symbols = sorted(received_symbols)
    emit("compute_enriched", 60, "计算港美股日K指标")
    root = repo.store.data_dir / daily_dirname("stock", market)
    raw = filter_halt_days(
        scan_daily_parquet(parquet_glob(root)).filter(pl.col("symbol").is_in(accepted_symbols))
        .sort(["symbol", "date"]).collect(),
    )

    def forward_progress(current, total):
        emit("sync_forward", 60 + int(30 * current / max(total, 1)), f"前复权批次 {current}/{total}")

    enriched, forward_issues = build_market_enriched(
        raw, accepted_symbols, start, end, capset, market, provider_name, forward_progress,
    )
    if preferences.data_source_stamp() != source_stamp:
        raise RuntimeError("数据源配置已变化，指标数据未发布，请重新同步")
    repo.append_enriched(_select_storage_cols(enriched), market=market)
    repo.refresh_cache()
    from app.api.overview import invalidate_overview_cache
    from app.services.screener import ScreenerService
    from app.services.strategy_cache import clear_cache

    ScreenerService.clear_history_cache()
    clear_cache(repo.store.data_dir, market)
    invalidate_overview_cache()
    missing_symbols = set(symbols) - received_symbols
    warnings = ["来源未提供成交额，成交额过滤不参与计算"] if enriched["amount"].null_count() == enriched.height else []
    latest_published_date = enriched["date"].max()
    if latest_published_date < latest_received_date:
        warnings.append(
            f"本次原价日K截至 {latest_received_date}，指标日K仅发布至 {latest_published_date}，"
            "自选和持仓仍使用已发布的日K或可用的行情快照"
        )
    elif previous_date and latest_received_date <= previous_date and latest_published_date <= previous_date:
        warnings.append(
            f"{provider_name} 本次未返回更新的交易日（日K截至 {latest_received_date}）。"
            "任务完成不代表行情日期已更新，请核对数据源的历史日K更新时效。"
        )
    if rejected_symbols:
        warnings.append(
            f"已隔离{len(rejected_symbols)}只异常标的，不参与本次指标发布；"
            f"{rejected_rows}行异常日K未写入：{issue_details}",
        )
    if missing_symbols:
        warnings.append(f"本次仅覆盖 {len(received_symbols)}/{len(symbols)} 只标的，不能代表完整市场")
    if forward_issues:
        gap_symbols = sorted({issue["symbol"] for issue in forward_issues})
        warnings.append(
            f"前复权投影覆盖不足，已隔离 {len(gap_symbols)} 只标的，不参与本次指标发布："
            + "；".join(f"{issue['symbol']}: {issue['reason']}" for issue in forward_issues[:10])
            + (" 等" if len(gap_symbols) > 10 else ""),
        )
    return {
        "market": market, "universe": len(symbols), "daily_rows": daily_rows,
        "enriched_rows": enriched.height,
        "latest_received_date": str(latest_received_date), "latest_published_date": str(latest_published_date),
        "received_symbols": len(received_symbols), "missing_symbols": len(missing_symbols),
        "rejected_symbols": len(rejected_symbols), "rejected_rows": rejected_rows,
        "validation_issues": validation_issues,
        "forward_gap_symbols": len({issue["symbol"] for issue in forward_issues}),
        "forward_issues": forward_issues,
        "warnings": warnings,
    }


def build_market_enriched(raw, symbols, start, end, capset, market, provider_name, progress=None):
    from app.data_providers.capabilities import require_provider_market
    from app.services.data_integrity import _invalid_daily_reason, invalid_daily_rows

    if "amount" not in raw.columns:
        raw = raw.with_columns(pl.lit(None, dtype=pl.Float64).alias("amount"))
    if provider_name == "tickflow":
        from app.data_providers.capability_set import Cap
        from app.data_providers.rate_limits import resolve_limit
        from app.data_providers.tickflow_provider import TickFlowProvider

        provider = TickFlowProvider()
        limit = resolve_limit(capset, Cap.KLINE_DAILY_BATCH, default_batch=100)
        forward = provider.get_forward_daily(
            symbols, start, end, batch_size=limit.batch, rpm=limit.rpm, on_chunk_done=progress,
        )
        if forward.is_empty():
            raise RuntimeError("港美股前复权日K为空，已保存原价，暂不发布指标数据")
        forward = forward.select("symbol", "date", "open", "high", "low", "close").unique(
            subset=["symbol", "date"],
        )
        raw = raw.unique(subset=["symbol", "date"])
        joined = raw.join(forward, on=["symbol", "date"], how="inner", suffix="_forward")
        # 前复权投影可能缺行或缺整只标的 (免费源对部分新挂牌/权证类标的无前复权)。
        # 按标的整只隔离并显式告警, 其余标的照常发布; 不把原价冒充前复权数据。
        missing = raw.join(joined.select("symbol", "date"), on=["symbol", "date"], how="anti")
        gap_symbols = sorted(set(missing["symbol"].to_list()))
        forward_issues = []
        if gap_symbols:
            counts = missing.group_by("symbol").len().sort("symbol")
            for index, symbol in enumerate(gap_symbols):
                if index >= 10:
                    break
                forward_issues.append({
                    "symbol": symbol,
                    "reason": f"前复权缺失 {counts.filter(pl.col('symbol') == symbol)['len'][0]} 行日K",
                })
            joined = joined.filter(~pl.col("symbol").is_in(gap_symbols))
        if joined.is_empty():
            raise RuntimeError(
                "港美股原价与前复权日K覆盖不一致，全部标的前复权均缺失，暂不发布指标数据",
            )
        raw_prices = joined.select(
            "symbol", "date", pl.col("close").alias("raw_close"),
            pl.col("high").alias("raw_high"), pl.col("low").alias("raw_low"),
        )
        adjusted = joined.select(
            "symbol", "date", "volume", "amount",
            *[pl.col(f"{column}_forward").alias(column) for column in ("open", "high", "low", "close")],
        )
        enriched = adjusted.join(raw_prices, on=["symbol", "date"], how="left")
    else:
        forward_issues = []
        from app.data_providers import custom

        factor_source = preferences.get_market_data_provider("adj_factor", market)
        try:
            require_provider_market(factor_source, "adj_factor", market)
        except ValueError as exc:
            raise kline_sync.DailySourceUnavailableError(str(exc)) from exc
        if not custom.provider_has_dataset(factor_source, "adj_factor"):
            raise kline_sync.DailySourceUnavailableError("当前港美股日K来源需要配置可用的历史复权因子源；指标数据尚未发布")
        provider = custom.get_provider(factor_source)
        factors = provider.get_adj_factors(symbols, start, end)
        if factors.is_empty():
            raise RuntimeError("港美股复权因子为空，暂不发布指标数据")
        raw = raw.with_columns(
            pl.col("close").alias("raw_close"), pl.col("high").alias("raw_high"), pl.col("low").alias("raw_low"),
        )
        enriched = _apply_adj_factor(raw, factors)
    invalid = invalid_daily_rows(enriched)
    if not invalid.is_empty():
        sample = invalid.head(1)
        raise RuntimeError(
            "港美股前复权日K校验失败，指标未发布："
            + _invalid_daily_reason(sample, sample["date"][0]),
        )
    enriched = enriched.with_columns(
        pl.lit(None, dtype=pl.Float64).alias("turnover_rate"),
        pl.lit(0).cast(pl.UInt32).alias("consecutive_limit_ups"),
        pl.lit(0).cast(pl.UInt32).alias("consecutive_limit_downs"),
    )
    return enriched, forward_issues
