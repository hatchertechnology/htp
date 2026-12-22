import { safeReturnPath } from '#shared/utils/return-path'

// The dashboard's view of a signed-in person. `id` is the provider's subject.
export type AuthUser = { id: string; email: string | null; is_anonymous?: boolean }

export const AUTH_CALLBACK_PATH = '/auth/callback'
export const IDENTITY_SCOPE = 'openid profile email offline_access'

type ProviderUser = { profile?: { sub?: unknown; email?: unknown } } | null | undefined

export function toAuthUser(source: ProviderUser): AuthUser | null {
  const sub = source?.profile?.sub
  if (typeof sub !== 'string' || !sub) return null
  const email = source?.profile?.email
  return { id: sub, email: typeof email === 'string' && email ? email : null, is_anonymous: false }
}

// The return path travels in the sign-in state, which stays in this browser.
// It is validated on the way in and again on the way out; anything that is not
// a same-origin path (or is the callback itself) becomes the overview.
export function returnPathFrom(value: unknown): string {
  const path = safeReturnPath(value)
  if (!path || path.split(/[?#]/)[0]!.replace(/\/+$/, '').toLowerCase() === AUTH_CALLBACK_PATH) return '/'
  return path
}

export function signInState(returnPath: unknown): { returnPath: string } {
  return { returnPath: returnPathFrom(returnPath) }
}

export function returnPathFromState(state: unknown): string {
  return returnPathFrom(state && typeof state === 'object' ? (state as { returnPath?: unknown }).returnPath : null)
}
