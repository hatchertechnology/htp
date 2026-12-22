<script setup lang="ts">
// What the site's actual visitors experienced, read through the API from the
// RUM store. The store may be down, slow or not set up; this pane is then
// simply not there. It has no error, loading or retry state by design.
import { formatInstant } from '#shared/utils/local-time'
import {
  formatMs, formatRate, loadRum, rumPath, rumPeriod, rumRange, rumShape, vitalRating,
  type RumErrors, type RumForms, type RumPages, type RumPart, type RumSummary, type RumVital,
} from '#shared/utils/rum'

const ws = useWorkspace()
const { start, end } = useReportRange()
const summary = ref<RumSummary | null>(null)
const pages = ref<RumPages | null>(null)
const forms = ref<RumForms | null>(null)
const errors = ref<RumErrors | null>(null)
let generation = 0

async function load() {
  const current = ++generation
  summary.value = null; pages.value = null; forms.value = null; errors.value = null
  const id = ws.selectedId.value, range = rumRange(start.value, end.value)
  if (!ws.user.value || !id || !range) return
  const get = <T>(part: RumPart) => loadRum<T>((path, signal) => ws.request<unknown>(path, { signal }), rumPath(id, part, range), { valid: rumShape[part] })
  const summaryState = await get<RumSummary>('summary')
  if (current !== generation) return
  if (summaryState.kind !== 'ready') return
  summary.value = summaryState.data
  const [pageState, formState, errorState] = await Promise.all([get<RumPages>('pages'), get<RumForms>('forms'), get<RumErrors>('errors')])
  if (current !== generation) return
  pages.value = pageState.kind === 'ready' ? pageState.data : null
  forms.value = formState.kind === 'ready' ? formState.data : null
  errors.value = errorState.kind === 'ready' ? errorState.data : null
}
watch(() => [ws.user.value?.id, ws.selectedId.value, start.value, end.value], () => { void load() }, { immediate: true })
onBeforeUnmount(() => { generation++ })

const period = computed(() => rumPeriod(start.value, end.value))
const labels = { good: 'Good', 'needs-improvement': 'Needs improvement', poor: 'Poor' } as const
const vitalNames: { key: RumVital; label: string }[] = [
  { key: 'lcp', label: 'Loading · LCP' },
  { key: 'inp', label: 'Responsiveness · INP' },
  { key: 'cls', label: 'Layout stability · CLS' },
  { key: 'fcp', label: 'First paint · FCP' },
  { key: 'ttfb', label: 'Server response · TTFB' },
]
const vitals = computed(() => vitalNames.map(({ key, label }) => {
  const source = summary.value?.vitals
  const value = !source ? null : key === 'cls' ? source.cls : source[`${key}_ms`]
  return {
    key, label,
    text: value === null ? '—' : key === 'cls' ? value.toFixed(2) : formatMs(value),
    state: value === null ? 'No data yet' : labels[vitalRating(key, value)],
    rating: value === null ? 'none' : vitalRating(key, value),
  }
}))
const cls = (value: number | null) => value === null ? '—' : value.toFixed(2)
const when = (iso: string | null) => iso ? formatInstant(iso) : '—'
</script>

<template>
  <section v-if="summary" class="insight-section" aria-labelledby="rum-title">
    <div class="analytics-section-heading"><div><h2 id="rum-title">Real users</h2><p>What visitors experienced, measured in their browsers · {{ period }}</p></div></div>
    <div class="health-layout">
      <section class="report-panel"><header><h3>Visits</h3></header>
        <dl class="insight-totals">
          <div><dt>Page views</dt><dd>{{ summary.views.toLocaleString() }}</dd></div>
          <div><dt>Sessions</dt><dd>{{ summary.sessions.toLocaleString() }}</dd></div>
          <div><dt>Script errors</dt><dd>{{ summary.errors.toLocaleString() }}</dd></div>
        </dl>
        <p v-if="!summary.views" class="compact-empty">No visits recorded in this period yet. Today’s visits show once the date range includes today. Check that the tag from Websites is on the site's pages.</p>
        <details v-if="summary.daily.length" class="insight-details"><summary>Daily page views and loading time</summary>
          <div class="table-scroll"><table><thead><tr><th>Day (UTC)</th><th>Page views</th><th>LCP</th></tr></thead>
            <tbody><tr v-for="row in summary.daily" :key="row.date ?? ''"><td>{{ row.date ?? '—' }}</td><td>{{ row.views.toLocaleString() }}</td><td>{{ formatMs(row.lcp_ms) }}</td></tr></tbody>
          </table></div>
        </details>
      </section>
      <section class="report-panel"><header><h3>Core Web Vitals</h3></header>
        <dl class="vital-list"><div v-for="vital in vitals" :key="vital.key" :data-rating="vital.rating"><dt>{{ vital.label }}</dt><dd><strong>{{ vital.text }}</strong><span>{{ vital.state }}</span></dd></div></dl>
        <p class="report-caption">75th percentile across page views in the selected range. Collected by HTP's tag on this website; inputs are masked and no form values are read.</p>
      </section>
    </div>
    <section v-if="pages?.pages.length" class="report-panel"><header><h3>Pages by views</h3></header>
      <div class="table-scroll"><table><thead><tr><th>Page</th><th>Page views</th><th>LCP</th><th>INP</th><th>CLS</th></tr></thead>
        <tbody><tr v-for="row in pages.pages" :key="row.path ?? ''"><td>{{ row.path ?? '(not recorded)' }}</td><td>{{ row.views.toLocaleString() }}</td><td>{{ formatMs(row.lcp_ms) }}</td><td>{{ formatMs(row.inp_ms) }}</td><td>{{ cls(row.cls) }}</td></tr></tbody>
      </table></div>
    </section>
    <section v-if="forms?.forms.length" class="report-panel"><header><h3>Forms</h3></header>
      <div class="table-scroll"><table><thead><tr><th>Form</th><th>Page</th><th>Started</th><th>Submitted</th><th>Completion</th></tr></thead>
        <tbody><tr v-for="row in forms.forms" :key="`${row.form} ${row.path}`"><td>{{ row.form ?? '(unnamed)' }}</td><td>{{ row.path ?? '—' }}</td><td>{{ row.started.toLocaleString() }}</td><td>{{ row.submitted.toLocaleString() }}</td><td>{{ formatRate(row.rate) }}</td></tr></tbody>
      </table></div>
      <p class="report-caption">Started counts the first time a visitor focuses a field in the form on a page view. Submitted counts submit events, including ones the site then rejects.</p>
    </section>
    <section v-if="errors?.groups.length" class="report-panel"><header><h3>Script errors</h3></header>
      <div class="table-scroll"><table><thead><tr><th>Message</th><th>Count</th><th>Pages</th><th>Last seen</th></tr></thead>
        <tbody><tr v-for="(row, index) in errors.groups" :key="index"><td>{{ row.message ?? '(no message)' }}</td><td>{{ row.count.toLocaleString() }}</td><td>{{ row.pages.toLocaleString() }}</td><td>{{ when(row.last_seen) }}</td></tr></tbody>
      </table></div>
      <details v-if="errors.recent.length" class="insight-details"><summary>Most recent errors ({{ errors.recent.length }})</summary>
        <ul class="audit-list rum-errors"><li v-for="(row, index) in errors.recent" :key="index">
          <strong>{{ row.message ?? '(no message)' }}</strong>
          <span>{{ when(row.time) }} · {{ row.path ?? '—' }} · {{ row.browser ?? 'Unknown browser' }} · {{ row.source ?? '—' }}</span>
          <pre v-if="row.stack">{{ row.stack }}</pre>
        </li></ul>
      </details>
    </section>
  </section>
</template>
