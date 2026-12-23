import { describe, expect, it } from 'vitest'
import { isScanStatus, scanMessage, type ScanStatus } from '../shared/utils/site-scans'

const now = new Date('2026-12-22T15:00:00Z')
const idle: ScanStatus = { active: null, last: null, next_automatic_at: null, can_request_at: null, scanner_offline: false }
const active = (state: 'waiting' | 'scanning' | 'paused', over: object = {}, offline = false): ScanStatus => ({
  ...idle, scanner_offline: offline,
  active: { id: 'a', state, reason: 'requested', requested_at: '2026-12-22T14:50:00Z', started_at: state === 'waiting' ? null : '2026-12-22T14:56:00Z', ahead: 0, ...over },
})
const failed = (error: string | null): ScanStatus => ({ ...idle, last: { id: 'l', state: 'failed', finished_at: '2026-12-22T14:00:00Z', error, report_saved: false } })

describe('scanMessage', () => {
  it('describes an active scan', () => {
    expect(scanMessage(active('scanning'), now)).toBe('Scanning now. Started 4 minutes ago.')
    expect(scanMessage(active('waiting'), now)).toBe('Waiting. This scan is next.')
    expect(scanMessage(active('waiting', { ahead: 1 }), now)).toBe('Waiting. 1 scan is ahead of this one.')
    expect(scanMessage(active('waiting', { ahead: 2 }), now)).toBe('Waiting. 2 scans are ahead of this one.')
    expect(scanMessage(active('waiting', { ahead: 2 }, true), now)).toBe('Waiting. The scanner is offline. The scan will start by itself.')
    expect(scanMessage(active('paused', {}, true), now)).toBe('Paused. The scanner is offline. It will continue by itself.')
  })
  it('keeps the elapsed time readable at the edges', () => {
    expect(scanMessage(active('scanning', { started_at: '2026-12-22T14:59:00Z' }), now)).toBe('Scanning now. Started 1 minute ago.')
    expect(scanMessage(active('scanning', { started_at: '2026-12-22T15:00:30Z' }), now)).toBe('Scanning now. Started less than a minute ago.')
    expect(scanMessage(active('scanning', { started_at: null }), now)).toBe('Scanning now.')
  })
  it.each([
    ...['report_byte_limit', 'policy_manifest_limit', 'evidence_extension_limit', 'policy_extension_limit', 'htp_report_limit', 'report_upload_timeout']
      .map(code => [code, 'the site has too many pages for one report. It will be tried again with fewer pages.']),
    ['site_unreachable', 'the site could not be read. It may be down, redirect to another address or block scanners.'],
    ['site_changed', 'the site’s address changed during the scan.'],
    ['stopped_by_operator', 'the scanner was stopped.'],
    ['too_many_attempts', 'the scanner could not finish this site.'],
    ['htp_delivery_conflict', 'the report could not be saved.'],
    ['htp_semantic_mismatch', 'the report could not be saved.'],
    ['report_unavailable', 'the report could not be saved.'],
    ['scan_error', 'something went wrong in the scanner.'],
    [null, 'something went wrong in the scanner.'],
  ])('explains a failed scan (%s)', (code, text) => {
    expect(scanMessage(failed(code), now)).toBe(`Last scan failed: ${text}`)
  })
  it('says nothing when there is nothing to say', () => {
    expect(scanMessage(idle, now)).toBeNull()
    expect(scanMessage({ ...idle, last: { id: 'l', state: 'done', finished_at: '2026-12-22T14:00:00Z', error: null, report_saved: true } }, now)).toBeNull()
  })
})

describe('isScanStatus', () => {
  it('accepts what the API sends', () => {
    for (const value of [idle, active('waiting'), active('scanning'), failed('site_changed'), failed(null)]) expect(isScanStatus(value)).toBe(true)
  })
  it('refuses anything else', () => {
    for (const value of [
      null, 'nope', [], {}, { ...idle, scanner_offline: undefined }, { ...idle, active: undefined }, { ...idle, next_automatic_at: 1 },
      { ...idle, can_request_at: undefined }, active('waiting', { state: 'done' }), active('waiting', { ahead: '1' }), active('waiting', { ahead: -1 }),
      active('waiting', { id: 1 }), active('waiting', { started_at: 1 }), { ...failed('x'), last: { ...failed('x').last, state: 'running' } },
      { ...failed('x'), last: { ...failed('x').last, report_saved: 'yes' } }, { ...failed('x'), last: { ...failed('x').last, finished_at: null } },
    ]) expect(isScanStatus(value)).toBe(false)
  })
})
