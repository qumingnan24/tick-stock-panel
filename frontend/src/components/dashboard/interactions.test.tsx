// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_LAYOUT, widgetDef, widgetLabel, type WidgetCtx } from './registry'
import type { WidgetType } from './layout'
import { AddWidgetPanel } from './AddWidgetPanel'
import { DashboardGrid } from './DashboardGrid'
import { api, type AlertEvent } from '@/lib/api'

const first = { symbol: '600000.SH', name: '浦发银行' }
const second = { symbol: '000001.SZ', name: '平安银行' }
const unnamed = { symbol: '600519.SH', name: '' }
const stocks = [first, second, unnamed, { symbol: '601318.SH', name: '中国平安' }]
const rank = { name: '银行', source_field: 'ext_banks.所属行业', count: 3, avg_pct: 0.02, up_count: 3, down_count: 0, amount: 1000 }

let host: HTMLDivElement
let root: Root
let client: QueryClient
let ctx: WidgetCtx

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient()
  vi.spyOn(api, 'alertsList').mockResolvedValue({ alerts: [], total: 0 })
  vi.spyOn(api, 'customSignalsList').mockResolvedValue({ signals: [] })
  ctx = {
    data: {
      as_of: '2026-11-18',
      quote_status: {},
      indices: [],
      limit: { limit_up: 10, broken: 0, failed: 0, limit_down: 2, max_boards: 4, tiers: [{ boards: 4, count: 6, stocks }] },
      breadth: { total: 10, up: 6, flat: 1, down: 3, up_pct: 60, down_pct: 30 },
      amount: { total: 10000, avg: 1000 },
      boards: [],
      distribution: [],
      trend: { above_ma5: 0, above_ma20: 0, above_ma60: 0, above_ma5_pct: 0, above_ma20_pct: 0, above_ma60_pct: 0, new_high: 0, new_low: 0 },
      activity: { avg_turnover: 2, vol_ratio: 1.5, high_turnover: 1, high_vol_ratio: 2 },
      radar: [],
      emotion: { score: 50, label: '中性' },
      top_gainers: [first, second],
      top_losers: [],
      turnover_leaders: [],
      active_leaders: [],
      industry_rank: { leading: [{ ...rank, leader: unnamed }], lagging: [] },
      concept_rank: { leading: [{ ...rank, name: '无扩展字段', source_field: null, leader: first }], lagging: [] },
    },
    score: 50,
    hasDepth: false,
    sealedReady: false,
    isSealedDegrade: true,
    hasExtensionRoute: path => path === '/limit-ladder' || path === '/industry-analysis',
    activeSymbol: () => undefined,
    openStock: vi.fn(),
    openAlert: vi.fn(),
    openDimension: vi.fn(),
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.restoreAllMocks()
})

async function render(node: ReactNode) {
  await act(async () => root.render(<MemoryRouter><QueryClientProvider client={client}>{node}</QueryClientProvider></MemoryRouter>))
}

function widget(type: WidgetType) {
  return widgetDef(type)!.render(ctx, DEFAULT_LAYOUT.find(item => item.t === type)!)
}

async function click(label: string) {
  const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  expect(button).not.toBeNull()
  await act(async () => button!.click())
}

it('opens highest-streak and ladder stocks with the other displayed securities available to navigate', async () => {
  await render(<>{widget('kpi')}</>)
  await click('查看 浦发银行 行情')
  expect(ctx.openStock).toHaveBeenCalledWith('highest-streak', first.symbol, first.name, [
    first, second, unnamed,
  ])
  await render(<>{widget('ladder')}</>)
  await click('查看 600519.SH 行情')
  expect(ctx.openStock).toHaveBeenLastCalledWith('ladder', unnamed.symbol, undefined, [
    first, second, unnamed, stocks[3],
  ])
  expect(host.querySelector('a[href="/limit-ladder?direction=up&date=2026-11-18"]')).not.toBeNull()
})

it('uses a native button across each stock ranking row', async () => {
  await render(widget('gainers'))
  const priceRow = host.querySelector<HTMLButtonElement>('button[aria-label="查看 平安银行 行情"]')
  expect(priceRow?.textContent).toContain('000001.SZ')
  await click('查看 平安银行 行情')
  expect(ctx.openStock).toHaveBeenCalledWith('gain', second.symbol, second.name, [first, second])
})

it('opens a leader separately from the sector constituents and falls back to the stock code', async () => {
  await render(<>{widget('industry-rank')}{widget('concept-rank')}</>)
  await click('查看 600519.SH 行情')
  expect(ctx.openStock).toHaveBeenCalledWith('industry', unnamed.symbol, undefined, [
    unnamed,
  ])
  expect(ctx.openDimension).not.toHaveBeenCalled()
  await click('查看银行成分股')
  expect(ctx.openDimension).toHaveBeenCalledWith({ kind: 'industry', value: '银行', sourceField: 'ext_banks.所属行业' })
  expect(host.querySelector('button[aria-label="查看无扩展字段成分股"]')).toBeNull()
  expect(host.querySelector('a[href="/concept-analysis"]')).toBeNull()
  expect(host.querySelector('a[href="/industry-analysis"]')).not.toBeNull()
})

it.each([
  { market: 'hk', width: 480 },
  { market: 'us', width: 1200 },
] as const)('removes incompatible cards in $market at $width px and restores them in A shares', async ({ market, width }) => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
  const items = DEFAULT_LAYOUT.filter(item => ['concept-rank', 'industry-rank', 'ladder', 'gainers'].includes(item.t))
  const onItemsChange = vi.fn()
  const renderGrid = () => render(<DashboardGrid ctx={ctx} items={items} onItemsChange={onItemsChange} editing={false} />)

  await renderGrid()
  expect(!!host.querySelector('.react-grid-layout')).toBe(width >= 768)
  expect(host.textContent).toContain('概念热度')
  expect(host.textContent).toContain('行业热度')

  ctx.data.market = market
  await renderGrid()
  expect(host.textContent).not.toMatch(/概念|行业/)
  expect(host.textContent).toContain('强度梯队')
  expect(host.textContent).toContain('涨幅榜')

  ctx.data.market = 'cn'
  await renderGrid()
  expect(host.textContent).toContain('概念热度')
  expect(host.textContent).toContain('行业热度')
  expect(onItemsChange).not.toHaveBeenCalled()
})

it('does not save grid compaction in the US editor and keeps hidden cards when removing a visible card', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  ctx.data.market = 'us'
  const items = DEFAULT_LAYOUT.filter(item => item.t === 'concept-rank' || item.t === 'gainers')
  const onItemsChange = vi.fn()
  await render(<DashboardGrid ctx={ctx} items={items} onItemsChange={onItemsChange} editing />)

  expect(onItemsChange).not.toHaveBeenCalled()
  const buttons = host.querySelectorAll<HTMLButtonElement>('button[title="移除组件"]')
  expect(buttons).toHaveLength(1)
  await act(async () => buttons[0].click())
  expect(onItemsChange).toHaveBeenCalledExactlyOnceWith([items[0]])
})

async function resizeRank(title: string, horizontalDelta: number) {
  const heading = [...host.querySelectorAll('h3')].find(element => element.textContent === title)
  const handle = heading?.closest('.react-grid-item')?.querySelector<HTMLElement>('.react-resizable-handle-e')
  expect(handle).toBeTruthy()
  const mouse = (type: string, clientX: number) => new MouseEvent(type, { bubbles: true, clientX, button: 0 })
  await act(async () => handle!.dispatchEvent(mouse('mousedown', 150)))
  if (horizontalDelta) await act(async () => document.dispatchEvent(mouse('mousemove', 150 + horizontalDelta)))
  await act(async () => document.dispatchEvent(mouse('mouseup', 150 + horizontalDelta)))
}

it('saves a resized US card while reserving the A-share card coordinates', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  ctx.data.market = 'us'
  const concept = DEFAULT_LAYOUT.find(item => item.t === 'concept-rank')!
  const gainers = DEFAULT_LAYOUT.find(item => item.t === 'gainers')!
  const items = [{ ...concept, x: 2, y: 0 }, { ...gainers, x: 0, y: 0 }]
  const onItemsChange = vi.fn()
  await render(<DashboardGrid ctx={ctx} items={items} onItemsChange={onItemsChange} editing />)

  await resizeRank('涨幅榜', 100)
  expect(onItemsChange).toHaveBeenCalledExactlyOnceWith([items[0], { ...items[1], w: 3, y: 9 }])
})

it('saves the visible drop row when dragging a compacted card horizontally in the US', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
    return this.parentElement
  })
  ctx.data.market = 'us'
  const items = [
    { i: 'losers', t: 'losers', x: 2, y: 0, w: 2, h: 10 },
    { i: 'concept-rank', t: 'concept-rank', x: 0, y: 10, w: 4, h: 9 },
    { i: 'gainers', t: 'gainers', x: 0, y: 19, w: 2, h: 7 },
    { i: 'activity', t: 'activity', x: 6, y: 0, w: 2, h: 8 },
    { i: 'turnover', t: 'turnover', x: 4, y: 8, w: 4, h: 7 },
  ] satisfies Parameters<typeof DashboardGrid>[0]['items']
  const onItemsChange = vi.fn()
  await render(<DashboardGrid ctx={ctx} items={items} onItemsChange={onItemsChange} editing />)

  const heading = [...host.querySelectorAll('h3')].find(element => element.textContent === '涨幅榜')
  const card = heading?.closest('.react-grid-item')
  expect(card).toBeTruthy()
  const mouse = (type: string, clientX: number) => new MouseEvent(type, { bubbles: true, clientX, button: 0 })
  await act(async () => card!.dispatchEvent(mouse('mousedown', 20)))
  await act(async () => document.dispatchEvent(mouse('mousemove', 25)))
  await act(async () => document.dispatchEvent(mouse('mousemove', 420)))
  await act(async () => document.dispatchEvent(mouse('mouseup', 420)))

  expect(onItemsChange).toHaveBeenCalledExactlyOnceWith(items.map(item =>
    item.i === 'gainers' ? { ...item, x: 4, y: 0 } : item))
})

it('restores the shown layout when a drag lands entirely in a reserved A-share position', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) {
    return this.parentElement
  })
  ctx.data.market = 'us'
  const items = [
    { i: 'concept-rank', t: 'concept-rank', x: 0, y: 0, w: 3, h: 7 },
    { i: 'gainers', t: 'gainers', x: 4, y: 0, w: 2, h: 7 },
    { i: 'monitor', t: 'monitor', x: 0, y: 7, w: 5, h: 7 },
    { i: 'losers', t: 'losers', x: 0, y: 14, w: 2, h: 7 },
  ] satisfies Parameters<typeof DashboardGrid>[0]['items']
  const onItemsChange = vi.fn()
  await render(<DashboardGrid ctx={ctx} items={items} onItemsChange={onItemsChange} editing />)

  const losers = () => [...host.querySelectorAll('h3')].find(heading => heading.textContent === '跌幅榜')!
    .closest<HTMLElement>('.react-grid-item')!
  const initialPosition = losers().style.transform
  vi.spyOn(losers(), 'getBoundingClientRect').mockReturnValue({ left: 6, top: 538 } as DOMRect)
  const mouse = (type: string, clientY: number) => new MouseEvent(type, { bubbles: true, clientX: 20, clientY, button: 0 })
  await act(async () => losers().dispatchEvent(mouse('mousedown', 560)))
  await act(async () => document.dispatchEvent(mouse('mousemove', 550)))
  await act(async () => document.dispatchEvent(mouse('mousemove', 28)))
  await act(async () => document.dispatchEvent(mouse('mouseup', 28)))

  expect(onItemsChange).not.toHaveBeenCalled()
  expect(losers().style.transform).toBe(initialPosition)
})

it.each([
  { title: '成交额榜', distance: 0, resizedIndex: null },
  { title: '成交额榜', distance: 100, resizedIndex: 3 },
  { title: '涨幅榜', distance: 100, resizedIndex: 2 },
])('keeps saved vertical positions when resizing $title by $distance px in the US market', async ({ title, distance, resizedIndex }) => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200)
  ctx.data.market = 'us'
  const items = [
    { i: 'losers', t: 'losers', x: 3, y: 0, w: 2, h: 10 },
    { i: 'concept-rank', t: 'concept-rank', x: 0, y: 10, w: 5, h: 9 },
    { i: 'gainers', t: 'gainers', x: 0, y: 19, w: 2, h: 7 },
    { i: 'turnover', t: 'turnover', x: 8, y: 0, w: 2, h: 10 },
  ] satisfies Parameters<typeof DashboardGrid>[0]['items']
  const onItemsChange = vi.fn()
  await render(<DashboardGrid ctx={ctx} items={items} onItemsChange={onItemsChange} editing />)

  await resizeRank(title, distance)
  if (resizedIndex !== null) expect(onItemsChange).toHaveBeenCalledExactlyOnceWith(items.map((item, index) =>
    index === resizedIndex ? { ...item, w: 3 } : item))
  else expect(onItemsChange).not.toHaveBeenCalled()
})

it.each(['hk', 'us'] as const)('%s保留组件ID但使用强度语义和未知指标', async market => {
  ctx.data.market = market
  ctx.score = null
  ctx.data.emotion = { score: null, label: '覆盖不足' }
  ctx.data.amount = { total: null, avg: null }
  ctx.data.activity = { avg_turnover: null, high_turnover: null, vol_ratio: null, high_vol_ratio: null }
  ctx.data.trend.above_ma5_pct = null
  ctx.data.trend.above_ma20_pct = null
  ctx.data.trend.above_ma60_pct = null
  await render(<>{widget('kpi')}{widget('trend')}{widget('ladder')}{widget('radar')}</>)
  expect(host.textContent).toContain('强度梯队')
  expect(host.textContent).toContain('暂不计算情绪')
  expect(host.textContent).not.toMatch(/涨停梯队|炸板|跌停|2板以上|NaN|—%|null/)
  expect(host.querySelector('button[title="配置情绪评分的计算方式"]')).toBeNull()
  expect(widgetLabel('ladder', market)).toBe('强度梯队')
  expect(widgetLabel('trend', market)).toBe('趋势强度 / 强度观察')
  expect(widgetDef('ladder')?.id).toBe('ladder')
})

it('缺失涨跌幅作为未知显示，不扩大平盘区间', async () => {
  ctx.data.market = 'hk'
  ctx.data.breadth = { total: 2, up: 1, down: 0, flat: 0, unknown: 1, up_pct: 50, down_pct: 0 }
  await render(widget('distribution'))
  expect(host.textContent).toContain('涨跌幅未知 1只')
  expect(host.querySelector<HTMLElement>('[title="涨跌幅未知"]')?.style.width).toBe('50%')
})

it.each(['hk', 'us'] as const)('%s添加组件面板只显示适用组件，梯队组件ID保持一致', async market => {
  const onAdd = vi.fn()
  await render(<AddWidgetPanel market={market} placedTypes={new Set()} onAdd={onAdd} />)
  await act(async () => host.querySelector<HTMLButtonElement>('button')!.click())
  const ladder = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '强度梯队')!
  expect(ladder).toBeDefined()
  expect(document.body.textContent).not.toMatch(/涨停梯队|概念|行业/)
  await act(async () => ladder.click())
  expect(onAdd).toHaveBeenCalledWith('ladder')
})

it('港股无评分时仍显示雷达轮廓和原因，不画零值数据', async () => {
  ctx.data.market = 'hk'
  ctx.score = null
  ctx.data.radar = []
  ctx.data.emotion = { score: null, label: '评分不可用', scope: 'unavailable', reason: '有效评分样本不足，暂不计算情绪' }
  await render(widget('radar'))
  expect(host.querySelector('svg[role="img"]')).not.toBeNull()
  expect(host.textContent).toContain('有效评分样本不足')
  expect(host.querySelector('polygon[fill="url(#emotionRadarFill)"]')).toBeNull()
})

it.each([0, 63])('样本情绪雷达绘制真实分值%s且标注非全市场评分', async score => {
  ctx.data.market = 'us'
  ctx.score = score
  ctx.data.emotion = { score: null, label: '样本震荡', scope: 'sample', sample_score: score, sample_size: 70 }
  ctx.data.radar = [
    { key: 'profit', label: '赚钱', value: 60 }, { key: 'money', label: '量能', value: 60 },
    { key: 'momentum', label: '动量', value: 60 }, { key: 'resilience', label: '抗跌', value: 72 },
  ].map(axis => ({ ...axis, value: score === 0 ? 0 : axis.value }))
  await render(widget('radar'))
  expect(host.textContent).toContain('样本情绪雷达')
  expect(host.textContent).toContain('不代表全市场')
  expect(host.querySelector('polygon[fill="url(#emotionRadarFill)"]')).not.toBeNull()
  expect(host.querySelector('svg text')?.textContent).toBe(String(score))
})

it.each(['hk', 'us'] as const)('%s监控卡只读取本市场触发记录，不显示A股触发记录', async market => {
  ctx.data.market = market
  const alert = { ts: 1, type: 'price_hit', symbol: first.symbol, message: 'A股触发样例' } as AlertEvent
  vi.mocked(api.alertsList).mockImplementation(async params =>
    params?.market ? { alerts: [], total: 0 } : { alerts: [alert], total: 1 })
  await render(widget('monitor'))
  expect(host.textContent).toContain('暂无触发记录')
  expect(host.querySelector('h2')?.textContent).toContain(market === 'hk' ? '港股' : '美股')
  expect(host.querySelector('h2')?.textContent).not.toContain('A股')
  expect(host.textContent).not.toContain('A股触发样例')
  expect(api.alertsList).toHaveBeenCalledWith({ days: 7, limit: 10, market })
  expect(widgetLabel('monitor', market)).toContain(market === 'hk' ? '港股' : '美股')
  expect(widgetDef('monitor')?.id).toBe('monitor')
})

it('A股监控卡继续读取触发记录', async () => {
  ctx.data.market = 'cn'
  await render(widget('monitor'))
  expect(api.alertsList).toHaveBeenCalledWith({ days: 7, limit: 10, market: 'cn' })
  expect(host.querySelector('h2')?.textContent).toBe('监控中心')
})
