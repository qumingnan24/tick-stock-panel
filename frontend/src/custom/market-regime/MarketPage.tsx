import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { QK } from '@/lib/queryKeys'
import { useMarket } from '@/lib/market'
import { useTheme } from '@/lib/theme'
import { PageHeader } from '@/components/PageHeader'
import { HistoryChart } from './HistoryChart'

export function MarketRegimePage() {
  const { market, label } = useMarket()
  const [days, setDays] = useState(250)
  const theme = useTheme()
  const client = useQueryClient()
  const history = useQuery({
    queryKey: [...QK.regimeHistory({ limit: days }), market],
    queryFn: () => api.regimeHistory(undefined, undefined, days, market),
  })
  const states = useQuery({
    queryKey: [...QK.regimeStates(days), market],
    queryFn: () => api.regimeStates(days, market),
  })
  const recompute = useMutation({
    mutationFn: () => api.regimeRecompute(undefined, undefined, market),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ['regime-history'] })
      client.invalidateQueries({ queryKey: ['regime-states'] })
    },
  })
  const rows = history.data?.rows ?? []
  const latest = rows[rows.length - 1]
  return (
    <div className="h-full overflow-auto">
      <PageHeader title={`${label} · 市场环境`} subtitle="赚钱 · 动量 · 抗跌 · 趋势"
        right={<button type="button" disabled={recompute.isPending} onClick={() => recompute.mutate()} className="rounded-btn bg-accent/15 px-3 py-1.5 text-xs text-accent">{recompute.isPending ? '重算中…' : '重算'}</button>} />
      <div className="space-y-4 p-4">
        <select value={days} aria-label="历史范围" onChange={event => setDays(Number(event.target.value))} className="rounded-btn border border-border bg-surface px-3 py-1 text-xs">
          <option value={250}>最近250交易日</option><option value={500}>最近500交易日</option><option value={1000}>最近1000交易日</option>
        </select>
        {(history.isError || recompute.isError) && <p role="alert" className="text-sm text-danger">市场环境加载或重算失败，请检查数据源。</p>}
        {history.isLoading ? <p className="text-sm text-muted">正在加载…</p> : !rows.length ? <p className="text-sm text-muted">暂无市场环境记录，请先同步当前市场，再点击重算。</p> : (
          <>
            <div className="rounded-card border border-border bg-surface p-4">
              <p className="text-sm">{latest.date} · 综合分 {latest.score}</p>
              <p className="mt-2 text-xs text-muted">新高 {latest.limit_up} · 新低 {latest.limit_down} · MA20上方 {latest.above_ma20_pct.toFixed(1)}%</p>
            </div>
            <HistoryChart rows={rows} mode="overview" theme={theme} visible market={market} />
            <div className="flex flex-wrap gap-3 text-xs text-muted">{states.data?.distribution.map(item => <span key={item.state}>{item.label} {item.count}天 ({item.pct}%)</span>)}</div>
          </>
        )}
      </div>
    </div>
  )
}
