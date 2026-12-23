// Mounts the real SiteScanPanel.vue, SeosmithDashboard.vue and useSiteScans on a minimal renderer (no DOM).
import { readFileSync } from 'node:fs'
import { transpile } from 'typescript'
import { compileScript, parse } from 'vue/compiler-sfc'
import * as Vue from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as lib from '../shared/utils/site-scans'
import * as localTime from '../shared/utils/local-time'
import * as seosmith from '../shared/utils/seosmith'
import * as semantics from '../shared/utils/saved-semantics'
import * as lifecycle from '../shared/utils/seosmith-lifecycle'
import * as seosmithClient from '../shared/utils/seosmith-client'
import * as indexedHistory from '../shared/utils/seosmith-indexed-history'
import * as urlHistory from '../shared/utils/seosmith-url-history'
import { useSeosmith } from '../app/composables/useSeosmith'
import { useSiteScans } from '../app/composables/useSiteScans'
import { failureMessage } from '../app/composables/useWorkspace'

const ONE = '00000000-0000-0000-0000-000000000001', TWO = '00000000-0000-0000-0000-000000000002'
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null }
const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [], parent: null })
const hidden = (el: Node) => String(el.props.class ?? '').includes('sr-only')
const renderer = Vue.createRenderer<Node, Node>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: () => node('#comment'),
  setText: (el, text) => { el.text = text }, setElementText: (el, text) => { el.children = []; el.text = text },
  parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  patchProp: (el, key, _old, value) => { el.props[key] = value },
  insert: (el, parent, anchor) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = parent; const at = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(at < 0 ? parent.children.length : at, 0, el) },
  remove: el => { el.parent?.children.splice(el.parent.children.indexOf(el), 1); el.parent = null },
})
const text = (el: Node): string => el.text + el.children.map(text).join(el.tag === '#text' ? '' : ' ')
const visible = (el: Node): string => hidden(el) ? '' : el.text + el.children.map(visible).join(el.tag === '#text' ? '' : ' ')
const find = (el: Node, match: (n: Node) => boolean): Node | undefined => match(el) ? el : el.children.map(child => find(child, match)).find(Boolean)

function compile(name: string) {
  const { descriptor } = parse(read(`../app/components/${name}.vue`))
  const compiled = compileScript(descriptor, { id: name, inlineTemplate: true }).content
  const code = compiled
    .replace(/^import type .*$/gm, '')
    .replace(/^import \{([^}]*)\} from ['"]vue['"];?$/gm, (_, names: string) => `const {${names.replace(/ as /g, ': ')}} = deps.vue`)
    .replace(/^import \{([^}]*)\} from ['"]#shared\/utils\/[a-z0-9-]+['"];?$/gm, (_, names: string) => `const {${names.split(',').filter(n => !n.trim().startsWith('type ')).join(',')}} = deps.shared`)
    .replace('export default', 'const component =')
  const shared = { ...lib, ...localTime, ...seosmith, ...semantics, ...lifecycle, ...seosmithClient, ...indexedHistory, ...urlHistory }
  // v-model needs real elements; no test here types into a field.
  const vue = { ...Vue, vModelSelect: {}, vModelText: {} }
  return new Function('deps', `${transpile(`${code}\n`, { target: 99, module: 99 })}\nreturn component`)({ vue, shared })
}

const at = (iso: string) => localTime.formatInstant(iso)
const idle: lib.ScanStatus = { active: null, last: null, next_automatic_at: null, can_request_at: null, scanner_offline: false }
const scanning: lib.ScanStatus = { ...idle, active: { id: 'scan-1', state: 'scanning', reason: 'requested', requested_at: '2026-12-22T14:50:00Z', started_at: '2026-12-22T14:56:00Z', ahead: 0 } }
const done: lib.ScanStatus = { ...idle, last: { id: 'scan-1', state: 'done', finished_at: '2026-12-22T15:00:00Z', error: null, report_saved: true }, next_automatic_at: '2026-12-24T15:00:00Z', can_request_at: '2026-12-22T16:00:00Z' }

let fetches: { url: string; method: string; signal?: AbortSignal }[]
let answer: (url: string, method: string) => unknown
let user: Vue.Ref<{ id: string } | null>, siteId: Vue.Ref<string>
let apps: { unmount(): void }[]

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-22T15:00:00Z'))
  fetches = []; apps = []; runs = []; answer = () => idle
  user = Vue.ref({ id: 'owner' }); siteId = Vue.ref(ONE)
  const states = new Map<string, Vue.Ref>()
  const selected = Vue.computed(() => ({ id: siteId.value, fqdn: `${siteId.value}.example.test` }))
  const request = async (url: string, options: { method?: string; signal?: AbortSignal } = {}) => {
    fetches.push({ url, method: options.method ?? 'GET', signal: options.signal })
    return await answer(url, options.method ?? 'GET')
  }
  Object.entries({
    ref: Vue.ref, computed: Vue.computed, watch: Vue.watch, onBeforeUnmount: Vue.onBeforeUnmount, failureMessage, useSiteScans,
    useSeosmith, useRuntimeConfig: () => ({ public: {} }),
    useState: (key: string, init: () => unknown) => { if (!states.has(key)) states.set(key, Vue.ref(init())); return states.get(key) },
    useWorkspace: () => ({ user, selectedId: siteId, selected, request }),
  }).forEach(([key, value]) => vi.stubGlobal(key, value))
})
afterEach(() => { apps.forEach(app => app.unmount()); vi.useRealTimers(); vi.unstubAllGlobals() })

const settle = () => vi.advanceTimersByTimeAsync(0)
async function render(component: Vue.Component, props: Record<string, unknown> = {}) {
  const root = node('root')
  const app = renderer.createApp(component, props)
  app.component('SiteScanPanel', compile('SiteScanPanel'))
  for (const name of ['UIcon', 'SeosmithTrend', 'AuditEvents']) app.component(name, { render: () => null })
  app.mount(root)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  apps.push({ unmount })
  await settle()
  const button = (label: RegExp = /Scan now|Requesting/) => find(root, n => n.tag === 'button' && label.test(text(n)))
  return {
    unmount, button,
    text: () => visible(root).replace(/\s+/g, ' ').trim(),
    said: () => { const region = find(root, n => n.props.role === 'status' && hidden(n)); return region ? text(region).trim() : '' },
    disabled: () => button()!.props.disabled === true,
    click: async (label?: RegExp) => { button(label)!.props.onClick(); await settle() },
  }
}
/** The panel with the scan state its parent holds. */
async function mount() {
  const onDone = vi.fn(), Panel = compile('SiteScanPanel')
  const host = Vue.defineComponent({ setup() { const scans = useSiteScans(onDone); return () => Vue.h(Panel, { scans }) } })
  return { onDone, ...await render(host) }
}
const run = { delivery_id: 'run-1', scan_at: '2026-12-20T12:00:00Z', summary: { schema_version: 1, outcome: 'completed', coverage_complete: true, finished_at: '2026-12-20T12:00:00Z', pages: { checked: 7 }, findings: 0, severities: { critical: 0, alert: 0, warning: 0 } } }
let runs: unknown[]
/** The whole Technical SEO section, with its real audit and scan state. */
async function dashboard(scan: () => unknown) {
  answer = url => url.endsWith('/scans') ? scan()
    : url.endsWith('/seo/audits') ? { items: runs, has_more: false, next_cursor: null }
    : new Promise(() => {})
  return render(compile('SeosmithDashboard'))
}
const gets = () => fetches.filter(f => f.method === 'GET')

it('reads the status of the selected site and offers Scan now', async () => {
  const panel = await mount()
  expect(fetches[0]).toMatchObject({ url: `/api/websites/${ONE}/scans`, method: 'GET' })
  expect(panel.button()!.props.class).toContain('refresh-control')
  expect(panel.disabled()).toBe(false)
  expect(panel.text()).toContain('No scan from HTP yet. The first automatic scan is due soon.')
})
it('Scan now is disabled while a scan is active and before can_request_at', async () => {
  answer = () => scanning
  const active = await mount()
  expect(active.disabled()).toBe(true)
  answer = () => done
  const recent = await mount()
  expect(recent.disabled()).toBe(true)
  expect(recent.text()).toContain(`Last scan: ${at(done.last!.finished_at)}. Next automatic scan: about ${at(done.next_automatic_at!)}.`)
  expect(recent.text()).toContain(`You can scan again at ${at(done.can_request_at!)}.`)
})
it('Scan now comes back by itself when can_request_at passes, without asking again', async () => {
  answer = () => done
  const panel = await mount()
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1000)
  expect(panel.disabled()).toBe(false)
  expect(panel.text()).not.toContain('You can scan again')
  expect(fetches).toHaveLength(1)
})
it('says soon for an automatic scan that is already due', async () => {
  answer = () => ({ ...done, can_request_at: null, next_automatic_at: '2026-12-22T14:00:00Z' })
  const panel = await mount()
  expect(panel.text()).toContain('Next automatic scan: soon.')
})
it('requests a scan and shows it, announced politely', async () => {
  answer = (_url, method) => method === 'POST' ? { outcome: 'created', available_at: null, scan: scanning } : idle
  const panel = await mount()
  await panel.click()
  expect(fetches[1]).toMatchObject({ url: `/api/websites/${ONE}/scans`, method: 'POST' })
  expect(panel.text()).toContain('Scanning now. Started 4 minutes ago.')
  expect(panel.said()).toBe('Scanning now.')
  expect(panel.disabled()).toBe(true)
})
it('polls every 15 seconds while active and not when idle', async () => {
  await mount()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(gets()).toHaveLength(1)
  fetches = []; answer = () => scanning
  const panel = await mount()
  await vi.advanceTimersByTimeAsync(14_999)
  expect(gets()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(gets()).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(gets()).toHaveLength(3)
  answer = () => done
  await vi.advanceTimersByTimeAsync(60_000)
  expect(gets()).toHaveLength(4)
  expect(panel.disabled()).toBe(true)
})
it('calls onDone once when the active scan ends', async () => {
  answer = () => scanning
  const panel = await mount()
  await vi.advanceTimersByTimeAsync(15_000)
  expect(panel.onDone).not.toHaveBeenCalled()
  answer = () => done
  await vi.advanceTimersByTimeAsync(60_000)
  expect(panel.onDone).toHaveBeenCalledTimes(1)
})
it('keeps polling after a temporary failure while a scan is active', async () => {
  answer = () => scanning
  const panel = await mount()
  for (const failure of [() => Promise.reject(Object.assign(new Error('Bad gateway'), { statusCode: 502 })), () => '<html>']) {
    answer = failure
    await vi.advanceTimersByTimeAsync(15_000)
    expect(panel.text()).toContain('Scanning now.')
  }
  answer = () => done
  await vi.advanceTimersByTimeAsync(15_000)
  expect(panel.onDone).toHaveBeenCalledTimes(1)
  expect(gets()).toHaveLength(4)
})
it('gives up on a request that never answers and asks again', async () => {
  answer = () => scanning
  await mount()
  // Like fetch: the answer only fails once the request is aborted.
  answer = () => new Promise((_resolve, reject) => { fetches.at(-1)!.signal!.addEventListener('abort', () => reject(new Error('aborted'))) })
  await vi.advanceTimersByTimeAsync(15_000)
  const hung = fetches.at(-1)!
  answer = () => scanning
  await vi.advanceTimersByTimeAsync(30_000)
  expect(hung.signal!.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(15_000)
  expect(gets()).toHaveLength(3)
})
it('gives up in time on a request that is stuck before it is sent', async () => {
  // Like a stalled token renewal, which knows nothing of the abort signal.
  const stuck = () => new Promise(() => {})
  answer = () => scanning
  await mount()
  answer = stuck
  await vi.advanceTimersByTimeAsync(15_000)
  answer = () => scanning
  await vi.advanceTimersByTimeAsync(30_000 + 15_000)
  expect(gets()).toHaveLength(3)

  answer = (_url, method) => method === 'POST' ? stuck() : idle
  const panel = await mount()
  await panel.click()
  expect(panel.text()).toContain('Requesting…')
  await vi.advanceTimersByTimeAsync(30_000)
  expect(panel.text()).not.toContain('Requesting…')
  expect(panel.text()).toContain('The scan request did not answer. Try again.')
  expect(panel.disabled()).toBe(false)
})
it('stops polling on unmount and on signing out', async () => {
  answer = () => scanning
  const first = await mount()
  first.unmount()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(gets()).toHaveLength(1)
  fetches = []
  const second = await mount()
  user.value = null
  await vi.advanceTimersByTimeAsync(60_000)
  expect(gets()).toHaveLength(1)
  expect(second.button()).toBeUndefined()
})
it('a late answer for the first site is dropped after switching sites', async () => {
  let release!: (value: unknown) => void
  answer = url => url.includes(ONE) ? new Promise(resolve => { release = resolve }) : idle
  const panel = await mount()
  siteId.value = TWO
  await settle()
  release(scanning); await vi.advanceTimersByTimeAsync(60_000)
  expect(panel.text()).not.toContain('Scanning now')
  expect(panel.disabled()).toBe(false)
  expect(fetches).toHaveLength(2)
  expect(fetches[0]!.signal!.aborted).toBe(true)
})
it('a late answer to Scan now is dropped after switching sites', async () => {
  let release!: (value: unknown) => void
  answer = (_url, method) => method === 'POST' ? new Promise(resolve => { release = resolve }) : idle
  const panel = await mount()
  await panel.click()
  expect(panel.disabled()).toBe(true)
  siteId.value = TWO
  await settle()
  release({ outcome: 'created', available_at: null, scan: scanning }); await vi.advanceTimersByTimeAsync(60_000)
  expect(panel.text()).not.toContain('Scanning now')
  expect(panel.disabled()).toBe(false)
  expect(gets()).toHaveLength(2)
})
it('a 429 shows the time the next scan is possible', async () => {
  const refusal = { outcome: 'too_soon', available_at: done.can_request_at, scan: done, error: 'This site was scanned less than an hour ago.' }
  answer = (_url, method) => method === 'POST' ? Promise.reject(Object.assign(new Error('429'), { statusCode: 429, data: refusal })) : idle
  const panel = await mount()
  await panel.click()
  expect(panel.text()).toContain('This site was scanned less than an hour ago.')
  expect(panel.text()).toContain(`less than an hour ago. You can scan again at ${at(done.can_request_at!)}.`)
  expect(panel.text().match(/You can scan again/g)).toHaveLength(1)
  expect(panel.disabled()).toBe(true)
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1000)
  expect(panel.text()).not.toContain('less than an hour ago')
  expect(panel.text()).not.toContain('You can scan again')
})
it('a 429 still shows the time when the browser clock is ahead, until the site changes', async () => {
  vi.setSystemTime(new Date('2026-12-22T17:00:00Z'))
  const refusal = { outcome: 'too_soon', available_at: done.can_request_at, scan: done, error: 'This site was scanned less than an hour ago.' }
  answer = (_url, method) => method === 'POST' ? Promise.reject(Object.assign(new Error('429'), { statusCode: 429, data: refusal })) : done
  const panel = await mount()
  await panel.click()
  expect(panel.text()).toContain(`You can scan again at ${at(done.can_request_at!)}.`)
  answer = () => idle
  siteId.value = TWO
  await settle()
  expect(panel.text()).not.toContain('less than an hour ago')
})
it('Scan now comes back even when the timer fires early by the clock', async () => {
  answer = () => done
  const panel = await mount()
  vi.setSystemTime(new Date('2026-12-22T14:59:00Z'))
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
  expect(panel.disabled()).toBe(false)
})
it('reports a request that failed for another reason and lets it be tried again', async () => {
  answer = (_url, method) => method === 'POST' ? Promise.reject(Object.assign(new Error('x'), { statusCode: 503, data: { error: 'Website service is unavailable.' } })) : idle
  const panel = await mount()
  await panel.click()
  expect(panel.text()).toContain('Website service is unavailable.')
  expect(panel.disabled()).toBe(false)
})
it('an unreadable or 404 status hides the panel and leaves saved audits working', async () => {
  for (const failure of [() => Promise.reject(Object.assign(new Error('Not found'), { statusCode: 404 })), () => ({ nope: true }), () => Promise.reject(new Error('offline'))]) {
    answer = failure
    const panel = await mount()
    expect(panel.text()).toBe('')
    expect(panel.onDone).not.toHaveBeenCalled()
  }
  expect(fetches).toHaveLength(3)
})
it('a site that disappears during a scan hides the panel and stops polling', async () => {
  answer = () => scanning
  const panel = await mount()
  answer = () => Promise.reject(Object.assign(new Error('Not found'), { statusCode: 404 }))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(panel.text()).toBe('')
  expect(panel.onDone).not.toHaveBeenCalled()
  expect(gets()).toHaveLength(2)
})
it('after a request that times out, reads the status once: the scan may exist', async () => {
  let state: lib.ScanStatus = idle
  answer = (_url, method) => method === 'GET' ? state
    : new Promise((_resolve, reject) => { fetches.at(-1)!.signal!.addEventListener('abort', () => reject(new Error('aborted'))) })
  const panel = await mount()
  await panel.click()
  state = scanning
  await vi.advanceTimersByTimeAsync(30_000)
  expect(gets()).toHaveLength(2)
  expect(panel.text()).toContain('Scanning now.')
  expect(panel.text()).not.toMatch(/did not answer|aborted/)
})
it('after an unreadable answer to Scan now, reads the status once and says what happened', async () => {
  answer = (_url, method) => method === 'POST' ? '<html>' : idle
  const panel = await mount()
  await panel.click()
  expect(gets()).toHaveLength(2)
  expect(panel.text()).toContain('The scan status could not be read.')
  expect(panel.disabled()).toBe(false)
})
it('says the request did not answer when no scan came of it', async () => {
  answer = (_url, method) => method === 'GET' ? idle
    : new Promise((_resolve, reject) => { fetches.at(-1)!.signal!.addEventListener('abort', () => reject(new Error('aborted'))) })
  const panel = await mount()
  await panel.click()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(panel.text()).toContain('The scan request did not answer. Try again.')
  expect(panel.disabled()).toBe(false)
})

it('announces a change of state once, without the elapsed time', async () => {
  // A new object each time, as from the API.
  answer = () => structuredClone(scanning)
  const panel = await mount()
  expect(panel.said()).toBe('Scanning now.')
  await vi.advanceTimersByTimeAsync(3 * 60_000)
  expect(panel.text()).toContain('Started 7 minutes ago.')
  expect(panel.said()).toBe('Scanning now.')
})
it.each([
  ['waiting', { ...scanning, active: { ...scanning.active!, state: 'waiting' as const, started_at: null, ahead: 2 } }, 'Scan waiting.'],
  ['paused', { ...scanning, scanner_offline: true, active: { ...scanning.active!, state: 'paused' as const } }, 'Paused. The scanner is offline. It will continue by itself.'],
])('announces that a scan is %s', async (_name, state, words) => {
  answer = () => state
  expect((await mount()).said()).toBe(words)
})
it.each([
  ['done', done, 'Scan finished.'],
  ['failed', { ...idle, last: { ...done.last!, state: 'failed' as const, error: 'stopped_by_operator', report_saved: false } }, 'Last scan failed: the scanner was stopped.'],
])('announces the end of a scan that ended as %s', async (_name, end, words) => {
  answer = () => scanning
  const panel = await mount()
  answer = () => end
  await vi.advanceTimersByTimeAsync(15_000)
  expect(panel.said()).toBe(words)
})
it('announces nothing on the first read of an idle site, or after switching to one', async () => {
  answer = () => ({ ...idle, last: { ...done.last!, state: 'failed' as const, error: 'scan_error' } })
  expect((await mount()).said()).toBe('')
  answer = url => url.includes(ONE) ? scanning : done
  const panel = await mount()
  siteId.value = TWO
  await settle()
  expect(panel.said()).toBe('')
})

it('does not promise an automatic scan while the scanner is offline', async () => {
  const offline = 'The scanner is offline. Automatic scans continue when it is back.'
  answer = () => ({ ...idle, scanner_offline: true })
  expect((await mount()).text()).toContain(`No scan from HTP yet. ${offline}`)
  answer = () => ({ ...done, scanner_offline: true })
  const panel = await mount()
  expect(panel.text()).toContain(`Last scan: ${at(done.last!.finished_at)}. ${offline}`)
  expect(panel.text()).not.toContain('Next automatic scan')
})

const NEVER = 'This site has not been scanned yet. Choose Scan now, or import a JSON report for this exact hostname.'
const NO_REPORT = 'No report is saved yet. You can import a JSON report for this exact hostname.'
it('the empty section invites Scan now only for a never scanned site that offers it', async () => {
  let release!: (value: unknown) => void
  const section = await dashboard(() => idle)
  expect(section.text()).toContain(NEVER)
  answer = () => new Promise(resolve => { release = resolve })
  await section.click()
  expect(section.text()).toContain(NO_REPORT)
  release({ outcome: 'created', available_at: null, scan: scanning })
  await settle()
  expect(section.text()).not.toContain(NEVER)
})
it.each([
  ['the last scan failed', () => ({ ...idle, last: { ...done.last!, state: 'failed' as const, error: 'site_unreachable', report_saved: false } })],
  ['a first scan is active', () => scanning],
  ['the panel is hidden', () => Promise.reject(Object.assign(new Error('Not found'), { statusCode: 404 }))],
])('the empty section says only that no report is saved when %s', async (_name, scan) => {
  const section = await dashboard(scan)
  expect(section.text()).toContain(NO_REPORT)
  expect(section.text()).not.toContain(NEVER)
})
it('a site with saved audits but no scan from HTP says just that', async () => {
  runs = [run]
  const section = await dashboard(() => idle)
  expect(section.text()).toContain('7 URLs')
  expect(section.text()).toContain('No scan from HTP yet. The first automatic scan is due soon.')
  expect(section.text()).not.toContain('Not scanned')
})
it('loads the new report when a scan ends', async () => {
  let state: lib.ScanStatus = scanning
  const section = await dashboard(() => state)
  expect(section.text()).not.toContain('7 URLs')
  runs = [run]; state = done
  await vi.advanceTimersByTimeAsync(15_000)
  expect(section.text()).toContain('7 URLs')
})
it('Refresh audits reads the scan status again, and brings back a hidden panel', async () => {
  let state: () => unknown = () => Promise.reject(new Error('offline'))
  const section = await dashboard(() => state())
  expect(section.button()).toBeUndefined()
  state = () => scanning
  await section.click(/Refresh audits/)
  expect(section.text()).toContain('Scanning now.')
})
const offline = () => Promise.reject(new Error('offline'))
it('a later status that shows the active scan clears an older request error', async () => {
  let state: () => unknown = () => idle
  const section = await dashboard(() => state())
  state = offline
  await section.click()
  expect(section.text()).toContain('offline')
  state = () => idle
  await section.click(/Refresh audits/)
  expect(section.text()).toContain('offline')
  state = () => scanning
  await section.click(/Refresh audits/)
  expect(section.text()).toContain('Scanning now.')
  expect(section.text()).not.toContain('offline')
})
it('a 429 text stays after Refresh audits until HTP says its time has passed', async () => {
  const refusal = { outcome: 'too_soon', available_at: done.can_request_at, scan: done, error: 'This site was scanned less than an hour ago.' }
  let state: () => unknown = () => ({ ...done, can_request_at: null })
  const section = await dashboard(() => state())
  state = () => Promise.reject(Object.assign(new Error('429'), { statusCode: 429, data: refusal }))
  await section.click()
  for (const early of [done, { ...scanning, can_request_at: done.can_request_at }, done]) {
    state = () => early
    await section.click(/Refresh audits/)
    expect(section.text()).toContain('less than an hour ago')
  }
  // The browser's clock is behind HTP's: its own timer has not run yet.
  state = () => ({ ...done, can_request_at: null })
  await section.click(/Refresh audits/)
  expect(section.text()).not.toContain('less than an hour ago')
  expect(section.disabled()).toBe(false)
})
it('a status read still in flight cannot overwrite the answer to Scan now', async () => {
  let release!: (value: unknown) => void
  let state: () => unknown = () => idle
  const section = await dashboard(() => state())
  state = () => new Promise(resolve => { release = resolve })
  await section.click(/Refresh audits/)
  state = () => ({ outcome: 'created', available_at: null, scan: scanning })
  await section.click()
  release(idle); await settle()
  expect(section.text()).toContain('Scanning now.')
})
it('Refresh audits leaves a request in flight alone', async () => {
  let state: () => unknown = () => idle
  const section = await dashboard(() => state())
  state = () => new Promise(() => {})
  await section.click()
  await section.click(/Refresh audits/)
  expect(fetches.filter(f => f.url.endsWith('/scans'))).toHaveLength(2)
})
