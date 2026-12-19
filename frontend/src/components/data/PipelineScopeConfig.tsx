import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, Loader2 } from 'lucide-react'
import { api, type MarketPipelineScope, type Preferences } from '@/lib/api'
import { useMarket } from '@/lib/market'
import { QK } from '@/lib/queryKeys'
import { usePreferences } from '@/lib/useSharedQueries'

type PullKey = 'pipeline_pull_a_share' | 'pipeline_pull_etf' | 'pipeline_pull_index'

interface ScopeItem {
  key: PullKey
  label: string
  desc: string
  defaultOn: boolean
}

const ITEMS: ScopeItem[] = [
  { key: 'pipeline_pull_a_share', label: 'A股', desc: '沪深京 A 股日K(约 5500 只)', defaultOn: true },
  { key: 'pipeline_pull_index', label: '指数', desc: '主要市场指数(默认全量约 600 只)', defaultOn: true },
  { key: 'pipeline_pull_etf', label: 'ETF', desc: '场内交易基金(约 1500 只,首次较慢)', defaultOn: false },
]

export function PipelineScopeConfig() {
  const qc = useQueryClient()
  const { market, label } = useMarket()
  const prefs = usePreferences()
  const foreign = market !== 'cn'
  const scope = foreign ? prefs.data?.market_pipeline_pull_types?.[market] : undefined

  const updateToggle = useMutation({
    mutationFn: (cfg: Partial<Record<PullKey, boolean>>) => api.updatePipelinePullTypes(cfg),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.preferences })
      qc.invalidateQueries({ queryKey: QK.dataStatus })
    },
  })

  const updateMarket = useMutation({
    mutationKey: QK.marketPipelineScope(market),
    mutationFn: ({ selected, next }: { selected: 'hk' | 'us'; next: MarketPipelineScope }) =>
      api.updateMarketPipelinePullTypes(selected, next),
    onSuccess: async (saved, { selected }) => {
      await qc.cancelQueries({ queryKey: QK.preferences })
      qc.setQueryData<Preferences>(QK.preferences, current => current && ({
        ...current,
        market_pipeline_pull_types: { ...current.market_pipeline_pull_types, [selected]: saved },
      }))
    },
  })

  const saving = updateToggle.isPending || updateMarket.isPending
  const error = updateToggle.error || updateMarket.error
  const changeScope = (key: keyof MarketPipelineScope) => {
    if (foreign && scope) updateMarket.mutate({ selected: market, next: { ...scope, [key]: !scope[key] } })
  }
  const items = foreign ? [
    { key: 'stock', label: '股票', desc: `${label}股票列表、日K、前复权和技术指标`,
      on: scope?.stock ?? true, disabled: !scope || (scope.stock && !scope.index), toggle: () => changeScope('stock') },
    { key: 'index', label: '指数', desc: market === 'hk' ? '恒生指数、恒生科技指数等主要指数日K' : '标普500、纳斯达克、道琼斯等主要指数日K',
      on: scope?.index ?? false, disabled: !scope || (scope.index && !scope.stock), toggle: () => changeScope('index') },
    { key: 'etf', label: 'ETF', desc: `${label}暂不支持独立同步 ETF`, on: false, disabled: true, toggle: undefined },
  ] : ITEMS.map(item => {
    const on = prefs.data?.[item.key] ?? item.defaultOn
    return { ...item, on, disabled: !prefs.data, toggle: () => updateToggle.mutate({ [item.key]: !on }) }
  })

  return (
    <div className="space-y-2.5">
      <p className="text-xs text-secondary leading-relaxed">
        {foreign
          ? `仅影响下次及之后的${label}同步，不会删除已有数据。至少保留一项，切换时请先勾选另一项。`
          : '勾选盘后管道每次自动拉取的数据类型。仅影响后续同步,已存储的历史数据不受影响。'}
      </p>
      <div className="space-y-1.5">
        {items.map((item) => {
          const { on } = item
          return (
            <div key={item.key}>
              <label
                className={`flex items-start gap-2.5 rounded-card border px-3 py-2.5 transition-colors ${
                  item.disabled || saving ? 'cursor-not-allowed' : 'cursor-pointer'
                } ${item.key === 'etf' ? 'opacity-60' : ''} ${
                  on ? 'border-accent/40 bg-accent/[0.05]' : 'border-border bg-base/30 hover:border-border/70'
                }`}
              >
                <button
                  type="button"
                  onClick={item.toggle}
                  disabled={saving || item.disabled}
                  aria-label={item.label}
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
                    on ? 'bg-accent border-accent' : 'bg-base border-border'
                  }`}
                  role="checkbox"
                  aria-checked={on}
                >
                  {on && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
                </button>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{item.label}</span>
                    {item.key === 'etf' && <span className="rounded bg-elevated px-1.5 text-[10px] text-muted">不可用</span>}
                  </div>
                  <div className="text-[10px] text-muted leading-snug mt-0.5">{item.desc}</div>
                </div>
              </label>
            </div>
          )
        })}
      </div>
      {saving && (
        <div className="flex items-center gap-1.5 text-[10px] text-muted">
          <Loader2 className="h-3 w-3 animate-spin" />保存中…
        </div>
      )}
      {error && <p role="alert" className="text-xs text-danger">保存失败：{error.message}</p>}
      {prefs.isError && <p role="alert" className="text-xs text-danger">读取数据范围失败，请刷新后重试。</p>}
      {foreign && prefs.data && !scope && <p role="alert" className="text-xs text-warning">后端未返回市场范围，请更新并重启后端。</p>}
      {!foreign && <div className="text-[10px] text-muted leading-relaxed pt-1">数据通道基于免费接口,所有档位均可拉取。</div>}
    </div>
  )
}
