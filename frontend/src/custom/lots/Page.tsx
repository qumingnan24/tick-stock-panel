import { useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { ArrowUpRight, CalendarClock, Columns3, Pencil, Plus, Receipt, Search, Settings2, Trash2 } from 'lucide-react'
import { api, type Lot, type LotFeeRecord } from '@/lib/api'
import { fetchDailyBatchChunked } from '@/lib/klineBatchChunked'
import { QK } from '@/lib/queryKeys'
import { cn } from '@/lib/cn'
import { fmtPct, fmtPrice, priceColorClass } from '@/lib/format'
import {
  lotFeeRecords, lotFees, lotHoldingQty, lotPnlBreakdown,
  lotStopPctFromPrice, lotStopPrice, lotTargetPctFromPrice, lotTargetPrice, validateFeeRecords,
} from '@/lib/lots'
import { PageHeader } from '@/components/PageHeader'
import { Modal } from '@/components/Modal'
import { DatePicker } from '@/components/DatePicker'
import { DateShortcuts } from '@/components/DateShortcuts'
import { StockPreviewDialog } from '@/components/StockPreviewDialog'
import { toNavItems } from '@/lib/listNav'
import { boardTag } from '@/components/stock-table/primitives'

const emptyDraft = (): Lot => ({
  id: '',
  symbol: '',
  qty: 0,
  cost_price: 0,
  buy_date: '',
  target_pct: 0,
  stop_pct: 0,
  target_mode: 'pct',
  stop_mode: 'pct',
  remind_date: '',
  lead_days: 1,
  fee_records: [],
})

/** 止盈/止损输入口径: pct(百分比) / price(价格) */
type LevelMode = 'pct' | 'price'

/** 口径切换: % ↔ 价格, 价格模式下按成本价自动换算盈亏百分比 */
function LevelModeToggle({ mode, onChange, label }: { mode: LevelMode; onChange: (mode: LevelMode) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex rounded border border-border bg-base p-0.5">
      <button
        type="button"
        onClick={() => onChange('pct')}
        title="按盈亏百分比设置"
        className={cn('rounded px-1.5 py-0.5 text-[10px] leading-none transition-colors cursor-pointer', mode === 'pct' ? 'bg-elevated text-foreground' : 'text-muted hover:text-foreground')}
      >
        %
      </button>
      <button
        type="button"
        onClick={() => onChange('price')}
        title="按价格设置, 自动换算盈亏百分比"
        className={cn('rounded px-1.5 py-0.5 text-[10px] leading-none transition-colors cursor-pointer', mode === 'price' ? 'bg-elevated text-foreground' : 'text-muted hover:text-foreground')}
      >
        价格
      </button>
    </div>
  )
}

/** 换算提示: 价格模式显示换算出的盈亏%, 百分比模式显示换算出的触发价 */
function LevelHint({ mode, kind, cost, price, pct }: { mode: LevelMode; kind: 'target' | 'stop'; cost: number; price: number; pct: number }) {
  const isTarget = kind === 'target'
  if (mode === 'price') {
    if (price > 0 && cost > 0) {
      const converted = isTarget ? lotTargetPctFromPrice(cost, price) : lotStopPctFromPrice(cost, price)
      if (converted == null) return <span>按成本价自动换算盈亏百分比</span>
      if (isTarget) {
        if (converted > 0) return <span className="text-secondary">按成本价换算 ≈ {fmtPct(converted / 100)}</span>
        return <span className="text-danger">止盈价必须高于成本价</span>
      }
      if (converted > 0) return <span className="text-secondary">按成本价换算 ≈ {fmtPct(converted / 100)}</span>
      if (converted < 0) return <span className="text-secondary">高于成本价, 锁盈线 ≈ +{fmtPct(Math.abs(converted) / 100)}</span>
      return <span className="text-danger">止跌价等于成本价, 不生成止损监控</span>
    }
    return <span>按成本价自动换算盈亏百分比</span>
  }
  const trigger = (isTarget ? lotTargetPrice : lotStopPrice)(cost, pct)
  if (cost > 0 && pct >= 0 && trigger != null) {
    return <span>≈ {isTarget ? '止盈价' : '止跌价'} <span className="text-secondary">{fmtPrice(trigger)}</span></span>
  }
  return <span>按成本价自动换算触发价</span>
}

/** 剩余天数单元格: 到期日 − 今天, 可为负 = 已超期; 无到期日 → — */
function RemainingDays({ remind }: { remind?: string | null }) {
  if (!remind) return <span className="text-muted/60">—</span>
  const remindMs = new Date(`${remind}T00:00:00`).getTime()
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const n = Math.floor((remindMs - today.getTime()) / 86400000)
  if (n < 0) return <span className="font-mono text-warning">已超期{-n}天</span>
  return <span className="font-mono text-secondary">{n}天</span>
}

/** 成本 vs 现价的盈亏% (纯价格比例, 无数量参与) */
function CostPnL({ close, cost }: { close?: number; cost: number }) {
  if (close == null || !(cost > 0)) return <span className="text-muted/60">—</span>
  const pnl = (close - cost) / cost
  return <span className={cn('font-mono', priceColorClass(pnl))}>{fmtPct(pnl)}</span>
}

/** 实际盈亏金额 = 未实现 + 已实现 − 手续费; 悬停展示拆分明细, 有已实现/手续费时附小字 */
function ActualPnL({ lot, close }: { lot: Lot; close?: number }) {
  const bd = lotPnlBreakdown(lot, close)
  if (bd == null) return <span className="text-muted/60">—</span>
  return (
    <span
      className={cn('inline-flex flex-col items-end font-mono leading-tight', priceColorClass(bd.total))}
      title={`未实现 ${fmtPrice(bd.unrealized)} · 已实现 ${fmtPrice(bd.realized)} · 手续费 -${fmtPrice(bd.fees)} = 实际 ${fmtPrice(bd.total)}`}
    >
      {fmtPrice(bd.total)}
      {bd.realized !== 0 && <span className={cn('text-[9px]', priceColorClass(bd.realized))}>已实现 {bd.realized > 0 ? '+' : ''}{fmtPrice(bd.realized)}</span>}
      {bd.fees > 0 && <span className="text-[9px] text-muted">费 -{fmtPrice(bd.fees)}</span>}
    </span>
  )
}

/** 列定义: 标的/操作为固定列, 其余可在「列管理」中显隐 */
type LotColKey = 'symbol' | 'holding' | 'cost' | 'price' | 'pnl_pct' | 'pnl' | 'fees' | 'target' | 'stop' | 'buy_date' | 'remaining' | 'remind' | 'actions'
const LOT_COLUMNS: { key: LotColKey; label: string; title?: string; fixed?: boolean }[] = [
  { key: 'symbol', label: '标的', fixed: true },
  { key: 'holding', label: '持仓数量', title: '初始数量 + 累计买入 − 累计卖出' },
  { key: 'cost', label: '成本价' },
  { key: 'price', label: '现价' },
  { key: 'pnl_pct', label: '盈亏%' },
  { key: 'pnl', label: '实际盈亏', title: '(现价−成本)×当前持仓 + 已实现 − 手续费' },
  { key: 'fees', label: '手续费', title: '每笔买入/卖出各记一条固定手续费' },
  { key: 'target', label: '止盈%' },
  { key: 'stop', label: '止损%' },
  { key: 'buy_date', label: '买入日期' },
  { key: 'remaining', label: '剩余天数' },
  { key: 'remind', label: '到期提醒' },
  { key: 'actions', label: '', fixed: true },
]
const COLUMNS_STORAGE_KEY = 'lots.columns.hidden'

function loadHiddenColumns(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(COLUMNS_STORAGE_KEY) ?? '[]')
    if (Array.isArray(parsed)) return new Set(parsed.filter(k => typeof k === 'string'))
  } catch { /* 损坏的本地存储按默认全显处理 */ }
  return new Set()
}

export function Lots() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [editing, setEditing] = useState<Lot | null>(null) // null=关闭
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [previewSymbol, setPreviewSymbol] = useState<string | null>(null)
  const [feeLot, setFeeLot] = useState<Lot | null>(null)
  const [showColumns, setShowColumns] = useState(false)
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(loadHiddenColumns)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const toggleColumn = (key: string) => {
    setHiddenCols(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify(Array.from(next)))
      return next
    })
  }
  const resetColumns = () => {
    setHiddenCols(new Set())
    localStorage.removeItem(COLUMNS_STORAGE_KEY)
  }
  const isColumnVisible = (key: LotColKey) => {
    const col = LOT_COLUMNS.find(c => c.key === key)
    return !!col?.fixed || !hiddenCols.has(key)
  }

  const lotsQuery = useQuery({ queryKey: QK.lots, queryFn: api.lotsList })
  const lots = lotsQuery.data?.lots ?? []

  const allSymbols = useMemo(() => Array.from(new Set(lots.map(l => l.symbol))), [lots])
  const namesQuery = useQuery({
    queryKey: QK.instrumentNames(allSymbols),
    queryFn: () => api.instrumentNames(allSymbols),
    enabled: allSymbols.length > 0,
    staleTime: 300000,
  })
  const symbolNames = namesQuery.data?.names ?? {}

  // 9999 哨兵: 未记买入日期的排最后
  const sortedLots = useMemo(() => {
    return [...lots].sort((a, b) => (a.buy_date ?? '9999-12-31').localeCompare(b.buy_date ?? '9999-12-31'))
  }, [lots])
  const lotsNavItems = useMemo(
    () => toNavItems(sortedLots.map(l => ({ symbol: l.symbol, name: symbolNames[l.symbol] }))),
    [sortedLots, symbolNames],
  )

  const dailyQuery = useQuery({
    queryKey: QK.lotsKline(allSymbols.join(',')),
    // 后端单次 symbols 上限 400, 分块拉取合并 (响应形状不变)
    queryFn: () => fetchDailyBatchChunked(allSymbols, 5),
    enabled: allSymbols.length > 0,
    staleTime: 60000,
  })
  const lastPrices = useMemo(() => {
    const m: Record<string, number> = {}
    for (const [sym, rows] of Object.entries(dailyQuery.data?.data ?? {})) {
      const last = rows[rows.length - 1]
      if (last?.close != null) m[sym] = Number(last.close)
    }
    return m
  }, [dailyQuery.data])

  // 汇总统计: 实际盈亏 = 盈利 − 亏损 (各批次实际盈亏按正负分开合计, 现价缺失的批次未计入)
  const pnlStats = useMemo(() => {
    let profit = 0
    let loss = 0
    let counted = 0
    for (const lot of sortedLots) {
      const total = lotPnlBreakdown(lot, lastPrices[lot.symbol])?.total
      if (total == null) continue
      counted += 1
      if (total > 0) profit += total
      else if (total < 0) loss -= total
    }
    return { profit, loss, net: profit - loss, counted }
  }, [sortedLots, lastPrices])

  const del = useMutation({
    mutationFn: api.lotDelete,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.lots })
      qc.invalidateQueries({ queryKey: ['monitor-rules'] })
      setConfirmId(null)
    },
  })

  // 删除: 第一次进确认态, 第二次真删, 3 秒后自动复位 (与监控中心一致)
  const handleClickDelete = (id: string) => {
    if (confirmId === id) {
      if (resetTimer.current) clearTimeout(resetTimer.current)
      setConfirmId(null)
      del.mutate(id)
    } else {
      setConfirmId(id)
      if (resetTimer.current) clearTimeout(resetTimer.current)
      resetTimer.current = setTimeout(() => setConfirmId(null), 3000)
    }
  }

  return (
    <div className="flex flex-col h-full">
      <PageHeader title="持仓提醒" subtitle="记录个股 / ETF 买入批次, 自动生成止盈止损 / 到期监控规则" />
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="px-5 py-3 space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-xs text-secondary">{lots.length} 个批次</div>
            <div className="flex items-center gap-2">
              {pnlStats.counted > 0 && (
                <div
                  className="inline-flex h-9 items-center gap-3 rounded-btn border border-border bg-base px-3"
                  title="各批次实际盈亏 (未实现 + 已实现 − 手续费) 汇总; 现价缺失的批次未计入"
                >
                  <span className="flex flex-col items-end leading-tight">
                    <span className="text-[9px] text-muted">实际盈亏</span>
                    <span className={cn('font-mono text-[11px]', priceColorClass(pnlStats.net))}>{pnlStats.net > 0 ? '+' : ''}{fmtPrice(pnlStats.net)}</span>
                  </span>
                  <span className="h-5 w-px bg-border/60" />
                  <span className="flex flex-col items-end leading-tight">
                    <span className="text-[9px] text-muted">盈利</span>
                    <span className="font-mono text-[11px] text-bull">+{fmtPrice(pnlStats.profit)}</span>
                  </span>
                  <span className="h-5 w-px bg-border/60" />
                  <span className="flex flex-col items-end leading-tight">
                    <span className="text-[9px] text-muted">亏损</span>
                    <span className="font-mono text-[11px] text-bear">-{fmtPrice(pnlStats.loss)}</span>
                  </span>
                </div>
              )}
              <button
                onClick={() => setShowColumns(true)}
                title="管理列显示 / 隐藏"
                className="inline-flex h-9 items-center gap-1.5 rounded-btn border border-border px-3 text-xs text-secondary transition-colors hover:bg-elevated cursor-pointer"
              >
                <Columns3 className="h-3.5 w-3.5" />列管理
              </button>
              <button
                onClick={() => setEditing(emptyDraft())}
                className="inline-flex h-9 items-center gap-1.5 rounded-btn border border-accent/30 bg-accent/10 px-3 text-xs font-medium text-accent transition-colors hover:bg-accent/15 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />新增批次
              </button>
            </div>
          </div>

          {lotsQuery.isLoading ? (
            <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-xs text-muted">加载中…</div>
          ) : lotsQuery.isError ? (
            <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
              <div className="text-xs text-danger">批次加载失败</div>
              <button
                onClick={() => lotsQuery.refetch()}
                className="mt-2 rounded-btn border border-border px-3 py-1 text-[11px] text-secondary hover:bg-elevated cursor-pointer"
              >
                重试
              </button>
            </div>
          ) : lots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-6 py-12 text-center">
              <div className="text-sm text-muted">还没有批次</div>
              <div className="mt-1 text-[11px] text-muted/70">记录一笔买入后, 系统会按成本价 ± 止盈/止损% 生成价格监控; 填了到期日则自动生成到期提醒。这里只用于生成提醒, 不是持仓记账。</div>
            </div>
          ) : (
            <div className="rounded-card border border-border overflow-x-auto">
              <div>
                <table className="w-full min-w-[1080px] text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-surface">
                    <tr className="text-[10px] uppercase tracking-wide text-muted">
                      {LOT_COLUMNS.map(col => isColumnVisible(col.key) && (
                        <th key={col.key} className={cn('px-3 py-2.5 font-medium whitespace-nowrap', !col.fixed && ['holding', 'cost', 'price', 'pnl_pct', 'pnl', 'fees', 'target', 'stop', 'remaining'].includes(col.key) && 'text-right')} title={col.title}>
                          {col.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedLots.map(lot => (
                      <tr key={lot.id} className="border-t border-border transition-colors duration-150 ease-smooth hover:bg-elevated/50">
                        {isColumnVisible('symbol') && (
                          <td className="px-3 py-2.5">
                            <button
                              onClick={() => setPreviewSymbol(lot.symbol)}
                              title={`查看 ${lot.symbol} 日K`}
                              className="inline-flex items-center gap-1.5 min-w-0 hover:bg-elevated/50 rounded px-0.5 py-0.5 transition-colors cursor-pointer"
                            >
                              <span className="font-mono font-medium text-foreground">{lot.symbol}</span>
                              {(() => { const b = boardTag(lot.symbol); return b && <span className={`inline-flex items-center justify-center rounded px-1 text-[9px] font-bold leading-tight border ${b.color}`}>{b.label}</span> })()}
                              {symbolNames[lot.symbol] && <span className="text-secondary truncate max-w-28">{symbolNames[lot.symbol]}</span>}
                            </button>
                          </td>
                        )}
                        {isColumnVisible('holding') && <td className="px-3 py-2.5 text-right"><HoldingQty lot={lot} /></td>}
                        {isColumnVisible('cost') && <td className="px-3 py-2.5 text-right font-mono text-foreground">{lot.cost_price}</td>}
                        {isColumnVisible('price') && <td className="px-3 py-2.5 text-right font-mono text-secondary">{lastPrices[lot.symbol] != null ? fmtPrice(lastPrices[lot.symbol]) : '—'}</td>}
                        {isColumnVisible('pnl_pct') && <td className="px-3 py-2.5 text-right"><CostPnL close={lastPrices[lot.symbol]} cost={lot.cost_price} /></td>}
                        {isColumnVisible('pnl') && <td className="px-3 py-2.5 text-right"><ActualPnL lot={lot} close={lastPrices[lot.symbol]} /></td>}
                        {isColumnVisible('fees') && <td className="px-3 py-2.5 text-right"><FeeSummary lot={lot} onManage={() => setFeeLot(lot)} /></td>}
                        {isColumnVisible('target') && (
                          <td className="px-3 py-2.5 text-right">
                            <span className="inline-flex flex-col items-end font-mono leading-tight text-bull">
                              <span>{lot.target_pct > 0 ? `${lot.target_pct}%` : '—'}</span>
                              {lot.target_pct > 0 && lot.cost_price > 0 && (
                                <span className="text-[9px] text-muted" title="止盈触发价">{fmtPrice(lotTargetPrice(lot.cost_price, lot.target_pct))}</span>
                              )}
                            </span>
                          </td>
                        )}
                        {isColumnVisible('stop') && (
                          <td className="px-3 py-2.5 text-right">
                            <span className={cn('inline-flex flex-col items-end font-mono leading-tight', lot.stop_pct > 0 ? 'text-bear' : 'text-bull')}>
                              <span>{lot.stop_pct > 0 ? `${lot.stop_pct}%` : lot.stop_pct < 0 ? `锁盈 ${Math.abs(lot.stop_pct)}%` : '—'}</span>
                              {lot.stop_pct !== 0 && lot.cost_price > 0 && (
                                <span className="text-[9px] text-muted" title="止损触发价">{fmtPrice(lotStopPrice(lot.cost_price, lot.stop_pct))}</span>
                              )}
                            </span>
                          </td>
                        )}
                        {isColumnVisible('buy_date') && <td className="px-3 py-2.5 text-muted">{lot.buy_date || '—'}</td>}
                        {isColumnVisible('remaining') && <td className="px-3 py-2.5 text-right"><RemainingDays remind={lot.remind_date} /></td>}
                        {isColumnVisible('remind') && (
                          <td className="px-3 py-2.5">
                            {lot.remind_date ? (
                              <span className="inline-flex items-center gap-1 text-rose-400">
                                <CalendarClock className="h-3 w-3" />
                                {lot.remind_date}
                                {lot.lead_days > 0 && <span className="text-muted">· 提前{lot.lead_days}天</span>}
                              </span>
                            ) : <span className="text-muted/60">—</span>}
                          </td>
                        )}
                        {isColumnVisible('actions') && (
                          <td className="px-3 py-2.5">
                            <div className="flex items-center justify-end gap-0.5">
                              <button
                                onClick={() => setEditing(lot)}
                                title="编辑"
                                className="p-1.5 rounded-md text-secondary transition-all hover:bg-accent/10 hover:text-accent cursor-pointer"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              {confirmId === lot.id ? (
                                <button
                                  onClick={() => handleClickDelete(lot.id)}
                                  title="再次点击确认删除"
                                  className="inline-flex items-center gap-1 rounded-md bg-danger/15 px-1.5 py-0.5 text-[9px] font-medium text-danger border border-danger/30 animate-pulse cursor-pointer"
                                >
                                  <Trash2 className="h-2.5 w-2.5" />确认
                                </button>
                              ) : (
                                <button
                                  onClick={() => handleClickDelete(lot.id)}
                                  title="删除 (同步删除生成的监控规则)"
                                  className="p-1.5 rounded-md text-secondary transition-all hover:bg-danger/10 hover:text-danger cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="flex items-center justify-center gap-1 text-[11px] text-muted">
            生成的止盈止损 / 到期提醒规则已同步至监控中心
            <button onClick={() => navigate('/monitor')} className="inline-flex items-center gap-0.5 text-accent hover:text-accent/80 cursor-pointer">
              去查看 <ArrowUpRight className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      {editing && <LotDialog lot={editing} onClose={() => setEditing(null)} />}
      {feeLot && <FeeRecordsDialog lot={feeLot} onClose={() => setFeeLot(null)} />}
      {showColumns && (
        <ColumnsDialog
          hidden={hiddenCols}
          onToggle={toggleColumn}
          onReset={resetColumns}
          onClose={() => setShowColumns(false)}
        />
      )}

      <StockPreviewDialog
        symbol={previewSymbol}
        name={previewSymbol ? symbolNames[previewSymbol] : undefined}
        navList={lotsNavItems}
        onNavigate={(sym) => setPreviewSymbol(sym)}
        onClose={() => setPreviewSymbol(null)}
      />
    </div>
  )
}

/** 手续费列: 合计 + 买入/卖出笔数, 管理按钮打开交易记录编辑 */
function FeeSummary({ lot, onManage }: { lot: Lot; onManage: () => void }) {
  const records = lotFeeRecords(lot)
  const buys = records.filter(rec => rec.kind === 'buy').length
  const sells = records.filter(rec => rec.kind === 'sell').length
  const total = lotFees(lot)
  return (
    <div className="inline-flex items-center gap-1.5">
      {total > 0 ? (
        <span className="inline-flex flex-col items-end font-mono leading-tight text-secondary">
          <span>{fmtPrice(total)}</span>
          <span className="text-[9px] text-muted">买{buys}笔 · 卖{sells}笔</span>
        </span>
      ) : (
        <span className="text-muted/60">—</span>
      )}
      <button
        onClick={onManage}
        title="管理手续费交易记录 (增删改)"
        aria-label={`管理 ${lot.symbol} 手续费记录`}
        className="p-1 rounded-md text-secondary transition-colors hover:bg-accent/10 hover:text-accent cursor-pointer"
      >
        <Settings2 className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

/** 持仓数量列: 当前持仓 + 买入/卖出调整明细 */
function HoldingQty({ lot }: { lot: Lot }) {
  const records = lotFeeRecords(lot)
  const bought = records.filter(rec => rec.kind === 'buy').reduce((sum, rec) => sum + (Number(rec.qty) || 0), 0)
  const sold = records.filter(rec => rec.kind === 'sell').reduce((sum, rec) => sum + (Number(rec.qty) || 0), 0)
  const holding = lotHoldingQty(lot)
  const hasTrades = bought > 0 || sold > 0
  return (
    <span
      className="inline-flex flex-col items-end font-mono leading-tight text-secondary"
      title={`初始 ${lot.qty} · 买入 +${bought} · 卖出 -${sold} = 持仓 ${holding}`}
    >
      <span>{holding}</span>
      {hasTrades && <span className="text-[9px] text-muted">买+{bought} 卖-{sold}</span>}
    </span>
  )
}

function newFeeRecord(kind: 'buy' | 'sell'): LotFeeRecord {
  return {
    id: `fee_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    kind,
    amount: 0,
    qty: 0,
    price: null,
    date: null,
    note: null,
  }
}

/** 列显示管理对话框: 勾选显示/隐藏, 标的与操作列固定不可隐藏 */
function ColumnsDialog({ hidden, onToggle, onReset, onClose }: {
  hidden: Set<string>
  onToggle: (key: string) => void
  onReset: () => void
  onClose: () => void
}) {
  return (
    <Modal onClose={onClose} ariaLabel="列显示管理" panelClassName="w-[92vw] max-w-xs bg-surface border border-border rounded-card shadow-xl">
      <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
        <span className="text-sm font-medium text-foreground">列显示管理</span>
        <button
          onClick={onReset}
          title="恢复全部列显示"
          className="text-[11px] text-accent hover:text-accent/80 cursor-pointer"
        >
          恢复默认
        </button>
      </div>
      <div className="space-y-0.5 px-2 py-3">
        {LOT_COLUMNS.map(col => {
          const checked = col.fixed || !hidden.has(col.key)
          return (
            <label
              key={col.key}
              className={cn('flex items-center gap-2.5 rounded px-2 py-1.5 text-xs', col.fixed ? 'text-muted' : 'text-foreground hover:bg-elevated cursor-pointer')}
            >
              <input
                type="checkbox"
                checked={checked}
                disabled={col.fixed}
                onChange={() => onToggle(col.key)}
                className="h-3.5 w-3.5 accent-accent"
              />
              <span className="min-w-0 flex-1 truncate">{col.label || '操作'}</span>
              {col.fixed && <span className="text-[10px] text-muted/70">固定</span>}
            </label>
          )
        })}
      </div>
      <div className="flex items-center justify-end border-t border-border/60 px-4 py-3">
        <button onClick={onClose} className="h-9 rounded-btn border border-border px-3 text-xs text-secondary hover:bg-elevated cursor-pointer">完成</button>
      </div>
    </Modal>
  )
}

/** 交易手续费记录编辑器: 每笔买入/卖出各一条, 可增删改 */
function FeeRecordsEditor({ records, onChange }: {
  records: LotFeeRecord[]
  onChange: (records: LotFeeRecord[]) => void
}) {
  const update = (id: string, patch: Partial<LotFeeRecord>) =>
    onChange(records.map(rec => rec.id === id ? { ...rec, ...patch } : rec))
  const remove = (id: string) => onChange(records.filter(rec => rec.id !== id))
  return (
    <div className="space-y-2">
      {records.length === 0 && (
        <div className="flex items-center gap-2 rounded border border-dashed border-border px-3 py-2.5 text-[11px] text-muted">
          <Receipt className="h-3.5 w-3.5 shrink-0" />
          暂无手续费记录 — 每笔买入/卖出各记一条固定手续费。
        </div>
      )}
      {records.map(rec => (
        <div key={rec.id} className="flex items-center gap-2">
          <select
            value={rec.kind}
            onChange={e => update(rec.id, { kind: e.target.value as 'buy' | 'sell' })}
            aria-label="交易类型"
            className="h-8 w-20 shrink-0 rounded-btn border border-border bg-base px-1.5 text-xs text-foreground"
          >
            <option value="buy">买入</option>
            <option value="sell">卖出</option>
          </select>
          <input
            type="number" min={0} step="any" placeholder="股数"
            value={rec.qty || ''}
            onChange={e => update(rec.id, { qty: parseFloat(e.target.value) || 0 })}
            aria-label="本次交易股数"
            title="本次交易股数: 买入增加持仓, 卖出减少持仓"
            className="h-8 w-20 shrink-0 rounded-btn border border-border bg-base px-2 text-xs text-foreground"
          />
          <input
            type="number" min={0} step="any" placeholder="金额"
            value={rec.amount || ''}
            onChange={e => update(rec.id, { amount: parseFloat(e.target.value) || 0 })}
            aria-label="手续费金额"
            className="h-8 w-20 shrink-0 rounded-btn border border-border bg-base px-2 text-xs text-foreground"
          />
          <input
            type="number" min={0} step="any" placeholder="成交价"
            value={rec.price ?? ''}
            onChange={e => update(rec.id, { price: e.target.value === '' ? null : (parseFloat(e.target.value) || 0) })}
            aria-label="成交价"
            title="成交价: 卖出按此价计算已实现盈亏, 未填按现价"
            className="h-8 w-20 shrink-0 rounded-btn border border-border bg-base px-2 text-xs text-foreground"
          />
          <input
            type="date"
            value={rec.date ?? ''}
            onChange={e => update(rec.id, { date: e.target.value || null })}
            aria-label="交易日期"
            className="h-8 min-w-0 flex-1 rounded-btn border border-border bg-base px-2 text-xs text-foreground"
          />
          <button
            onClick={() => remove(rec.id)}
            title="删除该笔记录"
            aria-label="删除该笔记录"
            className="p-1.5 shrink-0 rounded-md text-secondary transition-colors hover:bg-danger/10 hover:text-danger cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      <div className="flex gap-2">
        <button
          onClick={() => onChange([...records, newFeeRecord('buy')])}
          className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-1 text-[11px] text-secondary hover:bg-elevated cursor-pointer"
        >
          <Plus className="h-3 w-3" />买入一笔
        </button>
        <button
          onClick={() => onChange([...records, newFeeRecord('sell')])}
          className="inline-flex items-center gap-1 rounded-btn border border-border px-2 py-1 text-[11px] text-secondary hover:bg-elevated cursor-pointer"
        >
          <Plus className="h-3 w-3" />卖出一笔
        </button>
      </div>
      <span className="block text-[10px] text-muted leading-relaxed">
        固定手续费按“笔”计: 一次买入/卖出不论股数只收一笔; 分多次交易各记一条 (含本次股数与成交价)。持仓数量 = 初始数量 + 累计买入 − 累计卖出; 实际盈亏 = (现价−成本价)×当前持仓 + 已实现盈亏(卖出按成交价计, 未填按现价) − 全部手续费, 增删改后自动重算。变动手续费暂未支持。
      </span>
    </div>
  )
}

/** 只管理手续费交易记录的对话框 (保存整批, 走批次同步规则链路) */
function FeeRecordsDialog({ lot, onClose }: { lot: Lot; onClose: () => void }) {
  const qc = useQueryClient()
  const [records, setRecords] = useState<LotFeeRecord[]>(() => lotFeeRecords(lot).map(rec => ({ ...rec })))
  const [error, setError] = useState('')
  const save = useMutation({
    mutationFn: (fee_records: LotFeeRecord[]) => api.lotSave({ ...lot, fee_records }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.lots })
      qc.invalidateQueries({ queryKey: ['monitor-rules'] })
      onClose()
    },
    onError: err => setError(String((err as any)?.message ?? err)),
  })
  const submit = () => {
    setError('')
    const problem = validateFeeRecords(records, lot.qty)
    if (problem) return setError(problem)
    save.mutate(records)
  }
  return (
    <Modal onClose={onClose} ariaLabel="管理手续费记录" panelClassName="w-[92vw] max-w-md bg-surface border border-border rounded-card shadow-xl">
      <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
        <span className="text-sm font-medium text-foreground">手续费记录 · <span className="font-mono text-xs text-secondary">{lot.symbol}</span></span>
        <span className="text-[10px] text-muted">保存后自动重算实际盈亏</span>
      </div>
      <div className="space-y-3 px-4 py-4">
        <FeeRecordsEditor records={records} onChange={setRecords} />
        {error && <div className="rounded border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">{error}</div>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-border/60 px-4 py-3">
        <button onClick={onClose} className="h-9 rounded-btn border border-border px-3 text-xs text-secondary hover:bg-elevated cursor-pointer">取消</button>
        <button
          onClick={submit}
          disabled={save.isPending}
          className={cn('h-9 rounded-btn px-4 text-xs font-medium bg-accent/90 text-white hover:bg-accent cursor-pointer disabled:opacity-50')}
        >
          {save.isPending ? '保存中...' : '保存'}
        </button>
      </div>
    </Modal>
  )
}

function LotDialog({ lot, onClose }: { lot: Lot; onClose: () => void }) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState<Lot>(() => ({ ...lot }))
  const [symbolQuery, setSymbolQuery] = useState('')
  const [error, setError] = useState('')
  const [feeRecords, setFeeRecords] = useState<LotFeeRecord[]>(() => lotFeeRecords(lot).map(rec => ({ ...rec })))
  const [targetMode, setTargetMode] = useState<LevelMode>(() => (lot.target_mode === 'price' ? 'price' : 'pct'))
  const [stopMode, setStopMode] = useState<LevelMode>(() => (lot.stop_mode === 'price' ? 'price' : 'pct'))

  // 数字字段用本地字符串承载 (可先清空再输入), 提交时才解析成数值;
  // 否则受控 number + parseFloat 会在清空瞬间把值塞回 0, 导致「0 去不掉」。
  const [nums, setNums] = useState<Record<string, string>>(() => {
    const f = (v: number | undefined | null) => (v == null || v === 0 ? '' : String(v))
    return {
      qty: f(lot.qty), cost_price: f(lot.cost_price),
      target_pct: f(lot.target_pct), stop_pct: f(lot.stop_pct),
      target_price: f(lot.target_pct > 0 ? lotTargetPrice(lot.cost_price, lot.target_pct) : null),
      stop_price: f(lot.stop_pct !== 0 ? lotStopPrice(lot.cost_price, lot.stop_pct) : null),
      lead_days: f(lot.lead_days),
    }
  })
  const numField = (key: string) => ({
    value: nums[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setNums(s => ({ ...s, [key]: e.target.value })),
  })

  const symbolSearch = useQuery({
    queryKey: QK.instrumentSearch(symbolQuery, 'stock,etf'),
    queryFn: () => api.instrumentSearch(symbolQuery, 20, 'stock,etf'),
    enabled: symbolQuery.trim().length > 0,
  })

  const save = useMutation({
    mutationFn: (vals: Partial<Lot>) => api.lotSave({ ...draft, ...vals, symbol: draft.symbol.trim() }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: QK.lots })
      qc.invalidateQueries({ queryKey: ['monitor-rules'] })
      onClose()
    },
    onError: err => setError(String((err as any)?.message ?? err)),
  })

  const parseNum = (s: string | undefined) => {
    const n = parseFloat(s ?? '')
    return Number.isFinite(n) ? n : 0
  }

  const submit = () => {
    setError('')
    if (!draft.symbol.trim()) return setError('请选择标的')
    const cost = parseNum(nums.cost_price)
    if (!(cost > 0)) return setError('成本价必须为正数')
    const qty = parseNum(nums.qty)
    const leadDays = Math.floor(parseNum(nums.lead_days))
    if (qty < 0 || leadDays < 0) return setError('数量 / 提前天数不能为负数')

    // 止盈/止损: 价格模式按成本价自动换算盈亏百分比, 百分比仍为唯一存储口径
    let targetPct = parseNum(nums.target_pct)
    let stopPct = parseNum(nums.stop_pct)
    const targetPriceText = (nums.target_price ?? '').trim()
    const stopPriceText = (nums.stop_price ?? '').trim()
    if (targetMode === 'price' && targetPriceText !== '') {
      const price = parseNum(targetPriceText)
      if (price <= 0) return setError('止盈价必须为正数')
      const pct = lotTargetPctFromPrice(cost, price)
      if (pct == null || pct <= 0) return setError('止盈价必须高于成本价')
      targetPct = Math.round(pct * 1e6) / 1e6
    }
    if (stopMode === 'price' && stopPriceText !== '') {
      const price = parseNum(stopPriceText)
      if (price <= 0) return setError('止跌价必须为正数')
      const pct = lotStopPctFromPrice(cost, price)
      if (pct == null) return setError('止跌价无效')
      if (pct === 0) return setError('止跌价不能等于成本价 (否则无监控点)')
      stopPct = Math.round(pct * 1e6) / 1e6
    }
    if (targetPct < 0) return setError('止盈% 不能为负数 (止盈价须高于成本价)')

    const vals: Partial<Lot> = {
      qty,
      cost_price: cost,
      target_pct: targetPct,
      stop_pct: stopPct,
      target_mode: targetMode,
      stop_mode: stopMode,
      lead_days: leadDays,
      fee_records: feeRecords,
    }
    const feeProblem = validateFeeRecords(feeRecords, vals.qty ?? 0)
    if (feeProblem) return setError(feeProblem)
    if (!((vals.target_pct ?? 0) > 0 || (vals.stop_pct ?? 0) !== 0 || draft.remind_date)) {
      return setError('止盈 / 止损 / 到期日 至少设置一项')
    }
    save.mutate(vals)
  }

  return (
    <Modal onClose={onClose} ariaLabel={lot.id ? '编辑批次' : '新增批次'} panelClassName="w-[92vw] max-w-md bg-surface border border-border rounded-card shadow-xl">
      <div className="flex items-center justify-between border-b border-border/60 px-4 py-3">
        <span className="text-sm font-medium text-foreground">{lot.id ? '编辑批次' : '新增批次'}</span>
        <span className="text-[10px] text-muted">保存后自动同步监控规则</span>
      </div>
      <div className="space-y-3 px-4 py-4">
        {/* 标的 */}
        <div className="space-y-1.5">
          <span className="text-[11px] text-muted">标的</span>
          {draft.symbol ? (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded bg-elevated px-2 py-1 font-mono text-[11px] text-secondary">
                {draft.symbol}
                <button onClick={() => setDraft(d => ({ ...d, symbol: '' }))} className="text-muted hover:text-danger cursor-pointer"><span className="text-[10px]">✕</span></button>
              </span>
              <span className="text-[10px] text-muted">点 ✕ 可重选</span>
            </div>
          ) : (
            <div className="relative">
              <input
                value={symbolQuery}
                onChange={e => setSymbolQuery(e.target.value)}
                placeholder="搜索代码或名称..."
                autoFocus
                className="h-9 w-full rounded-btn border border-border bg-base pl-8 pr-3 text-xs text-foreground focus:outline-none focus:border-accent/50"
              />
              <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted" />
              {symbolSearch.data && symbolSearch.data.results.length > 0 && (
                <div className="absolute z-10 mt-1 max-h-48 w-full overflow-auto rounded border border-border bg-surface shadow-lg">
                  {symbolSearch.data.results.map(r => (
                    <button
                      key={r.symbol}
                      onClick={() => { setDraft(d => ({ ...d, symbol: r.symbol })); setSymbolQuery('') }}
                      className="block w-full px-2.5 py-1.5 text-left text-[11px] hover:bg-elevated cursor-pointer"
                    >
                      <span className="font-mono text-foreground/80">{r.symbol}</span>
                      <span className="ml-1.5 text-muted">{r.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1.5">
            <span className="text-[11px] text-muted">数量 (初始持仓)</span>
            <input type="number" min={0} placeholder="0" {...numField('qty')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
            <span className="block text-[10px] text-muted">后续买入/卖出在下方手续费记录中按笔登记股数, 持仓数量随之增减。</span>
          </label>
          <label className="space-y-1.5">
            <span className="text-[11px] text-muted">成本价</span>
            <input type="number" min={0} step="any" placeholder="0" {...numField('cost_price')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
          </label>
          <label className="space-y-1.5">
            <span className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted">{targetMode === 'price' ? '止盈价' : '止盈%'}</span>
              <LevelModeToggle mode={targetMode} onChange={setTargetMode} label="止盈输入口径" />
            </span>
            {targetMode === 'price' ? (
              <>
                <input type="number" min={0} step="any" placeholder="0" {...numField('target_price')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
                <span className="block min-h-[14px] text-[10px] text-muted">
                  <LevelHint mode="price" kind="target" cost={parseNum(nums.cost_price)} price={parseNum(nums.target_price)} pct={0} />
                </span>
              </>
            ) : (
              <>
                <input type="number" min={0} step="any" placeholder="0" {...numField('target_pct')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
                <span className="block min-h-[14px] text-[10px] text-muted">
                  <LevelHint mode="pct" kind="target" cost={parseNum(nums.cost_price)} price={0} pct={parseNum(nums.target_pct)} />
                </span>
              </>
            )}
          </label>
          <label className="space-y-1.5">
            <span className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted">{stopMode === 'price' ? '止跌价' : '止损%'}</span>
              <LevelModeToggle mode={stopMode} onChange={setStopMode} label="止损输入口径" />
            </span>
            {stopMode === 'price' ? (
              <>
                <input type="number" min={0} step="any" placeholder="0" {...numField('stop_price')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
                <span className="block min-h-[14px] text-[10px] text-muted">
                  <LevelHint mode="price" kind="stop" cost={parseNum(nums.cost_price)} price={parseNum(nums.stop_price)} pct={0} />
                </span>
              </>
            ) : (
              <>
                <input type="number" step="any" placeholder="0" {...numField('stop_pct')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
                <span className="block min-h-[14px] text-[10px] text-muted">
                  <LevelHint mode="pct" kind="stop" cost={parseNum(nums.cost_price)} price={0} pct={parseNum(nums.stop_pct)} />
                </span>
              </>
            )}
          </label>
        </div>

        <div className="space-y-1.5 rounded border border-border/60 bg-elevated/30 p-3">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-muted">手续费交易记录</span>
            <span className="text-[10px] text-muted">固定 · 按笔计 · 变动暂未支持</span>
          </div>
          <FeeRecordsEditor records={feeRecords} onChange={setFeeRecords} />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <span className="text-[11px] text-muted">买入日期 (可选)</span>
            <DateShortcuts value={draft.buy_date ?? ''} onChange={v => setDraft(d => ({ ...d, buy_date: v || null }))} options={[{ label: '今天', days: 0 }]} />
            <DatePicker value={draft.buy_date ?? ''} onChange={v => setDraft(d => ({ ...d, buy_date: v || null }))} placeholder="不记录" />
          </div>
          <div className="space-y-1.5">
            <span className="text-[11px] text-muted">到期日 (可选)</span>
            <DateShortcuts value={draft.remind_date ?? ''} onChange={v => setDraft(d => ({ ...d, remind_date: v || null }))} options={[{ label: '5天', days: 5 }, { label: '10天', days: 10 }, { label: '15天', days: 15 }]} base={draft.buy_date || undefined} />
            <DatePicker value={draft.remind_date ?? ''} onChange={v => setDraft(d => ({ ...d, remind_date: v || null }))} placeholder="不提醒" />
          </div>
        </div>

        {draft.remind_date && (
          <label className="space-y-1.5">
            <span className="text-[11px] text-muted">提前提醒天数</span>
            <input type="number" min={0} placeholder="1" {...numField('lead_days')} className="h-9 w-full rounded-btn border border-border bg-base px-3 text-xs text-foreground" />
            <span className="block text-[10px] text-muted">提醒仅在交易时段评估; 到期日若逢周末或长假, 请把提前天数调大些 (建议 ≥ 2, 长假更大)</span>
          </label>
        )}

        {error && <div className="rounded border border-danger/30 bg-danger/10 px-3 py-2 text-[11px] text-danger">{error}</div>}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-border/60 px-4 py-3">
        <button onClick={onClose} className="h-9 rounded-btn border border-border px-3 text-xs text-secondary hover:bg-elevated cursor-pointer">取消</button>
        <button
          onClick={submit}
          disabled={save.isPending}
          className={cn('h-9 rounded-btn px-4 text-xs font-medium bg-accent/90 text-white hover:bg-accent cursor-pointer disabled:opacity-50')}
        >
          {save.isPending ? '保存中...' : '保存'}
        </button>
      </div>
    </Modal>
  )
}
