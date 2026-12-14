import { useMarket } from '@/lib/market'
import { useUpdateMarketDataProviders } from '@/lib/useSharedMutations'
import { useCapabilityMatrix } from '@/lib/useSharedQueries'

export function MarketDataSources() {
  const { market, label } = useMarket()
  const matrix = useCapabilityMatrix(market)
  const update = useUpdateMarketDataProviders()
  if (market === 'cn') return null
  const routes = matrix.data?.capabilities ?? []
  return (
    <section className="rounded-card border border-border bg-surface p-4 mb-4" aria-label={`${label}数据源`}>
      <h2 className="text-sm font-medium">{label}数据源</h2>
      <p className="text-xs text-muted mt-1 mb-3">此处与「设置 → 数据源」同步，仅修改{label}。日K与个股实时行情可分别选择，报价时效以供应商返回的时间为准。</p>
      {matrix.isLoading && <p className="text-xs text-muted">加载数据源配置…</p>}
      {(matrix.error || update.error) && <p role="alert" className="text-xs text-danger">{update.error?.message || matrix.error?.message || '数据源配置失败，请稍后重试。'}</p>}
      <div className="flex flex-wrap gap-4">
        {routes.map(route => (
          <label key={route.id} className="text-xs flex min-w-0 max-w-full flex-col gap-1">
            <span>{route.label}</span>
            <select
              aria-label={`${label}${route.label}数据源`}
              value={route.current}
              disabled={update.isPending}
              onChange={event => route.field && update.mutate({ market, providers: { [route.field]: event.target.value } })}
              className="max-w-full truncate rounded-btn border border-border bg-surface px-2 py-1"
            >
              {!route.candidates.some(candidate => candidate.name === route.current) && <option value={route.current}>{route.current_display}（不可用）</option>}
              {route.candidates.map(candidate => <option key={candidate.name} value={candidate.name}>{candidate.display}</option>)}
              {route.pending.filter(candidate => candidate.name !== route.current).map(candidate => (
                <option disabled key={candidate.name} value={candidate.name}>{candidate.display}（{candidate.note || candidate.status}）</option>
              ))}
            </select>
            {!route.usable && <span className="text-warning">{route.pending.find(candidate => candidate.name === route.current)?.note || '当前来源不可用，请在设置中检查数据源或切换来源。'}</span>}
          </label>
        ))}
      </div>
    </section>
  )
}
