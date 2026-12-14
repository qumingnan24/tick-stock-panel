/**
 * 共享 mutation hooks — 消除多页面重复的 useMutation 调用。
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from './api'
import type { Market } from './market'
import { QK } from './queryKeys'

export function useUpdateMarketDataProviders() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async ({ market, providers }: { market: Exclude<Market, 'cn'>; providers: Record<string, string> }) => {
      const matrix = await api.updateMarketDataProviders(market, providers)
      if (matrix.market !== market) throw new Error('未能确认当前市场的数据源配置，请重新加载')
      return matrix
    },
    onSuccess: async (matrix, { market, providers }) => {
      const queryKey = QK.capabilityMatrixMarket(market)
      await client.cancelQueries({ queryKey })
      client.setQueryData(queryKey, matrix)
      client.invalidateQueries({ queryKey: QK.quoteStatusMarket(market) })
      if (providers.realtime_data_provider) client.invalidateQueries({ queryKey: ['watchlist-enriched'] })
      if (providers.daily_data_provider || providers.adj_factor_provider) client.invalidateQueries({ queryKey: ['watchlist-prepare'] })
    },
  })
}

/** 切换实时行情 — Layout / Data 共用 */
export function useToggleRealtimeQuotes(market = 'cn') {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (enabled: boolean) => market === 'cn' ? api.updateRealtimeQuotes(enabled) : api.updateRealtimeQuotes(enabled, market),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.preferences })
      qc.invalidateQueries({ queryKey: QK.quoteStatus })
    },
  })
}

/** 更新行情轮询间隔 — Layout / Data 共用 */
export function useUpdateQuoteInterval() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (v: number) => api.updateQuoteInterval(v),
    onSuccess: (data) => {
      qc.setQueryData(QK.quoteInterval, data)
      qc.invalidateQueries({ queryKey: QK.quoteStatus })
    },
  })
}

interface WatchlistBatchAddInput {
  symbols: string[]
  groupId?: string | null
  groupIds?: string[]
}

/** 批量添加自选 — Screener / 截图导入共用 */
export function useWatchlistBatchAdd() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ symbols, groupId, groupIds }: WatchlistBatchAddInput) =>
      api.watchlistBatchAdd(symbols, '', groupId, groupIds),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.watchlist })
      // 前缀匹配: 实际 key 为 ['watchlist-enriched', extColumnsParam],
      // 不能用 QK.watchlistEnriched()(= undefined) 精确匹配, 否则列表不刷新。
      qc.invalidateQueries({ queryKey: ['watchlist-enriched'] })
    },
  })
}
