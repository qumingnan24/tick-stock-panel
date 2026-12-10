// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Dashboard } from './Dashboard'
import { api, type DataStatus, type OverviewMarket } from '@/lib/api'
import { MarketProvider, useMarket } from '@/lib/market'
import { storage } from '@/lib/storage'

vi.mock('@/lib/api', () => ({ api: {
  dataStatus: vi.fn(),
  overviewMarket: vi.fn(async () => ({ emotion: { score: 50, label: '中性' } })),
  dataSources: vi.fn(async () => ({})),
  settings: vi.fn(async () => ({ onboarding_completed: true })),
  preferences: vi.fn(async () => ({})),
  capabilities: vi.fn(async () => ({ capabilities: {} })),
  capabilityMatrix: vi.fn(async () => ({ capabilities: [] })),
  pipelineJobs: vi.fn(async () => ({ active_id: null })),
  pipelineJob: vi.fn(async () => ({ id: 'hk-job', status: 'pending', progress: 0 })),
  pipelineRun: vi.fn(),
  pipelineRunMarket: vi.fn(async () => ({ job_id: 'hk-job', reused: false })),
  indicesMarketQuotes: vi.fn(async () => ({ rows: [], count: 0 })),
} }))
vi.mock('@/components/dashboard/useDashboardLayout', () => ({
  useDashboardLayout: () => ({ items: [], setItems: () => {} }),
}))
vi.mock('@/components/dashboard/DashboardGrid', () => ({
  DashboardGrid: ({ ctx }: { ctx: { score: number | null } }) => <div data-testid="score">{ctx.score ?? '未知'}</div>,
}))
vi.mock('@/extensions/registry', () => ({ getFrontendExtensionRoutes: () => [] }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))
vi.mock('@/components/AdjFactorSyncGate', () => ({
  useAdjFactorSyncGate: () => ({ guard: (run: () => void) => run(), dialog: null }),
}))
vi.mock('@/components/DatePicker', () => ({
  DatePicker: ({ value, onChange, min, max }: { value: string; onChange: (date: string) => void; min?: string; max?: string }) =>
    <button data-testid="date" data-min={min} data-max={max} onClick={() => onChange('2026-11-18')}>{value}</button>,
}))

function MarketSwitch() {
  const { setMarket } = useMarket()
  return <><button data-market="hk" onClick={() => setMarket('hk')}>切换港股</button><button data-market="cn" onClick={() => setMarket('cn')}>切换A股</button></>
}

let host: HTMLDivElement
let root: Root
let client: QueryClient

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  vi.useFakeTimers()
  vi.clearAllMocks()
  vi.mocked(api.overviewMarket).mockReset().mockResolvedValue({ emotion: { score: 50, label: '中性' } } as OverviewMarket)
  sessionStorage.clear()
  localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
  vi.useRealTimers()
})

const busy = { indicators_ready: true, stats_pending: true, daily: null, enriched: null } as DataStatus

async function render() {
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><MarketProvider><MarketSwitch /><Dashboard /></MarketProvider></QueryClientProvider></MemoryRouter>,
  ))
  await tick(1)
}

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

it('同步/修复期不弹获取数据, 完成后自动重查并停止轮询', async () => {
  vi.mocked(api.dataStatus).mockResolvedValueOnce(busy).mockResolvedValue({
    ...busy, stats_pending: false, daily: { trading_days: 240 },
  } as DataStatus)
  await render()
  expect(host.textContent).not.toContain('立即获取数据')
  expect(sessionStorage.getItem('tf_welcome_shown')).toBeNull()

  await tick(5_001)
  expect(api.dataStatus).toHaveBeenCalledTimes(2)
  expect(host.textContent).not.toContain('立即获取数据')
  expect(sessionStorage.getItem('tf_welcome_shown')).toBeNull()
  await tick(10_000)
  expect(api.dataStatus).toHaveBeenCalledTimes(2)
})

it('等统计可用后才为真正无数据的新用户弹出引导', async () => {
  vi.mocked(api.dataStatus).mockResolvedValueOnce(busy).mockResolvedValue({
    ...busy, stats_pending: false,
  })
  await render()
  expect(sessionStorage.getItem('tf_welcome_shown')).toBeNull()
  await tick(5_001)
  expect(host.textContent).toContain('立即获取数据')
  expect(host.textContent).toContain('欢迎首次使用')
  expect(sessionStorage.getItem('tf_welcome_shown')).toBe('1')
})

it('港股单股覆盖明确提示且不把空情绪回退为50', async () => {
  storage.globalMarket.set('hk')
  vi.mocked(api.overviewMarket).mockResolvedValueOnce({
    market: 'hk', as_of: '2026-12-04', emotion: { score: null, label: '覆盖不足' },
    coverage: { expected: 5673, covered: 1, observed: 1, status: 'partial', pct: 1 / 5673 * 100, latest_date: '2026-12-04' },
  } as OverviewMarket)
  await render()
  expect(host.textContent).toContain('本地日K仅覆盖1/5673只')
  expect(host.textContent).toContain('不能代表整个港股市场')
  expect(host.querySelector('[data-testid="score"]')?.textContent).toBe('未知')
  expect(api.indicesMarketQuotes).toHaveBeenCalledWith('hk')
})

it('旧后端港股缺少覆盖契约时不继续展示单股市场评分', async () => {
  storage.globalMarket.set('hk')
  vi.mocked(api.overviewMarket).mockResolvedValueOnce({
    market: 'hk', as_of: '2026-12-04', emotion: { score: 74, label: '强势' },
  } as OverviewMarket)
  await render()
  expect(host.textContent).toContain('覆盖范围未知')
  expect(host.querySelector('[data-testid="score"]')?.textContent).toBe('未知')
  expect(host.textContent).not.toContain('强势 · 74')
})

it('切换市场重置历史日期，港股不使用A股日期边界', async () => {
  vi.mocked(api.dataStatus).mockResolvedValue({
    indicators_ready: true, enriched: { trading_days: 240, earliest_date: '2026-01-01', latest_date: '2026-12-06' },
  } as DataStatus)
  vi.mocked(api.overviewMarket).mockImplementation(async (day, market) => ({
    market, as_of: day ?? (market === 'hk' ? '2026-12-04' : '2026-12-06'),
    emotion: { score: null, label: '覆盖不足' },
    coverage: { expected: 4, covered: 1, observed: 1, status: 'partial', pct: 25, latest_date: '2026-12-04' },
  } as OverviewMarket))
  await render()
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="date"]')!.click())
  await tick(1)
  expect(api.overviewMarket).toHaveBeenCalledWith('2026-11-18', 'cn')
  await act(async () => host.querySelector<HTMLButtonElement>('[data-market="hk"]')!.click())
  await tick(1)
  expect(api.overviewMarket).toHaveBeenCalledWith(undefined, 'hk')
  expect(api.overviewMarket).not.toHaveBeenCalledWith('2026-11-18', 'hk')
  expect(host.querySelector('[data-testid="date"]')?.getAttribute('data-min')).toBeNull()
  expect(host.querySelector('[data-testid="date"]')?.getAttribute('data-max')).toBe('2026-12-04')
  await act(async () => host.querySelector<HTMLButtonElement>('[data-market="cn"]')!.click())
  await tick(1)
  expect(host.querySelector('[data-testid="date"]')?.textContent).toBe('2026-12-06')
})

it('港股无数据引导按当前市场同步，不建议用fuyao补港股', async () => {
  storage.globalMarket.set('hk')
  sessionStorage.setItem('tf_welcome_shown', '1')
  vi.mocked(api.overviewMarket).mockResolvedValueOnce({
    market: 'hk', as_of: null, emotion: { score: null, label: '覆盖不足' },
  } as OverviewMarket)
  await render()
  expect(host.textContent).toContain('拉取港股日K')
  expect(host.textContent).not.toMatch(/全 A 股|5500|配置 fuyao/)
  const fetchButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('立即获取数据'))!
  await act(async () => fetchButton.click())
  await tick(1)
  expect(api.pipelineRunMarket).toHaveBeenCalledWith('hk')
  expect(api.pipelineRun).not.toHaveBeenCalled()
})

it.each(['hk', 'us'] as const)('%s目录覆盖不完整时允许明确标记的样本雷达', async market => {
  storage.globalMarket.set(market)
  vi.mocked(api.overviewMarket).mockResolvedValueOnce({
    market, as_of: '2026-12-04',
    coverage: { expected: 100, covered: 80, observed: 80, status: 'partial', pct: 80, latest_date: '2026-12-04' },
    emotion: { score: null, label: '样本震荡', scope: 'sample', sample_score: 63, sample_size: 70 },
    radar: [{ key: 'profit', label: '赚钱', value: 60 }, { key: 'money', label: '量能', value: 60 },
      { key: 'momentum', label: '动量', value: 60 }, { key: 'resilience', label: '抗跌', value: 72 }],
  } as OverviewMarket)
  await render()
  expect(host.querySelector('[data-testid="score"]')?.textContent).toBe('63')
  expect(host.textContent).toContain('样本震荡')
  expect(host.textContent).toContain('70只有效日K')
})
