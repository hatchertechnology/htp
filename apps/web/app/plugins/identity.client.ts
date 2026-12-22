import { UserManager, WebStorageStateStore, type User } from 'oidc-client-ts'
import { createDataClient } from '../utils/data-client'
import { AUTH_CALLBACK_PATH, IDENTITY_SCOPE, returnPathFromState, signInState, toAuthUser, type AuthUser } from '../utils/identity'

export type { AuthUser }

export default defineNuxtPlugin((nuxtApp) => {
  const config = useRuntimeConfig()
  const user = useState<AuthUser | null>('auth:user', () => null)
  const ready = useState('auth:ready', () => false)
  const origin = window.location.origin
  const manager = new UserManager({
    authority: config.public.identityIssuer,
    client_id: config.public.identityClientId,
    redirect_uri: `${origin}${AUTH_CALLBACK_PATH}`,
    post_logout_redirect_uri: `${origin}/`,
    response_type: 'code',
    scope: IDENTITY_SCOPE,
    automaticSilentRenew: true,
    userStore: new WebStorageStateStore({ store: window.localStorage }),
  })

  // Settles with the session the route middleware waits on. In the SSR build it
  // resolves from the app:mounted hook; in the static build, immediately.
  let settleSession: (value: AuthUser | null) => void = () => {}
  const authSession = new Promise<AuthUser | null>((resolve) => { settleSession = resolve })

  function setUser(next: AuthUser | null) {
    // A renewed token for the same person must not look like a new session.
    if (next?.id !== user.value?.id || next?.email !== user.value?.email) user.value = next
    ready.value = true
    settleSession(user.value)
  }

  // One silent renewal at a time; a refresh token must not be spent twice.
  let renewing: Promise<User | null> | null = null
  function renew(): Promise<User | null> {
    renewing ??= manager.signinSilent().catch(() => null).finally(() => { renewing = null })
    return renewing
  }

  async function currentUser(): Promise<User | null> {
    const stored = await manager.getUser()
    if (!stored) return null
    if (!stored.expired) return stored
    const renewed = await renew()
    return renewed && !renewed.expired ? renewed : null
  }

  async function accessToken(): Promise<string | null> {
    return (await currentUser())?.access_token ?? null
  }

  // Lets the API create the HTP account on first sign-in, before any direct
  // data call. The body is not used and a failure never ends the session.
  async function announce(token: string) {
    try {
      await fetch(`${String(config.public.apiBaseUrl).replace(/\/+$/, '')}/secured`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) })
    } catch { /* the next API call reports its own failure */ }
  }

  async function restoreSession() {
    try {
      const current = await currentUser()
      setUser(toAuthUser(current))
      if (current) void announce(current.access_token)
    } catch { setUser(null) }
  }

  manager.events.addUserLoaded((loaded) => { setUser(toAuthUser(loaded)) })
  manager.events.addUserUnloaded(() => { setUser(null) })
  manager.events.addAccessTokenExpired(() => { void currentUser().then((current) => { if (!current) setUser(null) }).catch(() => setUser(null)) })
  manager.events.addSilentRenewError(() => {
    void manager.getUser().then((stored) => { if (!stored || stored.expired) setUser(null) }).catch(() => setUser(null))
  })

  const identity = {
    manager,
    accessToken,
    signIn: (returnPath?: unknown) => manager.signinRedirect({ state: signInState(returnPath) }),
    // Finishes the redirect at /auth/callback and returns the validated return path.
    async completeSignIn(): Promise<string> {
      const signedIn = await manager.signinRedirectCallback()
      const next = toAuthUser(signedIn)
      if (!next) throw new Error('The sign-in response did not identify an account.')
      setUser(next)
      await announce(signedIn.access_token)
      return returnPathFromState(signedIn.state)
    },
    // Local sign-out: this browser forgets the session; the provider is not visited.
    async signOut() {
      await manager.removeUser()
      setUser(null)
    },
  }

  if (config.public.staticDashboard === true) {
    // Static build: ssr is off, so there is no hydration to protect. The first
    // route middleware runs before app:mounted and needs the session now.
    void restoreSession()
  } else {
    // Keep the server and initial client render identical. Restoring a browser
    // session before hydration can leave server-rendered form controls disabled.
    nuxtApp.hook('app:mounted', () => { void restoreSession() })
  }

  const data = createDataClient(config.public.dataUrl, accessToken)

  return { provide: { data, identity, authSession } }
})
