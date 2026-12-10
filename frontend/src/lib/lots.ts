import type { Lot, LotFeeRecord } from '@/lib/api'

export type LotFeeSource = Pick<Lot, 'fee_records' | 'buy_fee' | 'sell_fee' | 'sell_count'>
export type LotHoldingSource = LotFeeSource & Pick<Lot, 'qty'>

/** 手续费交易记录: 新字段直接使用; 旧标量字段迁移为一笔买入 + N 笔卖出。 */
export function lotFeeRecords(lot: LotFeeSource): LotFeeRecord[] {
  if (Array.isArray(lot.fee_records)) return lot.fee_records
  const records: LotFeeRecord[] = []
  if ((lot.buy_fee ?? 0) > 0) records.push({ id: 'fee_legacy_buy', kind: 'buy', amount: lot.buy_fee!, qty: 0, price: null, date: null })
  for (let i = 0; i < (lot.sell_count ?? 0); i += 1) {
    if ((lot.sell_fee ?? 0) > 0) records.push({ id: `fee_legacy_sell_${i}`, kind: 'sell', amount: lot.sell_fee!, qty: 0, price: null, date: null })
  }
  return records
}

/** 批次手续费合计: 每笔买入/卖出记录金额之和 (固定费用与股数无关)。 */
export function lotFees(lot: LotFeeSource): number {
  return lotFeeRecords(lot).reduce((sum, rec) => sum + (Number(rec.amount) || 0), 0)
}

/** 当前持仓数量 = 初始数量 + 累计买入股数 − 累计卖出股数 (下限 0)。 */
export function lotHoldingQty(lot: LotHoldingSource): number {
  const bought = lotFeeRecords(lot).filter(rec => rec.kind === 'buy').reduce((sum, rec) => sum + (Number(rec.qty) || 0), 0)
  const sold = lotFeeRecords(lot).filter(rec => rec.kind === 'sell').reduce((sum, rec) => sum + (Number(rec.qty) || 0), 0)
  return Math.max(0, (lot.qty ?? 0) + bought - sold)
}

/** 交易记录校验: 金额/股数非负有限, 卖出股数不超过持仓。通过返回 null, 否则返回错误文案。 */
export function validateFeeRecords(records: LotFeeRecord[], baseQty: number): string | null {
  let bought = 0
  let sold = 0
  for (const rec of records) {
    if (rec.amount == null || !Number.isFinite(Number(rec.amount)) || Number(rec.amount) < 0) {
      return '手续费金额必须是非负数字'
    }
    if (rec.qty == null || !Number.isFinite(Number(rec.qty)) || Number(rec.qty) < 0) {
      return '交易股数必须是非负数字'
    }
    if (rec.price != null && (!Number.isFinite(Number(rec.price)) || Number(rec.price) <= 0)) {
      return '成交价必须是正数字'
    }
    if (rec.date && Number.isNaN(new Date(rec.date).getTime())) return '日期格式无效'
    if (rec.kind === 'buy') bought += Number(rec.qty)
    else sold += Number(rec.qty)
  }
  if (sold > baseQty + bought) return '卖出股数不能超过持仓数量 (初始数量 + 累计买入 − 累计卖出)'
  return null
}

export interface LotPnlBreakdown {
  unrealized: number
  realized: number
  fees: number
  total: number
}

/** 盈亏拆分: 未实现 = (现价−成本)×持仓; 已实现 = 每笔卖出 (成交价−成本)×股数 (缺价按现价)。 */
export function lotPnlBreakdown(lot: Pick<Lot, 'cost_price'> & LotHoldingSource, close?: number | null): LotPnlBreakdown | null {
  if (close == null || !(lot.cost_price > 0)) return null
  const cost = lot.cost_price
  const holding = lotHoldingQty(lot)
  let realized = 0
  for (const rec of lotFeeRecords(lot)) {
    if (rec.kind !== 'sell') continue
    const qty = Number(rec.qty) || 0
    if (qty <= 0) continue
    const sellPrice = rec.price != null && Number(rec.price) > 0 ? Number(rec.price) : close
    realized += (sellPrice - cost) * qty
  }
  const unrealized = (close - cost) * holding
  const fees = lotFees(lot)
  if (holding <= 0 && realized === 0 && lotFeeRecords(lot).length === 0) return null
  return { unrealized, realized, fees, total: unrealized + realized - fees }
}

/** 实际盈亏合计 = 未实现 + 已实现 − 手续费。 */
export function lotNetPnl(lot: Pick<Lot, 'cost_price'> & LotHoldingSource, close?: number | null): number | null {
  return lotPnlBreakdown(lot, close)?.total ?? null
}

/** 止盈价 → 盈亏百分比: (止盈价 − 成本) / 成本 × 100; 成本或价格非法返回 null。 */
export function lotTargetPctFromPrice(cost: number, price: number): number | null {
  if (!Number.isFinite(cost) || !Number.isFinite(price) || !(cost > 0) || !(price > 0)) return null
  return Math.round((((price - cost) / cost) * 100) * 1e6) / 1e6
}

/** 止跌价 → 止损百分比: (成本 − 止跌价) / 成本 × 100; 成本或价格非法返回 null。 */
export function lotStopPctFromPrice(cost: number, price: number): number | null {
  if (!Number.isFinite(cost) || !Number.isFinite(price) || !(cost > 0) || !(price > 0)) return null
  return Math.round((((cost - price) / cost) * 100) * 1e6) / 1e6
}

/** 止盈百分比 → 触发价: 成本 × (1 + pct/100); 成本非法或 pct 为负返回 null。 */
export function lotTargetPrice(cost: number, pct: number): number | null {
  if (!Number.isFinite(cost) || !Number.isFinite(pct) || !(cost > 0) || pct < 0) return null
  return Math.round(cost * (1 + pct / 100) * 1e4) / 1e4
}

/** 止损百分比 → 触发价: 成本 × (1 − pct/100); 负的百分比 = 高于成本的回撤保护线。 */
export function lotStopPrice(cost: number, pct: number): number | null {
  if (!Number.isFinite(cost) || !Number.isFinite(pct) || !(cost > 0)) return null
  return Math.max(0, Math.round(cost * (1 - pct / 100) * 1e4) / 1e4)
}
