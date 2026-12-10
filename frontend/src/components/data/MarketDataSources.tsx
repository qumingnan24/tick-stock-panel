import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { QK } from '@/lib/queryKeys'
import { useMarket } from '@/lib/market'
import { useCapabilityMatrix } from '@/lib/useSharedQueries'

export function MarketDataSources() {
  const { market, label } = useMarket()
  const client = useQueryClient()
  const matrix = useCapabilityMatrix(market)
  const update = useMutation({
    mutationFn: (providers: Record<string, string>) => api.updateMarketDataProviders(market, providers),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: QK.capabilityMatrix })
      client.invalidateQueries({ queryKey: QK.quoteStatus })
      client.invalidateQueries({ queryKey: ['watchlist-prepare'] })
    },
  })
  if (market === 'cn') return null
  const tickflowDaily = matrix.data?.capabilities.find(route => route.id === 'daily')?.effective === 'tickflow'
  const routes = (matrix.data?.capabilities ?? []).filter(route => ['daily', 'realtime'].includes(route.id) || (route.id === 'adj_factor' && !tickflowDaily))
  return (
    <section className="rounded-card border border-border bg-surface p-4 mb-4" aria-label={`${label}数据源`}>
      <h2 className="text-sm font-medium">{label}数据源</h2>
      <p className="text-xs text-muted mt-1 mb-3">港美股默认使用 TickFlow 通道。在A股页或设置中配置的 fuyao 等数据源仅作用于A股，不会自动继承到这里，请在本卡片独立选择支持该市场的来源。日线无需 Key；按标的实时需要有效 Key。TickFlow日线无需另外配置除权因子。</p>
      {matrix.isLoading && <p className="text-xs text-muted">加载数据源配置…</p>}
      {(matrix.error || update.error) && <p role="alert" className="text-xs text-danger">{update.error?.message || '数据源配置失败，请稍后重试。'}</p>}
      <div className="flex flex-wrap gap-4">
        {routes.map(route => (
          <label key={route.id} className="text-xs flex flex-col gap-1">
            <span>{route.label}</span>
            <select
              aria-label={`${label}${route.label}数据源`}
              value={route.current}
              disabled={update.isPending}
              onChange={event => route.field && update.mutate({ [route.field]: event.target.value })}
              className="rounded-btn border border-border bg-surface px-2 py-1"
            >
              {!route.candidates.some(candidate => candidate.name === route.current) && <option value={route.current}>{route.current_display}（不可用）</option>}
              {route.candidates.map(candidate => <option key={candidate.name} value={candidate.name}>{candidate.display}</option>)}
            </select>
            {!route.usable && <span className="text-warning">当前来源不支持该市场或能力，请选择可用来源。</span>}
          </label>
        ))}
      </div>
    </section>
  )
}
