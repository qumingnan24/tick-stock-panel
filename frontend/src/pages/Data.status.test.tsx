// @vitest-environment jsdom
// 回归: busy 降级期间 storage 为 null 时数据页整页崩溃
// (用户反馈桌面客户端 "Unexpected Application Error! Cannot read properties of
//  null (reading 'total_size_mb')" — 后端 /api/data/status 在预热/同步/修复期间
//  返回 storage=null, 前端 s.storage.xxx 未判空直接抛 TypeError)。
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Data } from './Data'
import { api, type CapabilityMatrix, type CapabilityRoute, type DataStatus } from '@/lib/api'
import { MarketProvider, type Market } from '@/lib/market'
import { storage } from '@/lib/storage'
import { QK } from '@/lib/queryKeys'
import { SettingsDataSourcesPanel } from './settings/DataSources'

vi.mock('@/lib/api', () => ({ api: {
  dataStatus: vi.fn(),
  regimeCoverage: vi.fn(async () => ({ rows: 0, earliest_date: null, latest_date: null })),
  pipelineJobs: vi.fn(async () => ({ active_id: null, jobs: [] })),
  pipelineJob: vi.fn(async () => null),
  extDataList: vi.fn(async () => ({ items: [] })),
  dataSources: vi.fn(async () => []),
  settings: vi.fn(async () => ({ onboarding_completed: true, mode: 'api_key', has_tickflow_key: true })),
  preferences: vi.fn(async () => ({})),
  capabilities: vi.fn(async () => ({ capabilities: {} })),
  capabilityMatrix: vi.fn(async () => ({ capabilities: [] })),
  marketCapabilityMatrix: vi.fn(),
  updateMarketDataProviders: vi.fn(),
  updateDataProviders: vi.fn(),
  updatePipelinePullTypes: vi.fn(),
  updateMarketPipelinePullTypes: vi.fn(),
  pipelineRunMarket: vi.fn(async () => ({ job_id: 'us-test', reused: false })),
  quoteStatus: vi.fn(async () => ({})),
  quoteInterval: vi.fn(async () => ({ interval: 5 })),
} }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/EndpointTestDialog', () => ({ EndpointTestDialog: () => null }))
vi.mock('@/extensions/ExtensionSlot', () => ({ ExtensionSlot: () => null }))
vi.mock('@/components/Toast', () => ({ toast: vi.fn() }))

let host: HTMLDivElement
let root: Root
let client: QueryClient

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  sessionStorage.clear()
  localStorage.clear()
  vi.clearAllMocks()
  vi.mocked(api.marketCapabilityMatrix).mockResolvedValue({
    market: 'us', capabilities: [{
      id: 'daily', label: '日K', desc: '历史日线', field: 'daily_data_provider',
      default: 'tickflow', current: 'tickflow', current_display: 'TickFlow',
      effective: 'tickflow', effective_display: 'TickFlow', usable: true, tf_available: true,
      tf_tier: 'none', candidates: [{ name: 'tickflow', display: 'TickFlow', kind: 'builtin', available: true, status: 'ok', note: null }],
      pending: [],
    }],
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// busy 降级形态: status 非空但各统计与 storage 均为 null (冷启动缓存未热)
const busyStatus = {
  indicators_ready: false,
  stats_pending: true,
  daily: null,
  enriched: null,
  index_daily: null,
  index_enriched: null,
  etf_daily: null,
  etf_enriched: null,
  minute: null,
  adj_factor: null,
  instruments: null,
  financials: null,
  storage: null,
  next_pipeline_run: null,
  next_instruments_run: null,
  last_pipeline_run: null,
  last_instruments_run: null,
  checked_at: new Date().toISOString(),
} as unknown as DataStatus

async function renderPage(market: Market = 'cn') {
  storage.globalMarket.set(market)
  const errors: unknown[] = []
  const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args) })
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><MarketProvider><Data /></MarketProvider></QueryClientProvider></MemoryRouter>,
  ))
  await act(async () => { await new Promise(r => setTimeout(r, 60)) })
  spy.mockRestore()
  return errors
}

it('storage 为 null 时不崩, 存储卡片降级为占位', async () => {
  const { api } = await import('@/lib/api')
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)

  const errors = await renderPage()
  // 渲染期 TypeError 会被 React 记为 console.error("The above error occurred ...")
  const crashed = errors.some(e => String(e).includes('total_size_mb'))
  expect(crashed).toBe(false)
  expect(host.textContent).toContain('存储')
  expect(host.textContent).toContain('—')  // 总大小降级占位
  // 各 storage 数值区降级显示, 不出现 NaN/undefined
  expect(host.textContent).not.toContain('undefined')
  // busy 期间统计 null = 未知 (非"无数据"): 同步按钮不进首装引导呼吸态
  expect(host.querySelector('.animate-breath-sync')).toBeNull()
})

it('非 busy 的空库 (stats_pending=false + 统计 null) 判为无数据, 显示首装引导', async () => {
  const { api } = await import('@/lib/api')
  // 后端空表返回 null (而非 rows:0) — 曾被误当"未知"导致真空库引导永不出现
  vi.mocked(api.dataStatus).mockResolvedValue({
    ...busyStatus,
    indicators_ready: true,
    stats_pending: false,
  })

  await renderPage()
  expect(host.querySelector('.animate-breath-sync')).not.toBeNull()
})

it('统计后台刷新时每 2 秒重查, 完成后恢复正常轮询间隔', async () => {
  vi.useFakeTimers()
  const { api } = await import('@/lib/api')
  vi.mocked(api.dataStatus).mockClear().mockResolvedValueOnce({
    ...busyStatus, indicators_ready: true,
  }).mockResolvedValue({
    ...busyStatus, indicators_ready: true, stats_pending: false,
  })
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><Data /></QueryClientProvider></MemoryRouter>,
  ))
  await act(async () => { await vi.advanceTimersByTimeAsync(2_002) })
  expect(api.dataStatus).toHaveBeenCalledTimes(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
  expect(api.dataStatus).toHaveBeenCalledTimes(2)
})

async function openScope() {
  const button = [...host.querySelectorAll('button')].find(item => item.textContent === '数据范围')!
  await act(async () => button.click())
  return host.querySelector<HTMLElement>('[role="dialog"]')!
}

it.each([['us', '美股'], ['hk', '港股']] as const)('%s 数据范围只修改本市场，单独同步指数不要求股票日K权限', async (market, label) => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  vi.mocked(api.marketCapabilityMatrix).mockResolvedValue({ market, capabilities: [] })
  const scope = { stock: true, index: false }
  vi.mocked(api.preferences).mockImplementation(async () => ({
    pipeline_pull_index: true, pipeline_pull_etf: true,
    market_pipeline_pull_types: { [market]: { ...scope } },
  } as Awaited<ReturnType<typeof api.preferences>>))
  vi.mocked(api.updateMarketPipelinePullTypes).mockImplementation(async (_selected, next) => {
    Object.assign(scope, next)
    return { ...scope }
  })
  await renderPage(market)
  const dialog = await openScope()
  expect(dialog.textContent).toContain(label)
  expect(dialog.textContent).not.toContain('沪深京')
  const checkbox = (name: string) => dialog.querySelector<HTMLButtonElement>(`[role="checkbox"][aria-label="${name}"]`)!
  expect(checkbox('股票').getAttribute('aria-checked')).toBe('true')
  expect(checkbox('指数').getAttribute('aria-checked')).toBe('false')
  expect(checkbox('ETF').disabled).toBe(true)
  expect(checkbox('股票').disabled).toBe(true)
  await act(async () => checkbox('指数').click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
  expect(api.updateMarketPipelinePullTypes).toHaveBeenCalledWith(market, { stock: true, index: true })
  await act(async () => checkbox('股票').click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
  expect(api.updateMarketPipelinePullTypes).toHaveBeenLastCalledWith(market, { stock: false, index: true })
  expect(api.updatePipelinePullTypes).not.toHaveBeenCalled()
  expect(checkbox('指数').disabled).toBe(true)
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
  const sync = [...host.querySelectorAll('button')].find(item => item.textContent === label + '同步')!
  expect(sync.disabled).toBe(false)
  await act(async () => sync.click())
  expect(api.pipelineRunMarket).toHaveBeenCalledWith(market)
})

it('A 股数据范围保留原有股票、指数、ETF 三个独立开关', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  vi.mocked(api.preferences).mockResolvedValue({ pipeline_pull_etf: false } as Awaited<ReturnType<typeof api.preferences>>)
  await renderPage('cn')
  const dialog = await openScope()
  expect(dialog.textContent).toContain('沪深京')
  const checkboxes = dialog.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')
  expect(checkboxes).toHaveLength(3)
  await act(async () => checkboxes[2].click())
  expect(api.updatePipelinePullTypes).toHaveBeenCalledWith({ pipeline_pull_etf: true })
  expect(api.updateMarketPipelinePullTypes).not.toHaveBeenCalled()
})

it('缺少可用日线路由时阻止美股同步提交', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  vi.mocked(api.marketCapabilityMatrix).mockResolvedValue({ capabilities: [] })
  await renderPage('us')
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '美股同步')!
  expect(host.textContent).not.toContain('后端尚未加载多市场修复')
  expect(button.disabled).toBe(true)
  expect(button.title).toContain('请先配置可用的当前市场日K来源')
  await act(async () => button.click())
  expect(api.pipelineRunMarket).not.toHaveBeenCalled()
})

it('可用的美股日线路由启用同步且数据页实时状态请求美股', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  await renderPage('us')
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '美股同步')!
  expect(button.disabled).toBe(false)
  expect(api.quoteStatus).toHaveBeenCalledWith('us')
  expect(host.textContent).toContain('自动调度（A股）')
  await act(async () => button.click())
  expect(api.pipelineRunMarket).toHaveBeenCalledWith('us')
})

it('美股同步来源标签使用市场路由，而不是A股fuyao偏好', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  vi.mocked(api.preferences).mockResolvedValue({ daily_data_provider: 'fuyao' } as Awaited<ReturnType<typeof api.preferences>>)
  await renderPage('us')
  const source = host.querySelector<HTMLAnchorElement>('a[title="切换数据源"]')!
  expect(source.textContent).toContain('TickFlow')
  expect(source.textContent).not.toContain('fuyao')
})

function usSources(selected: string): CapabilityMatrix {
  const tickflow = { name: 'tickflow', display: 'TickFlow', kind: 'builtin', available: true, status: 'ok' } as const
  const tdx = { name: 'tdxquant', display: 'TdxQuant', kind: 'plugin', available: true, status: 'ok' } as const
  const current = selected === tdx.name ? tdx : tickflow
  const daily: CapabilityRoute = {
    id: 'daily', label: '日K', desc: '', field: 'daily_data_provider', default: 'tickflow',
    current: 'tickflow', current_display: 'TickFlow', effective: 'tickflow', effective_display: 'TickFlow',
    usable: true, tf_available: true, tf_tier: 'none', candidates: [tickflow],
    pending: [{ ...tdx, available: false, note: '不支持所选市场' }],
  }
  return { market: 'us', capabilities: [
    daily,
    { ...daily, field: null, id: 'minute', label: '分钟K', candidates: [tdx], pending: [] },
    { ...daily, id: 'realtime', label: '实时行情', field: 'realtime_data_provider', tf_tier: 'free',
      current: current.name, current_display: current.display, effective: current.name, effective_display: current.display,
      candidates: [tickflow, tdx], pending: [] },
  ] }
}

it.each(['hk', 'us'] as const)('%s 数据源保留分钟和除权标签，区分不可用和不可切换，Key 仍可配置', async market => {
  storage.globalMarket.set(market)
  const [daily, minute] = usSources('tickflow').capabilities
  const provider = minute.candidates[0]
  vi.mocked(api.dataSources).mockResolvedValueOnce({
    builtin: [{ name: 'tickflow', display_name: 'TickFlow', datasets: [] }],
    custom: [], errors: [], config_dir: '', plugins: [{
      name: provider.name, display_name: provider.display, datasets: ['daily', 'minute', 'adj_factor'],
      runtime: 'none', available: true, status: 'ok', description: '', install_hint: '', api_key_env: 'TEST_KEY',
    }],
  })
  vi.mocked(api.marketCapabilityMatrix).mockResolvedValue({
    market, tickflow_tier: 'pro', capabilities: [
      daily,
      { ...minute, tf_tier: 'pro', candidates: [...daily.candidates, provider] },
      { ...daily, id: 'adj_factor', label: '除权因子', field: null, tf_tier: 'starter' },
    ],
  })
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><MarketProvider><SettingsDataSourcesPanel /></MarketProvider></QueryClientProvider></MemoryRouter>,
  ))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  const routing = host.querySelector('section')!
  expect(routing.textContent).toContain('分钟K')
  expect(routing.textContent).toContain('除权因子')
  expect(routing.querySelectorAll('button')).toHaveLength(1)
  const cards = [...host.querySelectorAll('button')].filter(button => button.textContent === '套用')
  expect(cards).toHaveLength(2)
  expect(cards[0].closest('[aria-label="TickFlow 数据源"]')?.textContent).toContain('服务中 1 项能力')
  const plugin = cards[1].closest<HTMLElement>('[aria-label="TdxQuant 数据源"]')!
  expect(plugin.textContent).toContain('日K · 不可用')
  expect(plugin.textContent).toContain('分钟 · 不可切换')
  expect(plugin.textContent).toContain('除权 · 不可用')
  expect(cards[1].disabled).toBe(true)
  await act(async () => cards[1].click())
  expect(api.updateMarketDataProviders).not.toHaveBeenCalled()
  await act(async () => plugin.click())
  await vi.waitFor(() => expect(host.querySelector('input[aria-label="TdxQuant API Key"]')).not.toBeNull())
  const detail = host.querySelector('input[aria-label="TdxQuant API Key"]')!.closest('section')!
  expect(detail.textContent).toContain('分钟 · 不可切换')
  expect(detail.textContent).toContain('除权 · 不可用')
  expect(detail.textContent).not.toContain('服务中')
  const withFactors: CapabilityMatrix = {
    market, capabilities: [
      { ...daily, current: 'other', effective: 'other', current_display: 'Other', effective_display: 'Other' },
      minute,
      { ...daily, id: 'adj_factor', label: '除权因子', field: 'adj_factor_provider', tf_tier: 'starter',
        candidates: [provider], pending: [], tf_available: false, usable: false },
    ],
  }
  await act(async () => { client.setQueryData(QK.capabilityMatrixMarket(market), withFactors) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(plugin.textContent).not.toContain('除权 · 不可用')
  expect(plugin.textContent).toContain('分钟 · 不可切换')
  expect(routing.querySelector('button[title="「除权因子」由 TdxQuant 提供"]')).not.toBeNull()
  expect(cards[1].disabled).toBe(false)
  vi.mocked(api.updateMarketDataProviders).mockResolvedValueOnce(withFactors)
  await act(async () => cards[1].click())
  expect(api.updateMarketDataProviders).toHaveBeenCalledWith(market, { adj_factor_provider: provider.name })
})

it('在美股设置中切换、恢复和套用通达信时仅写美股支持的能力', async () => {
  storage.globalMarket.set('us')
  const domestic = { realtime_data_provider: 'fuyao', daily_data_provider: 'fuyao' }
  client.setQueryData(QK.preferences, domestic)
  vi.mocked(api.dataSources).mockResolvedValueOnce({ builtin: [], custom: [], errors: [], config_dir: '', plugins: [{
    name: 'tdxquant', display_name: 'TdxQuant', datasets: ['realtime', 'daily', 'minute'], runtime: 'python',
    available: true, status: 'ok', description: '', install_hint: '', billing: 'points',
  }] })
  let selected = 'tickflow'
  vi.mocked(api.marketCapabilityMatrix).mockImplementation(async () => usSources(selected))
  vi.mocked(api.updateMarketDataProviders).mockImplementation(async (_market, changes) => {
    selected = changes.realtime_data_provider
    return usSources(selected)
  })
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><MarketProvider><SettingsDataSourcesPanel /></MarketProvider></QueryClientProvider></MemoryRouter>,
  ))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(api.marketCapabilityMatrix).toHaveBeenCalledWith('us')
  expect(api.capabilityMatrix).not.toHaveBeenCalled()
  const choose = host.querySelector<HTMLButtonElement>('button[title="「实时行情」由 TdxQuant 提供"]')
  expect(choose).not.toBeNull()
  expect(host.querySelector('button[title="「日K」由 TdxQuant 提供"]')).toBeNull()
  expect(host.querySelector('button[title="「分钟K」由 TdxQuant 提供"]')).toBeNull()
  await act(async () => choose!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(api.updateMarketDataProviders).toHaveBeenLastCalledWith('us', { realtime_data_provider: 'tdxquant' })
  expect(host.textContent).toContain('服务中 1 项能力')
  const button = (label: string) => [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!
  await act(async () => button('恢复默认').click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  expect(api.updateMarketDataProviders).toHaveBeenLastCalledWith('us', expect.objectContaining({ realtime_data_provider: 'tickflow' }))
  await act(async () => button('套用').click())
  expect(api.updateMarketDataProviders).toHaveBeenLastCalledWith('us', { realtime_data_provider: 'tdxquant' })
  expect(api.updateDataProviders).not.toHaveBeenCalled()
  expect(client.getQueryData(QK.preferences)).toEqual(domestic)
})

it('美股数据页显示实时来源及实际报价延迟，并且日K来源独立', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  vi.mocked(api.marketCapabilityMatrix).mockResolvedValue(usSources('tdxquant'))
  vi.mocked(api.quoteStatus).mockResolvedValueOnce({
    market: 'us', provider: 'tdxquant', running: true, enabled: true, is_trading_hours: true,
    last_fetch_ms: Date.parse('2026-12-15T00:06:05+08:00'), latest_quote_ms: Date.parse('2026-12-14T23:51:01+08:00'),
    interval_s: 60, symbol_count: 2, index_symbol_count: 0, quote_age_ms: 0,
  })
  await renderPage('us')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="美股实时行情数据源"]')?.value).toBe('tdxquant')
  expect(host.querySelector<HTMLSelectElement>('select[aria-label="美股日K数据源"]')?.value).toBe('tickflow')
  expect(host.querySelector('select[aria-label="美股分钟K数据源"]')).toBeNull()
  expect(host.textContent).toContain('行情来源TdxQuant')
  expect(host.textContent).toContain('延迟约 15 分钟')
})

it('数据页切换失败时不覆盖原来源，成功后刷新美股状态且不改 A 股缓存', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue(busyStatus)
  vi.mocked(api.marketCapabilityMatrix).mockResolvedValue(usSources('tickflow'))
  vi.mocked(api.updateMarketDataProviders).mockRejectedValueOnce(new Error('来源不可用')).mockResolvedValueOnce(usSources('tdxquant'))
  await renderPage('us')
  const domestic = client.getQueryData(QK.capabilityMatrix)
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="美股实时行情数据源"]')!
  async function chooseTdx() {
    await act(async () => {
      select.value = 'tdxquant'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
  }
  await chooseTdx()
  expect(select.value).toBe('tickflow')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('来源不可用')
  vi.mocked(api.quoteStatus).mockClear()
  await chooseTdx()
  expect(api.updateMarketDataProviders).toHaveBeenLastCalledWith('us', { realtime_data_provider: 'tdxquant' })
  expect(select.value).toBe('tdxquant')
  expect(api.quoteStatus).toHaveBeenCalledWith('us')
  expect(client.getQueryData(QK.capabilityMatrix)).toBe(domestic)
  expect(api.updateDataProviders).not.toHaveBeenCalled()
})
