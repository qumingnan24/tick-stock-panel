// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, type AbnormalIntradayPayload } from '@/lib/api'
import { MarketProvider, useMarket, type Market } from '@/lib/market'
import { storage } from '@/lib/storage'
import { QK } from '@/lib/queryKeys'
import { AbnormalMoves } from './Page'

vi.mock('@/lib/api', () => ({ api: {
  abnormalIntraday: vi.fn(),
  abnormalOverview: vi.fn(),
  auctionBenchmark: vi.fn(),
  quoteStatus: vi.fn(async () => ({ running: true, is_trading_hours: true })),
} }))
vi.mock('@/components/StockPreviewDialog', () => ({
  StockPreviewDialog: ({ symbol }: { symbol?: string }) => <div data-testid="preview">{symbol}</div>,
}))

let host: HTMLDivElement
let root: Root
let client: QueryClient

function MarketSwitch() {
  const { setMarket } = useMarket()
  return <><button data-market="hk" onClick={() => setMarket('hk')}>选择港股</button><button data-market="us" onClick={() => setMarket('us')}>选择美股</button></>
}

function payload(market: string): AbnormalIntradayPayload {
  return {
    market: market as Market, basis: 'daily', cache_date: '2026-12-04', sample_count: 1,
    supported_signals: ['new_high', 'new_low', 'volume_surge'], missing_signals: [],
    notice: '当前为本地日K量价观察，不是盘中实时或全市场快照。',
    counts: { new_high: 1 },
    rows: [{
      symbol: market === 'hk' ? '87001.HK' : 'FSLR.US', name: 'First Solar',
      close: 10, change_pct: .035, turnover_rate: null, consecutive_limit_ups: 4,
      signals: ['new_high'],
    }],
  }
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  vi.clearAllMocks()
  vi.mocked(api.abnormalIntraday).mockReset().mockImplementation(async (_limit, market) => payload(market ?? 'cn'))
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  host.remove()
})

async function render(market: Market) {
  storage.globalMarket.set(market)
  await act(async () => root.render(
    <MemoryRouter><QueryClientProvider client={client}><MarketProvider><MarketSwitch /><AbnormalMoves /></MarketProvider></QueryClientProvider></MemoryRouter>,
  ))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
}

async function click(text: string) {
  const button = [...host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes(text))!
  expect(button).toBeDefined()
  await act(async () => button.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
}

it.each(['hk', 'us'] as const)('%s读取当前市场量价异动，不展示A股专属筛选和连板', async market => {
  await render(market)
  expect(api.abnormalIntraday).toHaveBeenCalledWith(500, market)
  expect(api.quoteStatus).toHaveBeenCalledWith(market)
  expect(host.textContent).toContain(market === 'hk' ? '87001.HK' : 'FSLR.US')
  expect(host.textContent).toContain('First Solar')
  expect(host.textContent).toContain('量价异动')
  expect(host.textContent).toContain('日线收盘')
  expect(host.textContent).toContain('不是盘中实时')
  expect(host.textContent).not.toMatch(/过滤ST|主板|创业板|科创板|4连板|炸板|翘板/)
  expect(host.querySelector('a[href="/monitor"]')).toBeNull()
  expect(client.getQueryData(QK.abnormalIntraday(500, market))).toBeDefined()
  expect(client.getQueryData(QK.abnormalIntraday(500))).toBeUndefined()
})

it('港股竞价及监管偏移明确不支持，不请求A股接口', async () => {
  await render('hk')
  await click('竞价异动')
  expect(host.textContent).toContain('暂不支持')
  expect(api.auctionBenchmark).not.toHaveBeenCalled()
  await click('偏移异动')
  expect(host.textContent).toContain('暂不支持')
  expect(host.textContent).toContain('A股监管')
  expect(api.abnormalOverview).not.toHaveBeenCalled()
})

it('切换市场清理弹窗和局部筛选，不混用之前的缓存', async () => {
  await render('hk')
  await click('87001.HK')
  expect(host.querySelector('[data-testid="preview"]')?.textContent).toBe('87001.HK')
  await click('60日新低')
  expect(host.querySelector('tbody')?.textContent).not.toContain('87001.HK')
  await click('选择美股')
  expect(host.querySelector('[data-testid="preview"]')).toBeNull()
  expect(host.textContent).toContain('FSLR.US')
  expect(host.textContent).not.toContain('87001.HK')
  expect(api.abnormalIntraday).toHaveBeenCalledWith(500, 'us')
})

it('旧后端没有市场标记时拒绝展示A股结果，提示重启', async () => {
  vi.mocked(api.abnormalIntraday).mockResolvedValue({
    rows: [{ symbol: '600000.SH', signals: ['limit_up'] }], counts: { limit_up: 1 },
  })
  await render('us')
  expect(host.textContent).toContain('重启后端')
  expect(host.textContent).not.toContain('600000.SH')
})

it('信号字段缺失显示不支持原因，而不是假装完整统计为零', async () => {
  vi.mocked(api.abnormalIntraday).mockResolvedValue({
    market: 'us', basis: 'daily', sample_count: 1, supported_signals: [],
    missing_signals: ['new_high', 'new_low', 'volume_surge'], rows: [], counts: {},
    notice: '缺少可用量价信号，请检查信号定义和日K数据。',
  })
  await render('us')
  expect(host.textContent).toContain('缺少可用量价信号')
  expect(host.textContent).toContain('当前未提供')
  expect([...host.querySelectorAll('button')].some(button => button.textContent?.includes('60日新高'))).toBe(false)
})

it('A股保留原盘中信号和告警入口', async () => {
  await render('cn')
  expect(host.textContent).toContain('盘中异动')
  expect(host.textContent).toContain('过滤ST')
  expect(host.querySelector('a[href="/monitor"]')).not.toBeNull()
  expect(client.getQueryData(QK.abnormalIntraday(500))).toBeDefined()
})
