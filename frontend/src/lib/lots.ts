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
  return lotPosition(lot)?.qty ?? 0
}

/** 交易记录校验: 金额/股数非负有限, 卖出股数不超过持仓。通过返回 null, 否则返回错误文案。 */
export function validateFeeRecords(records: LotFeeRecord[], baseQty: number): string | null {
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
  }
  if (!lotPosition({ qty: baseQty, fee_records: records })) return '卖出股数不能超过持仓数量，请检查交易日期和顺序'
  return null
}

export interface LotPnlBreakdown {
  unrealized: number
  realized: number
  fees: number
  total: number
}

export function lotPosition(lot: LotHoldingSource & { cost_price?: number }, close?: number | null) {
  const records = lotFeeRecords(lot)
  const trades = records.filter(record => record.qty > 0)
  if (trades.every(record => record.date)) {
    trades.sort((left, right) => left.date!.localeCompare(right.date!))
  }
  let qty = lot.qty
  let cost = lot.cost_price ?? 0
  let realized = 0
  for (const trade of trades) {
    const shares = trade.qty
    if (trade.kind === 'buy') {
      if (trade.price != null && trade.price > 0) {
        cost = qty ? (qty * cost + shares * trade.price) / (qty + shares) : trade.price
      }
      qty += shares
    } else {
      if (Math.abs(qty - shares) <= 1e-12 * Math.max(qty, shares)) qty = 0
      else if (shares > qty) return null
      else qty -= shares
      const sale = trade.price ?? close
      if (sale != null) realized += (sale - cost) * shares
    }
  }
  let pnl: LotPnlBreakdown | null = null
  if (close != null && cost > 0 && (lot.cost_price ?? 0) > 0 && (qty > 0 || records.length)) {
    const unrealized = close * qty - cost * qty
    const fees = lotFees(lot)
    pnl = { unrealized, realized, fees, total: unrealized + realized - fees }
  }
  return { qty, cost, pnl }
}

export function lotPnlBreakdown(lot: Pick<Lot, 'cost_price'> & LotHoldingSource, close?: number | null): LotPnlBreakdown | null {
  return lotPosition(lot, close)?.pnl ?? null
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

type LotLevelSource = Pick<Lot, 'cost_price' | 'target_pct' | 'stop_pct' | 'target_mode' | 'stop_mode' | 'target_price' | 'stop_price'>

export function lotLevels(lot: LotLevelSource, cost: number) {
  const fixedTarget = lot.target_mode === 'price'
  const fixedStop = lot.stop_mode === 'price'
  const targetPrice = (fixedTarget ? lot.target_price : null)
    ?? (lot.target_pct > 0 ? lotTargetPrice(fixedTarget ? lot.cost_price : cost, lot.target_pct) : null)
  const stopPrice = (fixedStop ? lot.stop_price : null)
    ?? (lot.stop_pct !== 0 ? lotStopPrice(fixedStop ? lot.cost_price : cost, lot.stop_pct) : null)
  const targetPct = fixedTarget && targetPrice != null ? lotTargetPctFromPrice(cost, targetPrice) : lot.target_pct
  const stopPct = fixedStop && stopPrice != null ? lotStopPctFromPrice(cost, stopPrice) : lot.stop_pct
  return { targetPrice, stopPrice, targetPct: targetPct ?? 0, stopPct: stopPct ?? 0 }
}
