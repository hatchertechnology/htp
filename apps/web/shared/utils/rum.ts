// Real user monitoring: what the dashboard needs to read it safely.
//
// The store behind these routes may be down or not configured. The dashboard
// must then look as if the feature were not there, so every read ends in one of
// two states and nothing here throws.

export type RumState<T> = { kind: 'ready'; data: T } | { kind: 'hidden' }
export type RumPart = 'summary' | 'pages' | 'errors' | 'forms'
export type RumVital = 'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb'
export type RumRating = 'good' | 'needs-improvement' | 'poor'
export type RumRange = { from: string; to: string }

export type RumSummary = {
  available: true
  views: number
  sessions: number
  errors: number
  vitals: { lcp_ms: number | null; inp_ms: number | null; cls: number | null; fcp_ms: number | null; ttfb_ms: number | null }
  daily: { date: string | null; views: number; lcp_ms: number | null }[]
}
export type RumPages = { available: true; pages: { path: string | null; views: number; lcp_ms: number | null; inp_ms: number | null; cls: number | null }[] }
export type RumForms = { available: true; forms: { form: string | null; path: string | null; started: number; submitted: number; rate: number | null }[] }
export type RumErrors = {
  available: true
  groups: { message: string | null; count: number; pages: number; last_seen: string | null }[]
  recent: { time: string | null; message: string | null; stack: string | null; source: string | null; path: string | null; browser: string | null }[]
}
export type RumSetting = { enabled: boolean; key: string | null; snippet: string | null }

const TIMED_OUT = Symbol('timed out')

// Ready only for an answer that says `available: true`. A refusal, a failure, an
// odd body or four seconds of silence all hide the pane.
export async function loadRum<T>(
  request: (path: string, signal: AbortSignal) => Promise<unknown>,
  path: string,
  opts: { timeoutMs?: number; valid?: (data: unknown) => boolean } = {},
): Promise<RumState<T>> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const answer = await Promise.race([
      request(path, controller.signal),
      new Promise<typeof TIMED_OUT>(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve(TIMED_OUT) }, opts.timeoutMs ?? 4000)
      }),
    ])
    if (answer !== TIMED_OUT && typeof answer === 'object' && answer !== null && !Array.isArray(answer) && (answer as { available?: unknown }).available === true && (opts.valid?.(answer) ?? true)) {
      return { kind: 'ready', data: answer as T }
    }
    return { kind: 'hidden' }
  } catch {
    return { kind: 'hidden' }
  } finally {
    clearTimeout(timer)
  }
}

// The pane renders these fields directly, so an answer missing one must hide
// the pane rather than throw while rendering.
type Row = Record<string, unknown>
const row = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
const measure = (value: unknown) => value === null || count(value)
const label = (value: unknown) => value === null || typeof value === 'string'
const list = (value: unknown, each: (item: Row) => boolean) => Array.isArray(value) && value.every(item => row(item) && each(item))
export const rumShape: Record<RumPart, (data: unknown) => boolean> = {
  summary: data => row(data) && count(data.views) && count(data.sessions) && count(data.errors)
    && row(data.vitals) && ['lcp_ms', 'inp_ms', 'cls', 'fcp_ms', 'ttfb_ms'].every(name => measure((data.vitals as Row)[name]))
    && list(data.daily, day => label(day.date) && count(day.views) && measure(day.lcp_ms)),
  pages: data => row(data) && list(data.pages, page => label(page.path) && count(page.views) && measure(page.lcp_ms) && measure(page.inp_ms) && measure(page.cls)),
  forms: data => row(data) && list(data.forms, form => label(form.form) && label(form.path) && count(form.started) && count(form.submitted) && measure(form.rate)),
  errors: data => row(data)
    && list(data.groups, group => label(group.message) && count(group.count) && count(group.pages) && label(group.last_seen))
    && list(data.recent, item => ['time', 'message', 'stack', 'source', 'path', 'browser'].every(name => label(item[name]))),
}

// Google's published thresholds: at or under the first is good, over the second is poor.
const THRESHOLDS: Record<RumVital, [number, number]> = {
  lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25], fcp: [1800, 3000], ttfb: [800, 1800],
}
export function vitalRating(metric: RumVital, value: number): RumRating {
  const [good, poor] = THRESHOLDS[metric]
  return value <= good ? 'good' : value <= poor ? 'needs-improvement' : 'poor'
}

const DAY = 24 * 60 * 60 * 1000
const MAX_DAYS = 31
const instant = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
function day(text: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null
  const ms = Date.parse(`${text}T00:00:00Z`)
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== text ? null : ms
}

// The report's date range as instants: whole UTC days, the end date included.
// The API takes at most 31 days, so a longer selection keeps its newest 31.
export function rumRange(start: string, end: string): RumRange | null {
  const first = day(start), last = day(end)
  if (first === null || last === null || first > last) return null
  const to = last + DAY
  return { from: instant(Math.max(first, to - MAX_DAYS * DAY)), to: instant(to) }
}

/** The days `rumRange` asks for, in words. */
export function rumPeriod(start: string, end: string): string {
  const from = rumRange(start, end)?.from.slice(0, 10) ?? start
  return `${from} to ${end} UTC${from === start ? '' : ` (newest ${MAX_DAYS} days)`}`
}

export function rumPath(websiteId: string, part?: RumPart, range?: RumRange): string {
  const base = `/api/websites/${websiteId}/rum`
  if (!part) return base
  return range ? `${base}/${part}?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}` : `${base}/${part}`
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return Math.round(value) < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`
}

export function formatRate(rate: number | null | undefined): string {
  return rate === null || rate === undefined ? '—' : `${Math.round(rate * 100)}%`
}
