// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { PipelineJob } from '@/lib/api'
import { ActiveJobCard } from './ActiveJobCard'
import { HistoryRow } from './SectionTitle'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

function job(result: PipelineJob['result']): PipelineJob {
  return {
    id: 'us-sync', status: 'succeeded', stage: 'done', progress: 100, stage_pct: 100,
    log: [], started_at: null, finished_at: null, duration_s: 10, result, error: null,
  }
}

it('美股部分同步显示覆盖、隔离标的和警告，不只显示完成', async () => {
  const partial = job({
    market: 'us', universe: 3, received_symbols: 2, missing_symbols: 1,
    rejected_symbols: 1, rejected_rows: 1, daily_rows: 600, enriched_rows: 600,
    latest_received_date: '2026-12-04', latest_published_date: '2026-12-03',
    warnings: ['BROKEN.US 2026-12-04 最高价异常，已隔离'],
  })
  await act(async () => root.render(<ActiveJobCard job={partial} />))
  expect(host.textContent).toContain('部分完成')
  expect(host.textContent).toContain('美股')
  expect(host.textContent).toContain('2/3只')
  expect(host.textContent).toContain('异常隔离')
  expect(host.textContent).toContain('原价截至2026-12-04')
  expect(host.textContent).toContain('指标发布至2026-12-03')
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('BROKEN.US')
})

it('同步历史保留市场、覆盖和警告提示，便于再次查看', async () => {
  const partial = job({
    market: 'us', universe: 3, received_symbols: 2, missing_symbols: 1,
    daily_rows: 600, enriched_rows: 600, warnings: ['来源缺少一只标的'],
  })
  await act(async () => root.render(<HistoryRow job={partial} onClick={() => {}} />))
  expect(host.textContent).toContain('美股')
  expect(host.textContent).toContain('覆盖 2/3只')
  expect(host.textContent).toContain('部分完成')
  expect(host.textContent).toContain('1条警告')
})

it('仅同步港股指数时，任务和历史只展示指数写入结果', async () => {
  const indexOnly = job({ market: 'hk', index_daily_rows: 48 })
  await act(async () => root.render(<ActiveJobCard job={indexOnly} />))
  expect(host.textContent).toContain('指数日K48 行')
  expect(host.textContent).not.toMatch(/原价日K|指标日K/)
  await act(async () => root.render(<HistoryRow job={indexOnly} onClick={() => {}} />))
  expect(host.textContent).toContain('港股 · 指数日K 48行')
})

it('旧版A股任务仍按原字段展示，不新增虚假的市场覆盖', async () => {
  await act(async () => root.render(<ActiveJobCard job={job({ daily_days: 240, enriched_days: 500 })} />))
  expect(host.textContent).toContain('240 天')
  expect(host.textContent).not.toContain('部分完成')
  expect(host.textContent).not.toMatch(/有效覆盖|undefined|NaN/)
})

it('前复权拉取显示独立阶段，校验错误仍显示原始原因', async () => {
  const running = { ...job(null), status: 'running', stage: 'sync_forward', progress: 75 } as PipelineJob
  await act(async () => root.render(<ActiveJobCard job={running} />))
  expect(host.textContent).toContain('前复权日K')
  await act(async () => root.render(<ActiveJobCard job={{ ...running, status: 'failed', error: 'AAPL.US 成交量为负，未发布' }} />))
  expect(host.textContent).toContain('AAPL.US 成交量为负')
})
