// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { MarketProvider, useMarket, type Market } from '@/lib/market'
import { storage } from '@/lib/storage'
import { markSeen } from '@/lib/monitorBadge'
import { Monitor } from './Page'

vi.mock('@/lib/api', () => ({ api: {
  alertsList: vi.fn(async () => ({ alerts: [], total: 0 })),
  monitorRulesList: vi.fn(async () => ({ rules: [] })),
  monitorRuleOptions: vi.fn(async () => ({ threshold_fields: [] })),
  watchlistGroups: vi.fn(async () => ({ groups: [] })),
  watchlistList: vi.fn(async () => ({ symbols: [] })),
  instrumentNames: vi.fn(async () => ({})),
  extDataSchemaAll: vi.fn(async () => ({})),
  alertsClear: vi.fn(), monitorRuleDelete: vi.fn(),
} }))
vi.mock('@/lib/useSharedQueries', () => ({
  usePreferences: () => ({ data: {} }),
  useQuoteStatus: () => ({ data: { is_trading_hours: true } }),
}))
vi.mock('@/lib/useCustomSignalNames', () => ({ useCustomSignalNames: () => ({}) }))
vi.mock('@/lib/monitorBadge', () => ({
  markSeen: vi.fn(), resetBadge: vi.fn(), leaveMonitorPage: vi.fn(),
}))
vi.mock('@/components/monitor/RuleEditor', () => ({ RuleEditor: () => <div data-testid="editor">规则编辑器</div> }))
vi.mock('@/components/StockPreviewDialog', () => ({ StockPreviewDialog: () => null }))
vi.mock('@/components/DimensionMembersDialog', () => ({ DimensionMembersDialog: () => null }))

let host: HTMLDivElement
let root: Root
let client: QueryClient

function MarketSwitch() {
  const { setMarket } = useMarket()
  return (
    <>
      <button data-market="cn" onClick={() => setMarket('cn')}>选择A股</button>
      <button data-market="us" onClick={() => setMarket('us')}>选择美股</button>
    </>
  )
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  localStorage.clear()
  vi.clearAllMocks()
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
    <MemoryRouter initialEntries={['/monitor?new=abnormal']}>
      <QueryClientProvider client={client}><MarketProvider><MarketSwitch /><Monitor /></MarketProvider></QueryClientProvider>
    </MemoryRouter>,
  ))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
}

it.each(['hk', 'us'] as const)('%s监控页面只加载本市场规则、记录并清零本市场未读', async market => {
  await render(market)
  const label = market === 'hk' ? '港股' : '美股'
  expect(host.textContent).toContain(`监控中心 · ${label}`)
  expect(host.textContent).toContain('实时价格与涨跌幅规则')
  expect(api.alertsList).toHaveBeenCalledWith(expect.objectContaining({ market }))
  expect(api.monitorRulesList).toHaveBeenCalledWith(market)
  expect(api.monitorRuleOptions).toHaveBeenCalledWith(market)
  expect(markSeen).toHaveBeenCalled()
  expect(host.querySelector('[data-testid="editor"]')).toBeNull()
})

it('切回A股恢复原监控页，再切美股不显示缓存的A股页面', async () => {
  await render('cn')
  expect(api.alertsList).toHaveBeenCalled()
  expect(markSeen).toHaveBeenCalledTimes(1)
  await act(async () => host.querySelector<HTMLButtonElement>('[data-market="us"]')!.click())
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
  expect(host.textContent).toContain('监控中心 · 美股')
  expect(host.textContent).not.toContain('实时信号与规则管理')
  expect(host.querySelector('[data-testid="editor"]')).toBeNull()
  expect(markSeen).toHaveBeenCalledTimes(2)
  expect(api.alertsList).toHaveBeenLastCalledWith(expect.objectContaining({ market: 'us' }))
  expect(api.alertsClear).not.toHaveBeenCalled()
  expect(api.monitorRuleDelete).not.toHaveBeenCalled()
})
