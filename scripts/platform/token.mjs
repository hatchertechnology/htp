// Mints a short-lived token for a local stack (scripts/platform/stack.sh).
//   node token.mjs <state-dir> user <htp-user-uuid> [seconds]   HTP-signed, acts as that user at the data API
//   node token.mjs <state-dir> service [seconds]                HTP-signed, service role
//   node token.mjs <state-dir> person <subject> [seconds]       stand-in identity provider token, as the API and dashboard receive
// Prints the token. The data API accepts all three; the API accepts only `person`
// tokens, and the subject needs an auth.users row (stack.sh person adds one).
// Local use only: the keys are the ones keys.mjs wrote to the state directory.
import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const ISSUER = 'https://idp.fixture.test', ROLE_CLAIM = 'urn:fixture:project:roles', ROLE = 'user'
// The dashboard's client id in harness builds (stack.sh web-env sets the same value).
export const DASHBOARD_CLIENT = 'local-dashboard'
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')

export function mint(state, kind, subject, seconds = 3600, extra = {}) {
  const audience = readFileSync(join(state, 'audience.txt'), 'utf8').trim()
  const signer = kind === 'person' ? 'idp' : 'htp'
  const claims = kind === 'person' ? { iss: ISSUER, sub: String(subject), [ROLE_CLAIM]: { [ROLE]: {} } }
    : kind === 'user' ? { iss: 'htp', htp_role: 'authenticated', sub: String(subject) }
    : kind === 'service' ? { iss: 'htp', htp_role: 'service_role' } : null
  if (!claims || (kind !== 'service' && !subject)) throw new Error('usage: token.mjs <state-dir> user <uuid> | service | person <subject> [seconds]')
  if (kind === 'user' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.sub)) throw new Error('user subject must be a uuid')
  const now = Math.floor(Date.now() / 1000)
  const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: `local-${signer}` })}.${b64({ ...claims, aud: [audience], iat: now, exp: now + Number(seconds), ...extra })}`
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), createPrivateKey(readFileSync(join(state, `${signer}-key.pem`)))).toString('base64url')}`
}

// The localStorage entry the dashboard's sign-in library keeps for a signed-in
// person, for browser checks: page.addInitScript(([k, v]) => localStorage.setItem(k, v), dashboardSession(token))
export function dashboardSession(personToken) {
  const claims = JSON.parse(Buffer.from(personToken.split('.')[1], 'base64url'))
  return [`oidc.user:${ISSUER}:${DASHBOARD_CLIENT}`, JSON.stringify({ access_token: personToken, token_type: 'Bearer', scope: 'openid profile email offline_access', profile: { sub: claims.sub, iss: claims.iss }, expires_at: claims.exp })]
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [state, kind, ...rest] = process.argv.slice(2)
  try {
    const [subject, seconds] = kind === 'service' ? [undefined, rest[0]] : rest
    process.stdout.write(mint(state, kind, subject, seconds ?? 3600))
  } catch (error) { console.error(error.message); process.exit(2) }
}
