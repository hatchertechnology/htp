import type { AuthUser } from '../utils/identity'

type SessionResolver = Promise<AuthUser | null>

export function useAuth() {
  const nuxtApp = useNuxtApp()
  const user = useState<AuthUser | null>('auth:user', () => null)
  const ready = useState('auth:ready', () => false)

  // The current access token, renewed silently when it has expired.
  async function accessToken(): Promise<string | null> {
    return nuxtApp.$identity.accessToken()
  }

  // Route middleware runs before `app:mounted` (and before auth:ready in the
  // static build), so it waits on the plugin's session resolver instead of the flag.
  async function resolveSession(): Promise<AuthUser | null> {
    if (ready.value) return user.value
    const pending = (nuxtApp as unknown as { $authSession?: SessionResolver }).$authSession
    if (!pending) return user.value
    try { return await pending } catch { return null }
  }

  // Leaves for the identity provider; the return path rides in the sign-in state.
  async function signIn(returnPath?: string): Promise<void> {
    await nuxtApp.$identity.signIn(returnPath)
  }

  async function signOut(): Promise<{ error: string | null }> {
    try {
      await nuxtApp.$identity.signOut()
      user.value = null
      ready.value = true
      return { error: null }
    } catch {
      return { error: 'Could not sign out. Please try again.' }
    }
  }

  return { user, ready, accessToken, resolveSession, signIn, signOut }
}
