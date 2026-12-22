// End to end: the Rust API and the data API accept the same identity-provider
// token and agree on who the person is. Run with: scripts/platform/stack.sh check-api
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, sign as rsaSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const state = process.env.HTP_STACK_STATE, api = process.env.HTP_STACK_API, data = `${process.env.HTP_STACK_URL}/rest/v1`
const psqlCommand = process.env.HTP_STACK_PSQL.split(' ')
const audience = readFileSync(join(state, 'audience.txt'), 'utf8')
const idp = createPrivateKey(readFileSync(join(state, 'idp-key.pem')))
const ISSUER = 'https://idp.fixture.test', ROLE_CLAIM = 'urn:fixture:project:roles'
const subject = `40496${Date.now()}`, fqdn = `signin-${Date.now()}.example.com`

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
function token(claims = {}) {
  const now = Math.floor(Date.now() / 1000)
  const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'local-idp' })}.${b64({ iss: ISSUER, sub: subject, aud: ['some-client', audience], iat: now, exp: now + 300, [ROLE_CLAIM]: { user: {} }, ...claims })}`
  return `${body}.${rsaSign('RSA-SHA256', Buffer.from(body), idp).toString('base64url')}`
}
function psql(sql) {
  const result = spawnSync(psqlCommand[0], [...psqlCommand.slice(1), '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}
const bearer = value => ({ Authorization: `Bearer ${value}`, 'Content-Type': 'application/json' })

test('a signed-out caller is pointed at the identity provider', async () => {
  const response = await fetch(`${api}/secured`)
  assert.equal(response.status, 401)
  assert.match(response.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp\/secured"/)
  const metadata = await (await fetch(`${api}/.well-known/oauth-protected-resource`)).json()
  assert.deepEqual(metadata.authorization_servers, [ISSUER])
})

test('tokens for another audience or issuer are refused by the API', async () => {
  for (const claims of [{ aud: ['some-client'] }, { iss: 'https://other-idp.example' }, { exp: Math.floor(Date.now() / 1000) - 60 }]) {
    assert.equal((await fetch(`${api}/secured`, { headers: bearer(token(claims)) })).status, 401)
  }
})

test('a person without the granted role is refused and gets no account', async () => {
  const response = await fetch(`${api}/secured`, { headers: bearer(token({ [ROLE_CLAIM]: undefined })) })
  assert.equal(response.status, 403)
  assert.equal(psql(`select count(*) from auth.users where subject = '${subject}'`), '0')
})

test('first sign-in creates the account; the API and data API see the same owner', async () => {
  assert.equal(psql(`select count(*) from auth.users where subject = '${subject}'`), '0')
  assert.equal((await fetch(`${api}/secured`, { headers: bearer(token()) })).status, 200)
  const user = psql(`select id from auth.users where issuer = '${ISSUER}' and subject = '${subject}'`)
  assert.match(user, /^[0-9a-f-]{36}$/)

  const created = await fetch(`${api}/websites`, { method: 'POST', headers: bearer(token()), body: JSON.stringify({ fqdn }) })
  assert.ok(created.ok, `${created.status} ${await created.clone().text()}`)
  const listed = await (await fetch(`${api}/websites`, { headers: bearer(token()) })).json()
  assert.ok(JSON.stringify(listed).includes(fqdn), JSON.stringify(listed))

  // The same token, sent straight to the data API, resolves to the same owner.
  const rows = await (await fetch(`${data}/websites?select=fqdn,owner_id&fqdn=eq.${fqdn}`, { headers: bearer(token()) })).json()
  assert.deepEqual(rows, [{ fqdn, owner_id: user }])
  assert.equal(psql(`select count(*) from auth.users where subject = '${subject}'`), '1')
  psql(`delete from public.websites where fqdn = '${fqdn}'; delete from auth.users where subject = '${subject}';`)
})
