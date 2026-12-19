// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { api, type Lot } from '@/lib/api'
import { useQuoteStream } from '@/lib/useQuoteStream'
import { Lots } from './Page'

vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

class QuoteStream extends EventTarget {
  static current: QuoteStream
  constructor() { super(); QuoteStream.current = this }
  close() {}
}

function Portfolio() {
  useQuoteStream(false, undefined)
  return <Lots />
}

const host = document.createElement('div')
let root: ReturnType<typeof createRoot>
let client: QueryClient

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('买入记录即时预览新均价，保存后刷新盈亏和触发价，删除可恢复初始成本', async () => {
  vi.useFakeTimers()
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let lot: Lot = {
    id: 'lot_1', symbol: 'AAPL.US', cost_price: 69, qty: 2, target_pct: 10,
    stop_pct: 5, stop_mode: 'price', lead_days: 1,
  }
  vi.spyOn(api, 'lotsList').mockImplementation(async () => ({ lots: [lot] }))
  vi.spyOn(api, 'lotSave').mockImplementation(async next => {
    lot = next
    return { ok: true, lot }
  })
  vi.spyOn(api, 'instrumentNames').mockResolvedValue({ names: {} })
  vi.spyOn(api, 'klineDailyBatch').mockResolvedValue({ data: {
    'AAPL.US': [{ date: '2026-11-02', open: 70, high: 72, low: 69, close: 72 }],
  } })
  const settle = async () => {
    for (let step = 0; step < 3; step++) await act(async () => { await vi.advanceTimersByTimeAsync(10) })
  }
  const click = async (selector: string) => {
    await act(async () => host.querySelector<HTMLButtonElement>(selector)!.click())
  }
  const button = async (label: string) => {
    await act(async () => Array.from(host.querySelectorAll('button')).find(item => item.textContent === label)!.click())
  }
  const input = async (name: string, value: string) => {
    const field = host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await act(async () => root.render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <QueryClientProvider client={client}><Lots /></QueryClientProvider>
    </MemoryRouter>,
  ))
  await settle()
  await click('button[aria-label="管理 AAPL.US 手续费记录"]')
  await button('买入一笔')
  await input('本次交易股数', '1')
  await input('成交价', '70')
  await input('手续费金额', '2')
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain('69.33')
  await input('成交价', '72')
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain('70.00')
  await button('保存')
  await settle()
  expect(lot.cost_price).toBe(69)
  expect(lot.qty).toBe(2)
  const cells = Array.from(host.querySelectorAll('tbody td'), cell => cell.textContent)
  expect(cells.slice(2, 5)).toEqual(['70.00', '72.00', '+2.86%'])
  expect(cells[5]).toContain('4.00')
  expect(cells[7]).toContain('77.00')
  expect(cells[8]).toContain('65.55')
  expect(host.textContent).toContain('实际盈亏+4.00')
  await click('button[title="编辑"]')
  await click('button[aria-label="删除该笔记录"]')
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain('69.00')
  await button('保存')
  await settle()
  expect(host.querySelectorAll('tbody td')[2].textContent).toBe('69.00')
  expect(host.textContent).toContain('实际盈亏+6.00')
})

it.each(['正常', '初始不可用', '同步后不可用'])('同步后自动更新美股持仓现价、盈亏和汇总（版本接口：%s）', async versionsStatus => {
  vi.useFakeTimers()
  vi.stubGlobal('EventSource', QuoteStream)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const symbol = 'AAPL.US'
  const versions = { daily: 'server:1', minute: 'server:1' }
  vi.spyOn(api, 'dataVersions').mockImplementation(async () => {
    if (versionsStatus === '初始不可用' && versions.daily === 'server:1') throw new Error('版本暂不可用')
    if (versionsStatus === '同步后不可用' && versions.daily === 'server:2') throw new Error('版本暂不可用')
    return { versions: { ...versions } }
  })
  vi.spyOn(api, 'lotsList').mockResolvedValue({ lots: [{
    id: 'lot_1', symbol, cost_price: 100, qty: 2, target_pct: 0, stop_pct: 0, lead_days: 1, buy_fee: 2,
  }] })
  vi.spyOn(api, 'instrumentNames').mockResolvedValue({ names: {} })
  const prices = vi.spyOn(api, 'klineDailyBatch').mockImplementation(async () => {
    const synced = versions.daily === 'server:2'
    const close = synced ? 95 : 110
    return { data: { [symbol]: [{ date: synced ? '2026-11-03' : '2026-11-02', open: 100, high: 110, low: 95, close }] } }
  })
  const settle = async () => {
    for (let step = 0; step < 3; step++) await act(async () => { await vi.advanceTimersByTimeAsync(10) })
  }
  const update = async (kind: 'minute' | 'daily') => {
    versions[kind] = 'server:2'
    await act(async () => {
      QuoteStream.current.dispatchEvent(new MessageEvent('data_updated', {
        data: JSON.stringify({ kinds: [kind], versions }),
      }))
    })
    await settle()
  }
  await act(async () => root.render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <QueryClientProvider client={client}><Portfolio /></QueryClientProvider>
    </MemoryRouter>,
  ))
  await settle()
  const cells = () => Array.from(host.querySelectorAll('tbody td'), cell => cell.textContent)
  expect(cells().slice(3, 5)).toEqual(['110.00', '+10.00%'])
  expect(host.textContent).toContain('实际盈亏+18.00')
  await update('minute')
  expect(prices).toHaveBeenCalledTimes(1)
  await update('daily')
  expect(cells().slice(3, 5)).toEqual(['95.00', '-5.00%'])
  expect(cells()[5]).toContain('-12.00')
  expect(host.textContent).toContain('实际盈亏-12.00盈利+0.00亏损-12.00')
  expect(prices).toHaveBeenCalledTimes(2)
})
