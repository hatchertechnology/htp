// Mounts the real SiteScanPanel.vue and useSiteScans on a minimal renderer (no DOM).
import { readFileSync } from 'node:fs'
import { transpile } from 'typescript'
import { compileScript, parse } from 'vue/compiler-sfc'
import * as Vue from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as lib from '../shared/utils/site-scans'
import * as localTime from '../shared/utils/local-time'
import { useSiteScans } from '../app/composables/useSiteScans'
import { failureMessage } from '../app/composables/useWorkspace'

const ONE = '00000000-0000-0000-0000-000000000001', TWO = '00000000-0000-0000-0000-000000000002'
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null }
const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [], parent: null })
const renderer = Vue.createRenderer<Node, Node>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: () => node('#comment'),
  setText: (el, text) => { el.text = text }, setElementText: (el, text) => { el.children = []; el.text = text },
  parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  patchProp: (el, key, _old, value) => { el.props[key] = value },
  insert: (el, parent, anchor) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1); el.parent = parent; const at = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(at < 0 ? parent.children.length : at, 0, el) },
  remove: el => { el.parent?.children.splice(el.parent.children.indexOf(el), 1); el.parent = null },
})
const text = (el: Node): string => el.text + el.children.map(text).join(el.tag === '#text' ? '' : ' ')
const find = (el: Node, match: (n: Node) => boolean): Node | undefined => match(el) ? el : el.children.map(child => find(child, match)).find(Boolean)

function compile() {
  const { descriptor } = parse(read('../app/components/SiteScanPanel.vue'))
  const compiled = compileScript(descriptor, { id: 'panel', inlineTemplate: true }).content
  const code = compiled
    .replace(/^import \{([^}]*)\} from ['"]vue['"];?$/gm, (_, names: string) => `const {${names.replace(/ as /g, ': ')}} = deps.vue`)
    .replace(/^import \{([^}]*)\} from ['"]#shared\/utils\/[a-z-]+['"];?$/gm, (_, names: string) => `const {${names}} = deps.shared`)
    .replace(/^import type .*$/gm, '')
    .replace('export default', 'const component =')
  return new Function('deps', `${transpile(`${code}\n`, { target: 99, module: 99 })}\nreturn component`)({ vue: Vue, shared: { ...lib, ...localTime } })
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
  fetches = []; apps = []; answer = () => idle
  user = Vue.ref({ id: 'owner' }); siteId = Vue.ref(ONE)
  const states = new Map<string, Vue.Ref>()
  const selected = Vue.computed(() => ({ id: siteId.value, fqdn: `${siteId.value}.example.test` }))
  const request = async (url: string, options: { method?: string; signal?: AbortSignal } = {}) => {
    fetches.push({ url, method: options.method ?? 'GET', signal: options.signal })
    return await answer(url, options.method ?? 'GET')
  }
  Object.entries({
    ref: Vue.ref, computed: Vue.computed, watch: Vue.watch, onBeforeUnmount: Vue.onBeforeUnmount, failureMessage, useSiteScans,
    useState: (key: string, init: () => unknown) => { if (!states.has(key)) states.set(key, Vue.ref(init())); return states.get(key) },
    useWorkspace: () => ({ user, selectedId: siteId, selected, request }),
  }).forEach(([key, value]) => vi.stubGlobal(key, value))
})
afterEach(() => { apps.forEach(app => app.unmount()); vi.useRealTimers(); vi.unstubAllGlobals() })

const settle = () => vi.advanceTimersByTimeAsync(0)
async function mount() {
  const root = node('root'), onDone = vi.fn()
  const app = renderer.createApp(compile(), { onDone }); app.mount(root)
  let mounted = true
  const unmount = () => { if (mounted) { mounted = false; app.unmount() } }
  apps.push({ unmount })
  await settle()
  const button = () => find(root, n => n.tag === 'button')
  return {
    onDone, unmount, button,
    text: () => text(root).replace(/\s+/g, ' ').trim(),
    status: () => find(root, n => n.props.role === 'status'),
    disabled: () => button()!.props.disabled === true,
    click: async () => { button()!.props.onClick(); await settle() },
  }
}
const gets = () => fetches.filter(f => f.method === 'GET')

it('reads the status of the selected site and offers Scan now', async () => {
  const panel = await mount()
  expect(fetches[0]).toMatchObject({ url: `/api/websites/${ONE}/scans`, method: 'GET' })
  expect(panel.button()!.props.class).toContain('refresh-control')
  expect(panel.disabled()).toBe(false)
  expect(panel.text()).toContain('Not scanned yet. The first automatic scan is due soon.')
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
  expect(text(panel.status()!)).toContain('Scanning now. Started 4 minutes ago.')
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
  expect(panel.text()).toContain(`You can scan again at ${at(done.can_request_at!)}.`)
  expect(panel.disabled()).toBe(true)
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 1000)
  expect(panel.text()).not.toContain('less than an hour ago')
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
it('the Technical SEO section mounts the panel and reloads saved audits when a scan ends', () => {
  const dashboard = read('../app/components/SeosmithDashboard.vue')
  expect(dashboard).toContain('<SiteScanPanel @done="load()" />')
  expect(dashboard).toContain('This site has not been scanned yet. Choose Scan now, or import a JSON report for this exact hostname.')
  expect(dashboard).toContain('Import JSON report')
})
