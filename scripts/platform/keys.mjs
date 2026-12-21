// Generates the local stack's signing keys and the key set PostgREST trusts.
//   node keys.mjs <state-dir> <audience>
// Writes htp-key.pem (HTP's own signer), idp-key.pem (stand-in identity
// provider), jwks.json (both public keys), idp-jwks.json (the provider's only), audience.txt and service-token.txt
// (the service-role token the API and function service present). Local use only.
import { generateKeyPairSync, sign } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir, audience] = process.argv.slice(2)
if (!dir || !audience) { console.error('usage: keys.mjs <state-dir> <audience>'); process.exit(2) }
const keys = []
let htpKey
for (const kid of ['htp', 'idp']) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  writeFileSync(join(dir, `${kid}-key.pem`), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  if (kid === 'htp') htpKey = privateKey
  keys.push({ ...publicKey.export({ format: 'jwk' }), kid: `local-${kid}`, use: 'sig', alg: 'RS256' })
}
writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys }))
writeFileSync(join(dir, 'idp-jwks.json'), JSON.stringify({ keys: keys.filter(key => key.kid === 'local-idp') }))
writeFileSync(join(dir, 'audience.txt'), audience)
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const now = Math.floor(Date.now() / 1000)
const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'local-htp' })}.${b64({ iss: 'htp', htp_role: 'service_role', aud: [audience], iat: now, exp: now + 86_400 })}`
writeFileSync(join(dir, 'service-token.txt'), `${body}.${sign('RSA-SHA256', Buffer.from(body), htpKey).toString('base64url')}`, { mode: 0o600 })
