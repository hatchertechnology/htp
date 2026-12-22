// The page tag HTP serves to monitored websites (apps/api/src/rum_script.js),
// run against a hand-built stand-in for the page.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const template = readFileSync(fileURLToPath(new URL('../../api/src/rum_script.js', import.meta.url)), 'utf8')
const KEY = '0123456789abcdef0123456789abcdef'

function render() {
  return template
    .replaceAll('__API__', JSON.stringify('https://api.example.test'))
    .replaceAll('__KEY__', JSON.stringify(KEY))
    .replaceAll('__WEBSITE_ID__', JSON.stringify('7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e'))
    .replaceAll('__FQDN__', JSON.stringify('www.example.com'))
    .replaceAll('__SDK__', JSON.stringify('0.4.4'))
    .replaceAll('__SRI__', JSON.stringify('sha384-fixture'))
}

type Form = { tagName: 'FORM'; getAttribute(name: string): string | null }
function form(attributes: Record<string, string>): Form {
  return { tagName: 'FORM', getAttribute: name => attributes[name] ?? null }
}
const field = (owner: Form | null) => ({ tagName: 'INPUT', closest: (selector: string) => (selector === 'form' ? owner : null) })

function page(forms: Form[], sdk = true) {
  const listeners: Record<string, ((event: unknown) => void)[]> = {}
  const appended: { src?: string; async?: boolean; integrity?: string; crossOrigin?: string; onload?: () => void }[] = []
  const actions: [string, unknown][] = []
  const inits: Record<string, unknown>[] = []
  const window: Record<string, unknown> = {}
  const context = {
    window,
    location: { pathname: '/contact', href: 'https://www.example.com/contact' },
    URL,
    WeakSet,
    Array,
    document: {
      forms,
      head: { appendChild: (node: (typeof appended)[number]) => { appended.push(node) } },
      createElement: () => ({}),
      addEventListener: (type: string, handler: (event: unknown) => void) => { (listeners[type] ??= []).push(handler) },
    },
  }
  vm.runInNewContext(render(), context)
  if (sdk) window.O2_RUM = { init: (options: Record<string, unknown>) => { inits.push(options) }, addAction: (name: string, detail: unknown) => { actions.push([name, detail]) } }
  appended[0]?.onload?.()
  const fire = (type: string, target: unknown) => { for (const handler of listeners[type] ?? []) handler({ target }) }
  return { appended, actions, inits, fire, run: () => vm.runInNewContext(render(), context) }
}

describe('the RUM page tag', () => {
  it('loads the pinned slim SDK and starts it with privacy-preserving settings', () => {
    const { appended, inits } = page([])
    expect(appended).toHaveLength(1)
    expect(appended[0]!.src).toBe('https://browsersdk.openobserve.ai/0.4.4/openobserve-rum-slim.js')
    expect(appended[0]!.async).toBe(true)
    expect(appended[0]!.integrity).toBe('sha384-fixture')
    expect(appended[0]!.crossOrigin).toBe('anonymous')
    expect(inits).toEqual([expect.objectContaining({
      proxy: `https://api.example.test/rum/i/${KEY}`,
      clientToken: 'htp',
      applicationId: '7b0d7f0e-5a43-4c57-9a4e-0d1c2b3a4f5e',
      service: 'www.example.com',
      sessionSampleRate: 100,
      sessionReplaySampleRate: 0,
      trackResources: false,
      trackLongTasks: true,
      trackUserInteractions: true,
      defaultPrivacyLevel: 'mask',
    })])
  })

  it('reports a form as started once, however often it is focused', () => {
    const contact = form({ id: 'contact' })
    const { actions, fire } = page([contact])
    fire('focusin', field(contact))
    fire('focusin', field(contact))
    expect(actions).toEqual([['form_start', { form: 'contact', path: '/contact' }]])
  })

  it('reports a submit', () => {
    const contact = form({ id: 'contact' })
    const { actions, fire } = page([contact])
    fire('submit', contact)
    expect(actions).toEqual([['form_submit', { form: 'contact', path: '/contact' }]])
  })

  it('labels a form by id, then name, then action path, then position', () => {
    const named = form({ name: 'signup' })
    const posted = form({ action: '/send?x=1' })
    const absolute = form({ action: 'https://forms.example.net/api/submit' })
    const bare = form({})
    const { actions, fire } = page([form({ id: 'first' }), named, posted, absolute, bare])
    for (const target of [named, posted, absolute, bare]) fire('submit', target)
    expect(actions.map(([, detail]) => (detail as { form: string }).form)).toEqual(['signup', '/send', '/api/submit', 'form-4'])
  })

  it('ignores focus outside a form and events that are not forms', () => {
    const { actions, fire } = page([])
    fire('focusin', field(null))
    fire('focusin', {})
    fire('submit', { tagName: 'DIV' })
    expect(actions).toEqual([])
  })

  it('does nothing when the SDK did not load', () => {
    const { actions, inits, fire } = page([form({ id: 'contact' })], false)
    fire('submit', form({ id: 'contact' }))
    expect(inits).toEqual([])
    expect(actions).toEqual([])
  })

  it('starts once when the tag is on the page twice', () => {
    const { appended, run } = page([])
    run()
    expect(appended).toHaveLength(1)
  })

  it('never reads what a visitor typed', () => {
    for (const forbidden of ['.value', 'FormData', 'elements', 'innerText', 'textContent', 'innerHTML', 'cookie', 'localStorage']) {
      expect(template).not.toContain(forbidden)
    }
  })
})
