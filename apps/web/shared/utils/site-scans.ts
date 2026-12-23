// The answer of GET /websites/{id}/scans, and the words shown for it.
export type ScanStatus = {
  active: null | { id: string; state: 'waiting' | 'scanning' | 'paused'; reason: string; requested_at: string; started_at: string | null; ahead: number }
  last: null | { id: string; state: 'done' | 'failed'; finished_at: string; error: string | null; report_saved: boolean }
  next_automatic_at: string | null
  can_request_at: string | null
  scanner_offline: boolean
}

type Row = Record<string, unknown>
const row = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string'
const optional = (value: unknown) => value === null || text(value)

export function isScanStatus(value: unknown): value is ScanStatus {
  if (!row(value) || typeof value.scanner_offline !== 'boolean' || !optional(value.next_automatic_at) || !optional(value.can_request_at)) return false
  const { active, last } = value
  if (active !== null && !(row(active) && text(active.id) && ['waiting', 'scanning', 'paused'].includes(active.state as string)
    && text(active.reason) && text(active.requested_at) && optional(active.started_at)
    && Number.isInteger(active.ahead) && (active.ahead as number) >= 0)) return false
  return last === null || (row(last) && text(last.id) && (last.state === 'done' || last.state === 'failed')
    && text(last.finished_at) && optional(last.error) && typeof last.report_saved === 'boolean')
}

const SIZE_CODES = ['report_byte_limit', 'policy_manifest_limit', 'evidence_extension_limit', 'policy_extension_limit', 'htp_report_limit', 'report_upload_timeout']
const REASONS: Record<string, string> = {
  site_unreachable: 'the site could not be read. It may be down, redirect to another address or block scanners.',
  site_changed: 'the site’s address changed during the scan.',
  stopped_by_operator: 'the scanner was stopped.',
  too_many_attempts: 'the scanner could not finish this site.',
}

function failureReason(code: string): string {
  if (SIZE_CODES.includes(code)) return 'the site has too many pages for one report. It will be tried again with fewer pages.'
  if (Object.hasOwn(REASONS, code)) return REASONS[code]!
  if (code.startsWith('htp_') || code === 'report_unavailable') return 'the report could not be saved.'
  return 'something went wrong in the scanner.'
}

function elapsed(since: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - Date.parse(since)) / 60_000)
  if (!(minutes >= 1)) return 'less than a minute ago'
  return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`
}

/** What to say about the scan now, or about the last one if it failed. */
export function scanMessage(status: ScanStatus, now: Date): string | null {
  const { active, last, scanner_offline } = status
  if (!active) return last?.state === 'failed' ? `Last scan failed: ${failureReason(last.error ?? '')}` : null
  if (active.state === 'paused') return 'Paused. The scanner is offline. It will continue by itself.'
  if (active.state === 'scanning') return active.started_at ? `Scanning now. Started ${elapsed(active.started_at, now)}.` : 'Scanning now.'
  if (scanner_offline) return 'Waiting. The scanner is offline. The scan will start by itself.'
  if (active.ahead === 0) return 'Waiting. This scan is next.'
  return active.ahead === 1 ? 'Waiting. 1 scan is ahead of this one.' : `Waiting. ${active.ahead} scans are ahead of this one.`
}

/**
 * Words for screen readers when the scan's state changes. They carry no elapsed
 * time, so they stay the same while the state does. Null keeps the last ones.
 */
export function scanAnnouncement(before: ScanStatus | null, after: ScanStatus | null): string | null {
  if (!after) return ''
  const { active, last } = after
  if (active?.state === 'scanning') return 'Scanning now.'
  if (active?.state === 'waiting' && !after.scanner_offline) return 'Scan waiting.'
  // The offline and failure texts have no time in them.
  if (active) return scanMessage(after, new Date())
  // Nothing to say about a site that was idle when first read.
  if (!before) return ''
  if (!before.active) return null
  if (last?.id !== before.active.id) return ''
  return last.state === 'done' ? 'Scan finished.' : scanMessage(after, new Date())
}
