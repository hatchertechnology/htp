import { afterEach, expect, it, vi } from 'vitest'

type Handler = (value?: unknown) => void
const sdk = vi.hoisted(() => ({
  settings: [] as Record<string, unknown>[],
  handlers: {} as Record<string, Handler>,
  getUser: vi.fn(), signinSilent: vi.fn(), signinRedirect: vi.fn(), signinRedirectCallback: vi.fn(), removeUser: vi.fn(),
}))
vi.mock('oidc-client-ts', () => ({
  WebStorageStateStore: class { constructor(public options: unknown) {} },
  UserManager: class {
    events = {
      addUserLoaded: (fn: Handler) => { sdk.handlers.loaded = fn },
      addUserUnloaded: (fn: Handler) => { sdk.handlers.unloaded = fn },
      addAccessTokenExpired: (fn: Handler) => { sdk.handlers.expired = fn },
      addSilentRenewError: (fn: Handler) => { sdk.handlers.renewError = fn },
    }
    constructor(settings: Record<string, unknown>) { sdk.settings.push(settings) }
    getUser = sdk.getUser; signinSilent = sdk.signinSilent; signinRedirect = sdk.signinRedirect
    signinRedirectCallback = sdk.signinRedirectCallback; removeUser = sdk.removeUser
  },
}))

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); sdk.settings.length = 0; sdk.handlers = {} })

const session = (sub: string, extra: Record<string, unknown> = {}) => ({ access_token: `token-${sub}`, expired: false, profile: { sub, email: `${sub}@example.invalid` }, ...extra })
const authUser = (sub: string) => ({ id: sub, email: `${sub}@example.invalid`, is_anonymous: false })
type Identity = { accessToken(): Promise<string | null>; signIn(path?: unknown): Promise<void>; completeSignIn(): Promise<string>; signOut(): Promise<void> }
type Data = { from(table: string): any; rpc(name: string, args?: Record<string, unknown>): any; functions: { invoke(name: string, options?: { body?: unknown }): Promise<{ data: any; error: any }> } }

async function runPlugin(publicConfig: Record<string, unknown> = {}) {
  const states = new Map<string, { value: unknown }>()
  const hooks = new Map<string, () => void>()
  const fetch = vi.fn(async (..._args: unknown[]) => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }))
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0 }
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('window', { location: { origin: 'https://htp.example' }, localStorage: storage })
  vi.stubGlobal('defineNuxtPlugin', (factory: unknown) => factory)
  vi.stubGlobal('useRuntimeConfig', () => ({ public: { identityIssuer: 'https://id.example', identityClientId: 'client-1', dataUrl: 'https://data.example', apiBaseUrl: 'https://api.example', ...publicConfig } }))
  vi.stubGlobal('useState', (key: string, initial: () => unknown) => {
    if (!states.has(key)) states.set(key, { value: initial() })
    return states.get(key)
  })
  const { default: plugin } = await import('../app/plugins/identity.client')
  const factory = plugin as unknown as (app: unknown) => { provide: { data: Data; identity: Identity; authSession: Promise<unknown> } }
  const result = factory({ hook: (name: string, callback: () => void) => hooks.set(name, callback) })
  return { states, hooks, fetch, ...result.provide }
}
const header = (call: unknown[], name: string) => new Headers((call[1] as RequestInit).headers).get(name)

it('configures a code-flow client that keeps its session across reloads', async () => {
  sdk.getUser.mockResolvedValue(null)
  await runPlugin({ staticDashboard: true })
  expect(sdk.settings[0]).toMatchObject({
    authority: 'https://id.example', client_id: 'client-1', response_type: 'code', automaticSilentRenew: true,
    redirect_uri: 'https://htp.example/auth/callback', post_logout_redirect_uri: 'https://htp.example/',
    scope: 'openid profile email offline_access',
  })
  expect((sdk.settings[0]!.userStore as { options: { store: unknown } }).options.store).toBe(window.localStorage)
})

it('restores the static build session immediately, without waiting for app:mounted', async () => {
  sdk.getUser.mockResolvedValue(session('static-user'))
  const t = await runPlugin({ staticDashboard: true })
  expect(sdk.getUser).toHaveBeenCalledOnce()
  expect(t.hooks.has('app:mounted')).toBe(false)
  await expect(t.authSession).resolves.toEqual(authUser('static-user'))
  expect(t.states.get('auth:ready')?.value).toBe(true)
  expect(t.states.get('auth:user')?.value).toEqual(authUser('static-user'))

  // One authenticated account call follows the restore; its body is ignored.
  await vi.waitFor(() => expect(t.fetch).toHaveBeenCalledOnce())
  expect(t.fetch.mock.calls[0]![0]).toBe('https://api.example/secured')
  expect(header(t.fetch.mock.calls[0]!, 'Authorization')).toBe('Bearer token-static-user')

  sdk.handlers.unloaded!()
  expect(t.states.get('auth:user')?.value).toBeNull()
  sdk.handlers.loaded!(session('static-user'))
  expect(t.states.get('auth:user')?.value).toEqual(authUser('static-user'))
  expect(t.states.get('auth:ready')?.value).toBe(true)
})

it('keeps the same user object when a renewed token arrives for the same person', async () => {
  sdk.getUser.mockResolvedValue(session('owner'))
  const t = await runPlugin({ staticDashboard: true })
  await t.authSession
  const before = t.states.get('auth:user')?.value
  sdk.handlers.loaded!(session('owner', { access_token: 'renewed' }))
  expect(t.states.get('auth:user')?.value).toBe(before)
})

it('settles the static resolver with null when no session is stored, and makes no account call', async () => {
  sdk.getUser.mockResolvedValue(null)
  const t = await runPlugin({ staticDashboard: true })
  await expect(t.authSession).resolves.toBeNull()
  expect(t.states.get('auth:ready')?.value).toBe(true)
  expect(t.states.get('auth:user')?.value).toBeNull()
  expect(t.fetch).not.toHaveBeenCalled()
})

it('keeps the session when the account call fails', async () => {
  sdk.getUser.mockResolvedValue(session('owner'))
  const t = await runPlugin({ staticDashboard: true })
  t.fetch.mockRejectedValue(new Error('offline'))
  await expect(t.authSession).resolves.toEqual(authUser('owner'))
  await vi.waitFor(() => expect(t.fetch).toHaveBeenCalled())
  await Promise.resolve()
  expect(t.states.get('auth:user')?.value).toEqual(authUser('owner'))
})

it('renews an expired stored session once, and signs out when renewal fails', async () => {
  sdk.getUser.mockResolvedValue(session('owner', { expired: true }))
  sdk.signinSilent.mockResolvedValue(session('owner', { access_token: 'fresh' }))
  const renewed = await runPlugin({ staticDashboard: true })
  await expect(renewed.authSession).resolves.toEqual(authUser('owner'))
  expect(sdk.signinSilent).toHaveBeenCalledOnce()

  vi.clearAllMocks()
  sdk.getUser.mockResolvedValue(session('owner', { expired: true }))
  sdk.signinSilent.mockRejectedValue(new Error('refresh token revoked'))
  const ended = await runPlugin({ staticDashboard: true })
  await expect(ended.authSession).resolves.toBeNull()
  await expect(ended.identity.accessToken()).resolves.toBeNull()
})

it('ends the session on a silent renew error only once the token has expired', async () => {
  sdk.getUser.mockResolvedValue(session('owner'))
  const t = await runPlugin({ staticDashboard: true })
  await t.authSession
  sdk.handlers.renewError!(new Error('network'))
  await Promise.resolve(); await Promise.resolve()
  expect(t.states.get('auth:user')?.value).toEqual(authUser('owner'))
  sdk.getUser.mockResolvedValue(session('owner', { expired: true }))
  sdk.handlers.renewError!(new Error('invalid_grant'))
  await vi.waitFor(() => expect(t.states.get('auth:user')?.value).toBeNull())
})

it('keeps the SSR build deferred until app:mounted and resolves the middleware promise there', async () => {
  sdk.getUser.mockResolvedValue(session('ssr-user'))
  const t = await runPlugin()
  expect(sdk.getUser).not.toHaveBeenCalled()
  expect(t.states.get('auth:ready')?.value).toBe(false)
  t.hooks.get('app:mounted')!()
  await vi.waitFor(() => expect(t.states.get('auth:ready')?.value).toBe(true))
  await expect(t.authSession).resolves.toEqual(authUser('ssr-user'))
})

it('carries only a validated return path through the sign-in state', async () => {
  sdk.getUser.mockResolvedValue(null)
  const t = await runPlugin({ staticDashboard: true })
  await t.identity.signIn('/websites?tab=x')
  expect(sdk.signinRedirect).toHaveBeenLastCalledWith({ state: { returnPath: '/websites?tab=x' } })
  for (const bad of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)', '/sign-in', '/auth/callback?code=x', undefined]) {
    await t.identity.signIn(bad)
    expect(sdk.signinRedirect, String(bad)).toHaveBeenLastCalledWith({ state: { returnPath: '/' } })
  }
})

it('completes sign-in, makes the account call, and validates the returned state again', async () => {
  sdk.getUser.mockResolvedValue(null)
  const t = await runPlugin({ staticDashboard: true })
  await t.authSession
  sdk.signinRedirectCallback.mockResolvedValue(session('owner', { state: { returnPath: '/websites?tab=x' } }))
  await expect(t.identity.completeSignIn()).resolves.toBe('/websites?tab=x')
  expect(t.states.get('auth:user')?.value).toEqual(authUser('owner'))
  expect(t.fetch.mock.calls.map(call => call[0])).toEqual(['https://api.example/secured'])
  expect(header(t.fetch.mock.calls[0]!, 'Authorization')).toBe('Bearer token-owner')

  // A tampered stored state can never leave the origin.
  for (const state of [{ returnPath: 'https://evil.test' }, { returnPath: '//evil.test' }, { returnPath: '/SIGN-IN' }, { returnPath: 7 }, 'https://evil.test', null, undefined]) {
    sdk.signinRedirectCallback.mockResolvedValue(session('owner', { state }))
    await expect(t.identity.completeSignIn(), JSON.stringify(state)).resolves.toBe('/')
  }
  // The account call failing does not fail the sign-in.
  t.fetch.mockRejectedValue(new Error('offline'))
  sdk.signinRedirectCallback.mockResolvedValue(session('owner', { state: { returnPath: '/connections' } }))
  await expect(t.identity.completeSignIn()).resolves.toBe('/connections')
})

it('signs out locally, without visiting the provider', async () => {
  sdk.getUser.mockResolvedValue(session('owner'))
  const t = await runPlugin({ staticDashboard: true })
  await t.authSession
  await t.identity.signOut()
  expect(sdk.removeUser).toHaveBeenCalledOnce()
  expect(t.states.get('auth:user')?.value).toBeNull()
})

it('sends data requests with the current bearer and no API key', async () => {
  sdk.getUser.mockResolvedValue(session('owner'))
  const t = await runPlugin({ staticDashboard: true })
  await vi.waitFor(() => expect(t.fetch).toHaveBeenCalledOnce())
  t.fetch.mockClear()
  await t.data.from('website_forms').select('id').eq('website_id', 'w1')
  await t.data.rpc('audit_event_history', { p_website_id: 'w1' })
  const [read, call] = t.fetch.mock.calls
  expect(String(read![0])).toBe('https://data.example/rest/v1/website_forms?select=id&website_id=eq.w1')
  expect(String(call![0])).toBe('https://data.example/rest/v1/rpc/audit_event_history')
  expect((call![1] as RequestInit).method).toBe('POST')
  for (const request of [read!, call!]) {
    expect(header(request, 'Authorization')).toBe('Bearer token-owner')
    expect(header(request, 'apikey')).toBeNull()
  }
  // The token is read at call time, so a renewal is picked up.
  sdk.getUser.mockResolvedValue(session('owner', { access_token: 'renewed' }))
  await t.data.from('website_forms').select('id')
  expect(header(t.fetch.mock.calls[2]!, 'Authorization')).toBe('Bearer renewed')
})
