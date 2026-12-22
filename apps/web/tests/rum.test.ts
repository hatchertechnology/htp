import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatMs, formatRate, loadRum, rumPath, rumRange, rumPeriod, rumShape, vitalRating } from '../shared/utils/rum'

afterEach(() => { vi.useRealTimers() })

describe('loadRum', () => {
  it('is ready only when the API says the data is available', async () => {
    const data = { available: true, enabled: true, views: 3 }
    expect(await loadRum(async () => data, '/x')).toEqual({ kind: 'ready', data })
  })

  it.each(['not_configured', 'disabled', 'unavailable'])('hides the pane when the reason is %s', async reason => {
    expect(await loadRum(async () => ({ available: false, reason }), '/x')).toEqual({ kind: 'hidden' })
  })

  it('hides the pane on any failure, without throwing', async () => {
    expect(await loadRum(async () => { throw Object.assign(new Error('boom'), { statusCode: 500 }) }, '/x')).toEqual({ kind: 'hidden' })
    expect(await loadRum(() => Promise.reject(new TypeError('Failed to fetch')), '/x')).toEqual({ kind: 'hidden' })
    for (const odd of [null, undefined, 'text', 7, [], { available: 'true' }, { views: 3 }]) {
      expect(await loadRum(async () => odd, '/x')).toEqual({ kind: 'hidden' })
    }
  })

  it('hides the pane when there is no answer within four seconds', async () => {
    vi.useFakeTimers()
    const aborted: boolean[] = []
    const pending = loadRum((_path, signal) => new Promise(() => { signal.addEventListener('abort', () => aborted.push(true)) }), '/x')
    await vi.advanceTimersByTimeAsync(3999)
    let settled = false
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual({ kind: 'hidden' })
    expect(aborted).toEqual([true])
  })

  it('passes the path through and honours a shorter limit', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    const pending = loadRum(path => { seen.push(path); return new Promise(() => {}) }, '/api/websites/a/rum/summary', { timeoutMs: 10 })
    await vi.advanceTimersByTimeAsync(10)
    expect(await pending).toEqual({ kind: 'hidden' })
    expect(seen).toEqual(['/api/websites/a/rum/summary'])
  })
})

describe('vitalRating', () => {
  it.each([
    ['lcp', 2500, 'good'], ['lcp', 2501, 'needs-improvement'], ['lcp', 4000, 'needs-improvement'], ['lcp', 4001, 'poor'],
    ['inp', 200, 'good'], ['inp', 201, 'needs-improvement'], ['inp', 500, 'needs-improvement'], ['inp', 501, 'poor'],
    ['cls', 0.1, 'good'], ['cls', 0.11, 'needs-improvement'], ['cls', 0.25, 'needs-improvement'], ['cls', 0.26, 'poor'],
    ['fcp', 1800, 'good'], ['fcp', 1801, 'needs-improvement'], ['fcp', 3000, 'needs-improvement'], ['fcp', 3001, 'poor'],
    ['ttfb', 800, 'good'], ['ttfb', 801, 'needs-improvement'], ['ttfb', 1800, 'needs-improvement'], ['ttfb', 1801, 'poor'],
  ] as const)('%s %d is %s', (metric, value, rating) => {
    expect(vitalRating(metric, value)).toBe(rating)
  })
})

describe('rumRange', () => {
  it('covers whole UTC days, end inclusive', () => {
    expect(rumRange('2026-12-01', '2026-12-07')).toEqual({ from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' })
  })
  it('keeps the newest 31 days of a longer selection', () => {
    expect(rumRange('2026-09-01', '2026-12-07')).toEqual({ from: '2026-11-07T00:00:00Z', to: '2026-12-08T00:00:00Z' })
  })
  it('is null for anything that is not an ordered pair of dates', () => {
    for (const [start, end] of [['', ''], ['2026-12-07', '2026-12-01'], ['yesterday', '2026-12-01'], ['2026-13-01', '2026-13-02'], ['2026-12-01T00:00:00Z', '2026-12-02']]) {
      expect(rumRange(start!, end!)).toBeNull()
    }
  })
})

describe('rumPath', () => {
  const id = '7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e'
  it('builds the data routes with an encoded range', () => {
    expect(rumPath(id, 'summary', { from: '2026-12-01T00:00:00Z', to: '2026-12-08T00:00:00Z' }))
      .toBe(`/api/websites/${id}/rum/summary?from=2026-12-01T00%3A00%3A00Z&to=2026-12-08T00%3A00%3A00Z`)
  })
  it('builds the settings route', () => {
    expect(rumPath(id)).toBe(`/api/websites/${id}/rum`)
  })
})

describe('formatting', () => {
  it('shows milliseconds under a second and seconds above', () => {
    expect(formatMs(140)).toBe('140 ms')
    expect(formatMs(999.6)).toBe('1.0 s')
    expect(formatMs(2140)).toBe('2.1 s')
    expect(formatMs(null)).toBe('—')
    expect(formatMs(undefined)).toBe('—')
  })
  it('shows a completion rate as a whole percentage, or a dash', () => {
    expect(formatRate(0.4146)).toBe('41%')
    expect(formatRate(1.5)).toBe('150%')
    expect(formatRate(null)).toBe('—')
  })
})

describe('answers with the wrong shape', () => {
  const summary = { available: true, views: 1, sessions: 1, errors: 0, vitals: { lcp_ms: null, inp_ms: 1, cls: 0, fcp_ms: null, ttfb_ms: 2 }, daily: [{ date: '2026-12-01', views: 1, lcp_ms: null }] }
  it('accepts what the API documents', () => {
    expect(rumShape.summary(summary)).toBe(true)
    expect(rumShape.pages({ available: true, pages: [{ path: null, views: 2, lcp_ms: 1, inp_ms: null, cls: null }] })).toBe(true)
    expect(rumShape.forms({ available: true, forms: [{ form: 'a', path: '/', started: 1, submitted: 0, rate: 0 }] })).toBe(true)
    expect(rumShape.errors({ available: true, groups: [{ message: 'm', count: 1, pages: 1, last_seen: null }], recent: [] })).toBe(true)
  })
  it('refuses a partial or mistyped body', () => {
    for (const bad of [{ available: true }, { ...summary, views: '1' }, { ...summary, vitals: null }, { ...summary, daily: {} }, { ...summary, daily: [{ date: 1, views: 1 }] }, { ...summary, vitals: { ...summary.vitals, cls: 'x' } }]) {
      expect(rumShape.summary(bad)).toBe(false)
    }
    expect(rumShape.pages({ available: true, pages: [{ views: 'many' }] })).toBe(false)
    expect(rumShape.pages({ available: true })).toBe(false)
    expect(rumShape.forms({ available: true, forms: [null] })).toBe(false)
    expect(rumShape.errors({ available: true, groups: [] })).toBe(false)
    expect(rumShape.errors({ available: true, groups: [{ message: 1, count: 1, pages: 1 }], recent: [] })).toBe(false)
  })
  it('hides the pane rather than render a body that fails the check', async () => {
    expect(await loadRum(async () => ({ available: true }), '/x', { valid: rumShape.summary })).toEqual({ kind: 'hidden' })
    expect(await loadRum(async () => summary, '/x', { valid: rumShape.summary })).toEqual({ kind: 'ready', data: summary })
  })
})

describe('rumPeriod', () => {
  it('names the days actually asked for', () => {
    expect(rumPeriod('2026-12-01', '2026-12-07')).toBe('2026-12-01 to 2026-12-07 UTC')
  })
  it('says so when a longer selection was cut', () => {
    expect(rumPeriod('2026-09-01', '2026-12-07')).toBe('2026-11-07 to 2026-12-07 UTC (newest 31 days)')
  })
})
