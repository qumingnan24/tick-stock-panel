// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, expect, it, vi } from 'vitest'
import { MarketProvider, useMarket } from '@/lib/market'
import { Indices } from './Indices'

const fixtures = vi.hoisted(() => ({ minute: vi.fn(async () => ({ rows: [] })) }))
vi.mock('@/lib/api', () => ({
  api: {
    indexQuotes: async () => ({ rows: [], count: 0 }),
    indexDaily: async (symbol: string) => ({ symbol, rows: [] }),
    indexMinute: fixtures.minute,
    indicesMarketList: async (market: string) => ({
      results: [{ symbol: market === 'hk' ? 'HSI' : 'SPX', name: market === 'hk' ? '恒生指数' : '标普500' }],
    }),
    indicesMarketQuotes: async () => ({ rows: [], count: 0 }),
    indicesMarketDaily: async (market: string, symbol: string) => ({
      symbol, index_info: { symbol },
      rows: [{ date: '2026-11-03', open: 10, high: 12, low: 9, close: market === 'hk' ? 11 : 12, volume: 1 }],
    }),
    syncIndexDaily: async () => ({}),
    indicesMarketSync: async () => ({}),
  },
}))
vi.mock('@/lib/useSharedQueries', () => ({
  useCapabilities: () => ({ data: { capabilities: { 'kline.minute.batch': true } } }),
}))
vi.mock('@/components/charts/LightweightDaily', () => ({
  LightweightDaily: ({ data }: { data: { close: number }[] }) => <div data-testid="daily">{data.map(row => row.close).join(',')}</div>,
}))
vi.mock('@/components/charts/LightweightIntraday', () => ({
  LightweightIntraday: () => <div data-testid="minute" />,
}))

function Harness() {
  const { setMarket } = useMarket()
  return <><button onClick={() => setMarket('hk')}>选择港股</button><button onClick={() => setMarket('us')}>选择美股</button><Indices /></>
}

let root: Root | undefined
let host: HTMLDivElement | undefined
let client: QueryClient | undefined

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  client?.clear()
  host?.remove()
  localStorage.clear()
  fixtures.minute.mockClear()
})

it('switches index list and daily cache across markets without requesting foreign minute bars', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  await act(async () => {
    root?.render(<QueryClientProvider client={client!}><MemoryRouter><MarketProvider><Harness /></MarketProvider></MemoryRouter></QueryClientProvider>)
  })
  const switchTo = async (label: string) => {
    const button = Array.from(host!.querySelectorAll('button')).find(item => item.textContent === label)!
    await act(async () => {
      button.click()
      await new Promise(resolve => setTimeout(resolve, 30))
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    for (let attempt = 0; attempt < 20 && !host!.querySelector('[data-testid="daily"]'); attempt++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    }
  }
  await switchTo('选择港股')
  expect(host.textContent).toContain('恒生指数')
  expect(host.querySelector('[data-testid="daily"]')?.textContent).toBe('11')
  await switchTo('选择美股')
  expect(host.textContent).toContain('标普500')
  expect(host.textContent).not.toContain('恒生指数')
  expect(host.querySelector('[data-testid="daily"]')?.textContent).toBe('12')
  expect(fixtures.minute).not.toHaveBeenCalled()
})
