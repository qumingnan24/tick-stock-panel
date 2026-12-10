import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { api } from '@/lib/api'
import { QK } from '@/lib/queryKeys'
import { useMarket } from '@/lib/market'
import { fmtPct } from '@/lib/format'
import { openStockPreview } from '@/extensions/stockPreview'
import { PageHeader } from '@/components/PageHeader'
import { DatePicker } from '@/components/DatePicker'

export function MarketStrengthPage() {
  const { market, label } = useMarket()
  const [asOf, setAsOf] = useState('')
  const [status, setStatus] = useState('all')
  const query = useQuery({
    queryKey: QK.limitLadderMarket(market, asOf || undefined),
    queryFn: () => api.limitLadder(asOf || undefined, undefined, 'up', market),
    staleTime: 60_000,
  })
  const tiers = query.data?.tiers ?? []
  const navList = useMemo(() => tiers.flatMap(tier => tier.stocks.map(stock => ({ symbol: stock.symbol, name: stock.name }))), [tiers])
  return (
    <div className="flex h-full flex-col overflow-auto">
      <PageHeader title={`${label} · 强度梯队`} subtitle="60日新高 · 20日动量 · 放量"
        right={<button type="button" onClick={() => query.refetch()} aria-label="刷新强度梯队"><RefreshCw className="h-4 w-4" /></button>} />
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <DatePicker value={asOf || query.data?.as_of || ''} onChange={setAsOf} />
          <span className="text-xs text-muted">新高 {query.data?.counts?.up ?? 0} · 新低 {query.data?.counts?.down ?? 0}</span>
          <select aria-label="强度状态" value={status} onChange={event => setStatus(event.target.value)} className="rounded-btn border border-border bg-surface px-2 py-1 text-xs">
            <option value="all">全部状态</option><option value="high">新高突破</option>
            <option value="momentum">强动量</option><option value="volume">放量</option>
          </select>
        </div>
        {query.isLoading && <p className="text-sm text-muted">正在加载…</p>}
        {query.isError && <p role="alert" className="text-sm text-danger">加载失败，请刷新或检查数据源。</p>}
        {!query.isLoading && !query.isError && !tiers.length && <p className="text-sm text-muted">暂无强度梯队，请先在数据页同步当前市场。</p>}
        {tiers.map(tier => {
          const stocks = tier.stocks.filter(stock => status === 'all' || stock.status === status)
          if (!stocks.length) return null
          return (
            <section key={tier.boards} className="rounded-card border border-border bg-surface p-3">
              <h2 className="mb-3 text-sm font-medium">{tier.boards}档 · 动量 ≥{({ 5: 25, 4: 15, 3: 8, 2: 3 } as Record<number, number>)[tier.boards]}% · {stocks.length}只</h2>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {stocks.map(stock => (
                  <button key={stock.symbol} type="button" className="flex items-center justify-between rounded-btn border border-border p-3 text-left hover:bg-hover"
                    onClick={() => openStockPreview({ symbol: stock.symbol, name: stock.name, navList })}>
                    <span><span className="block text-sm">{stock.name || stock.symbol}</span><span className="text-xs text-muted">{stock.symbol} · {stock.status === 'high' ? '新高' : stock.status === 'volume' ? '放量' : '动量'}</span></span>
                    <span className="font-mono text-sm">{fmtPct(stock.change_pct)}</span>
                  </button>
                ))}
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}
