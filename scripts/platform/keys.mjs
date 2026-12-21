// Generates the local stack's signing keys and the key set PostgREST trusts.
//   node keys.mjs <state-dir> <audience>
// Writes htp-key.pem (HTP's own signer), idp-key.pem (stand-in identity
// provider), jwks.json (both public keys) and audience.txt. Local use only.
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [dir, audience] = process.argv.slice(2)
if (!dir || !audience) { console.error('usage: keys.mjs <state-dir> <audience>'); process.exit(2) }
const keys = []
for (const kid of ['htp', 'idp']) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  writeFileSync(join(dir, `${kid}-key.pem`), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  keys.push({ ...publicKey.export({ format: 'jwk' }), kid: `local-${kid}`, use: 'sig', alg: 'RS256' })
}
writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys }))
writeFileSync(join(dir, 'audience.txt'), audience)
