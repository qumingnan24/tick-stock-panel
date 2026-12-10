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
import { api, type DataStatus } from '@/lib/api'
import { MarketProvider, type Market } from '@/lib/market'
import { storage } from '@/lib/storage'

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
  pipelineRunMarket: vi.fn(async () => ({ job_id: 'us-test', reused: false })),
  quoteStatus: vi.fn(async () => ({})),
  quoteInterval: vi.fn(async () => ({ interval: 5 })),
} }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/EndpointTestDialog', () => ({ EndpointTestDialog: () => null }))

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
