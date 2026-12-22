import * as vue from 'vue'
const { ref, createApp, defineComponent, h } = vue
const params = new URLSearchParams(location.search)
const user = ref<{ id: string; is_anonymous: boolean } | null>({ id: 'fixture-owner', is_anonymous: false })
const calls: unknown[] = []
let fail = false
let held = params.get('hold') ?? '', release: (() => void) | null = null
async function pause(name: string) { if (held === name) await new Promise<void>(resolve => { release = resolve }) }
const site = '10000000-0000-0000-0000-000000000001', host = '30000000-0000-0000-0000-000000000001'
// Stands in for the API's owner routes. Every call must carry the bearer and must not retry.
async function api(url: string, options: { method?: string; body?: unknown; headers?: Record<string, string>; retry?: number } = {}) {
  const path = new URL(url).pathname
  if (new URL(url).origin !== 'https://api.example.test' || options.headers?.Authorization !== 'Bearer fixture-token' || options.retry !== 0) throw Error('unexpected request')
  if (path === `/websites/${site}/forms/pilot-eligibility`) { await pause('eligibility'); return { eligible: params.get('eligible') !== 'no' } }
  if (options.method !== 'POST') throw Error('unexpected method')
  if (path === `/websites/${site}/forms/host-verifications`) { calls.push(['begin', options.body]); await pause('begin'); if (fail) throw Error('failure'); return { host_id: host, txt_name: '_htp-verification.www.example.test', txt_value: 'htp-verification=' + 'a'.repeat(64) } }
  if (path === `/forms/host-verifications/${host}/confirm`) { calls.push(['confirm', options.body]); await pause('confirm'); if (fail) throw Error('failure'); return { verified: true, host_id: host } }
  throw Error('unexpected path')
}
Object.assign(globalThis, vue, { verificationFixture: { calls, fail: (v: boolean) => { fail = v }, signOut: () => { user.value = null }, signIn: (id: string) => { user.value = { id, is_anonymous: false } }, hold: (name: string) => { held = name }, release: () => { held = ''; release?.(); release = null }, waiting: () => !!release }, useRuntimeConfig: () => ({ public: { apiBaseUrl: 'https://api.example.test' } }), useAuth: () => ({ user, accessToken: async () => user.value ? 'fixture-token' : null }), $fetch: api })
const { default: Component } = await import('../../app/components/WebsiteFormVerification.vue')
const app = createApp(Component, { websiteId: site, fqdn: 'www.example.test' })
app.component('UButton', defineComponent({ inheritAttrs: false, setup(_, { slots, attrs }) { return () => h('button', attrs, slots.default?.()) } }))
app.mount('#app')
