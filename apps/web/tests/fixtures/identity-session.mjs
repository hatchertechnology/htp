// Shared sign-in helpers for the browser fixtures that drive the built static
// dashboard. The dashboard signs in with OpenID Connect (oidc-client-ts): the
// session is one localStorage entry, and the identity provider is contacted
// only to start a sign-in or to finish one at /auth/callback. Everything here
// is synthetic; no request reaches the real provider.
export const IDENTITY_ISSUER = 'https://id.hatchtech.dev'
export const IDENTITY_CLIENT_ID = '405005938446106920'
export const IDENTITY_HOST = new URL(IDENTITY_ISSUER).hostname
export const IDENTITY_STORAGE_KEY = `oidc.user:${IDENTITY_ISSUER}:${IDENTITY_CLIENT_ID}`
export const IDENTITY_SCOPE = 'openid profile email offline_access'
export const API_HOST = 'htp-api.hatchtech.dev'
export const DATA_HOST = 'htp-data.hatchtech.dev'

// Playwright's own browsers are optional: HTP_FIXTURE_CHROME names a system
// Chrome/Chromium binary to use instead.
export function launchOptions(extra = {}) {
  const executablePath = process.env.HTP_FIXTURE_CHROME
  return { headless: true, ...(executablePath ? { executablePath } : {}), ...extra }
}

// The access token is opaque to the dashboard; it is only forwarded as a bearer.
export const accessTokenFor = sub => `fixture-access-token.${sub}`

// The stored oidc-client-ts user. `now` lets a fixture with a fake clock keep
// the session valid at the installed time.
export function identityUser(sub, email, { now = Date.now(), lifetimeSeconds = 7 * 86400 } = {}) {
  return {
    access_token: accessTokenFor(sub),
    token_type: 'Bearer',
    scope: IDENTITY_SCOPE,
    profile: { sub, email },
    expires_at: Math.floor(now / 1000) + lifetimeSeconds,
  }
}

// Signs the page (or every page of the context) in before any app code runs.
export function seedIdentity(target, sub, email, options) {
  return target.addInitScript(({ key, value }) => localStorage.setItem(key, value), { key: IDENTITY_STORAGE_KEY, value: JSON.stringify(identityUser(sub, email, options)) })
}

const unsignedJwt = claims => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`

// A stand-in identity provider for `page.route`. Call it first in a route
// handler; it returns true when it answered the request.
//   - discovery document
//   - authorization endpoint: answers with the redirect back to the
//     dashboard's registered callback, carrying the sign-in state
//   - token endpoint: issues the session for `account()`
// `account` returns the { sub, email } that signs in. `seen` (optional array)
// records the authorization requests for assertions.
export function identityProvider({ account, seen = [], now = () => Date.now() }) {
  return async function answer(route, url) {
    if (url.hostname !== IDENTITY_HOST) return false
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
    if (url.pathname === '/.well-known/openid-configuration') {
      await json({
        issuer: IDENTITY_ISSUER,
        authorization_endpoint: `${IDENTITY_ISSUER}/oauth/v2/authorize`,
        token_endpoint: `${IDENTITY_ISSUER}/oauth/v2/token`,
        userinfo_endpoint: `${IDENTITY_ISSUER}/oidc/v1/userinfo`,
        end_session_endpoint: `${IDENTITY_ISSUER}/oidc/v1/end_session`,
        jwks_uri: `${IDENTITY_ISSUER}/oauth/v2/keys`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: IDENTITY_SCOPE.split(' '),
      })
      return true
    }
    if (url.pathname === '/oauth/v2/authorize') {
      const query = Object.fromEntries(url.searchParams)
      seen.push(query)
      const back = new URL(query.redirect_uri)
      back.searchParams.set('code', 'fixture-code')
      back.searchParams.set('state', query.state)
      await route.fulfill({ status: 302, headers: { location: back.href } })
      return true
    }
    if (url.pathname === '/oauth/v2/token') {
      const { sub, email } = account()
      const at = Math.floor(now() / 1000)
      await json({
        access_token: accessTokenFor(sub),
        token_type: 'Bearer',
        expires_in: 7 * 86400,
        scope: IDENTITY_SCOPE,
        id_token: unsignedJwt({ iss: IDENTITY_ISSUER, aud: IDENTITY_CLIENT_ID, sub, email, iat: at, exp: at + 3600 }),
      })
      return true
    }
    await json({ error: 'not available in this fixture' }, 404)
    return true
  }
}
