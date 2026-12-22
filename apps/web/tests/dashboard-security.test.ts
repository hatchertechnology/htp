import { describe, expect, it } from 'vitest'
import { metric, validDateRange } from '../shared/utils/analytics'

describe('Analytics display', () => {
  it('reads aggregate values by header name, not by summing daily users', () => {
    const report = { metricHeaders: [{ name: 'sessions' }, { name: 'activeUsers' }], rows: [{ metricValues: [{ value: '20' }, { value: '8' }] }] }
    expect(metric(report, 'activeUsers')).toBe(8)
    expect(metric(report, 'sessions')).toBe(20)
    expect(metric(report, 'missing')).toBe(0)
    expect(metric({ metricHeaders: [{ name: 'sessions' }], rows: [{ metricValues: [{ value: 'NaN' }] }] }, 'sessions')).toBe(0)
  })
  it('accepts real ordered dates and caps the range', () => {
    expect(validDateRange('2026-10-01', '2026-10-27')).toBe(true)
    expect(validDateRange('2026-02-30', '2026-10-27')).toBe(false)
    expect(validDateRange('2026-99-99', '2026-10-27')).toBe(false)
    expect(validDateRange('2026-10-27', '2026-10-01')).toBe(false)
    expect(validDateRange('2025-01-01', '2026-10-27')).toBe(false)
  })
})
