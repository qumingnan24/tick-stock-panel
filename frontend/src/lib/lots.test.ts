import { describe, expect, it } from 'vitest'
import {
  lotFeeRecords, lotFees, lotHoldingQty, lotNetPnl, lotPnlBreakdown,
  lotStopPctFromPrice, lotStopPrice, lotTargetPctFromPrice, lotTargetPrice, validateFeeRecords,
} from './lots'

describe('持仓提醒手续费', () => {
  const lot = {
    cost_price: 100, qty: 3,
    fee_records: [{ id: 'f1', kind: 'buy' as const, amount: 2, qty: 3, price: null, date: null }],
  }

  it('固定手续费与股数无关, 每笔交易各收一次', () => {
    expect(lotFees(lot)).toBe(2)  // 一笔买入
    expect(lotFees({ ...lot, fee_records: [...lot.fee_records, { id: 'f2', kind: 'sell', amount: 2, qty: 1, date: null }] })).toBe(4)
    expect(lotFees({
      ...lot,
      fee_records: [...lot.fee_records, { id: 'f2', kind: 'sell', amount: 2, qty: 1, date: null }, { id: 'f3', kind: 'sell', amount: 2, qty: 2, date: null }],
    })).toBe(6)  // 第二次卖出算第二笔
  })

  it('旧标量字段迁移为交易记录', () => {
    const migrated = lotFeeRecords({ buy_fee: 2, sell_fee: 2, sell_count: 2 })
    expect(migrated.map(r => r.kind)).toEqual(['buy', 'sell', 'sell'])
    expect(lotFees({ buy_fee: 2, sell_fee: 2, sell_count: 2 })).toBe(6)
  })

  it('持仓数量 = 初始 + 买入累计 − 卖出累计, 实际盈亏按当前持仓重算', () => {
    expect(lotHoldingQty(lot)).toBe(6)                       // 3 + 3
    expect(lotNetPnl(lot, 105)).toBe(30 - 2)                 // 6股 × 5 − 2
    const sold1 = { ...lot, fee_records: [...lot.fee_records, { id: 'f2', kind: 'sell' as const, amount: 2, qty: 1, price: 105, date: null }] }
    expect(lotHoldingQty(sold1)).toBe(5)
    expect(lotNetPnl(sold1, 105)).toBe(25 + 5 - 4)           // 未实现 5股×5 + 已实现 1股×5 − 费 4
    const sold2 = { ...sold1, fee_records: [...sold1.fee_records, { id: 'f3', kind: 'sell' as const, amount: 2, qty: 2, price: 105, date: null }] }
    expect(lotHoldingQty(sold2)).toBe(3)
    expect(lotNetPnl(sold2, 105)).toBe(15 + 15 - 6)          // 第二次卖出重算: 3股未实现 + 3股已实现
  })

  it('卖出按成交价计已实现盈亏, 未填成交价按现价', () => {
    const sellAt90 = {
      ...lot,
      fee_records: [...lot.fee_records, { id: 'f2', kind: 'sell' as const, amount: 2, qty: 2, price: 90, date: null }],
    }
    const bd = lotPnlBreakdown(sellAt90, 105)
    expect(bd).not.toBeNull()
    expect(bd!.unrealized).toBe(20)   // (105−100)×4
    expect(bd!.realized).toBe(-20)    // (90−100)×2
    expect(bd!.fees).toBe(4)
    expect(bd!.total).toBe(-4)
    // 未填成交价 → 按现价 105 计已实现
    const sellNoPrice = {
      ...lot,
      fee_records: [...lot.fee_records, { id: 'f2', kind: 'sell' as const, amount: 2, qty: 2, price: null, date: null }],
    }
    const bd2 = lotPnlBreakdown(sellNoPrice, 105)
    expect(bd2!.realized).toBe(10)    // (105−100)×2
    expect(bd2!.total).toBe(20 + 10 - 4)
  })

  it('已清仓仍返回已实现合计, 完全未建仓才返回 null', () => {
    const cleared = {
      ...lot,
      fee_records: [...lot.fee_records, { id: 'f2', kind: 'sell' as const, amount: 2, qty: 6, price: 110, date: null }],
    }
    expect(lotHoldingQty(cleared)).toBe(0)
    const bd = lotPnlBreakdown(cleared, 105)
    expect(bd).not.toBeNull()
    expect(bd!.unrealized).toBe(0)
    expect(bd!.realized).toBe(60)     // (110−100)×6
    expect(bd!.total).toBe(60 - 4)
    expect(lotPnlBreakdown({ ...lot, qty: 0, fee_records: [] }, 105)).toBeNull()  // 从未建仓
  })

  it('缺现价 / 成本时不伪造金额', () => {
    expect(lotNetPnl(lot, null)).toBeNull()
    expect(lotNetPnl({ ...lot, cost_price: 0 }, 105)).toBeNull()
    expect(lotPnlBreakdown(lot, null)).toBeNull()
  })

  it('卖出股数不能超过持仓, 否则提示', () => {
    expect(validateFeeRecords([{ id: 'f1', kind: 'sell', amount: 2, qty: 2, date: null }], 1)).toContain('不能超过持仓')
    expect(validateFeeRecords([{ id: 'f1', kind: 'buy', amount: 2, qty: 1, date: null }, { id: 'f2', kind: 'sell', amount: 2, qty: 2, date: null }], 1)).toBeNull()
    expect(validateFeeRecords([{ id: 'f1', kind: 'buy', amount: -1, qty: 0, date: null }], 1)).toContain('金额')
  })
})

describe('止盈/止损价格与百分比换算', () => {
  it('止盈价按成本价换算盈亏百分比, 止跌价换算止损百分比', () => {
    expect(lotTargetPctFromPrice(100, 110)).toBe(10)
    expect(lotTargetPctFromPrice(100, 165)).toBe(65)
    expect(lotStopPctFromPrice(100, 95)).toBe(5)
    expect(lotStopPctFromPrice(100, 82.5)).toBe(17.5)
    expect(lotStopPctFromPrice(100, 105)).toBe(-5)   // 高于成本 → 锁盈线, 负百分比
  })

  it('百分比换算触发价, 止跌价不为负', () => {
    expect(lotTargetPrice(100, 10)).toBe(110)
    expect(lotStopPrice(100, 5)).toBe(95)
    expect(lotStopPrice(100, 100)).toBe(0)
    expect(lotStopPrice(100, 120)).toBe(0)
    expect(lotStopPrice(100, -5)).toBe(105)   // 负百分比 = 高于成本的锁盈线
  })

  it('成本或价格非法时返回 null, 不伪造数值', () => {
    expect(lotTargetPctFromPrice(0, 110)).toBeNull()
    expect(lotTargetPctFromPrice(100, 0)).toBeNull()
    expect(lotTargetPctFromPrice(Number.NaN, 110)).toBeNull()
    expect(lotStopPctFromPrice(-1, 95)).toBeNull()
    expect(lotTargetPrice(0, 10)).toBeNull()
    expect(lotTargetPrice(100, -1)).toBeNull()
    expect(lotStopPrice(0, -5)).toBeNull()
  })
})
