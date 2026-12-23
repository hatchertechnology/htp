// Checks the data platform's identity rules against a running local stack
// (scripts/platform/stack.sh up). Run with: scripts/platform/stack.sh check
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, generateKeyPairSync, sign as rsaSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const state = process.env.HTP_STACK_STATE, base = `${process.env.HTP_STACK_URL}/rest/v1`
const psqlCommand = process.env.HTP_STACK_PSQL.split(' ')
const audience = readFileSync(join(state, 'audience.txt'), 'utf8')
const key = name => createPrivateKey(readFileSync(join(state, `${name}-key.pem`)))
const IDP = 'https://idp.fixture.test'
const OWNER = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222'
// Shaped like the identity provider's tokens: numeric subject, array audience, no role.
const OWNER_SUBJECT = '404961330831884999', OTHER_SUBJECT = '404961330831884555'

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
function token(signer, claims, privateKey = key(signer)) {
  const now = Math.floor(Date.now() / 1000)
  const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: `local-${signer}` })}.${b64({ aud: ['some-client', audience], iat: now, nbf: now - 5, exp: now + 300, ...claims })}`
  return `${body}.${rsaSign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`
}
const ROLE_CLAIM = 'urn:fixture:project:roles'
const person = (subject, extra = {}) => token('idp', { iss: IDP, sub: subject, [ROLE_CLAIM]: { user: {} }, ...extra })
const service = (extra = {}) => token('htp', { iss: 'htp', htp_role: 'service_role', ...extra })
function psql(sql) {
  const result = spawnSync(psqlCommand[0], [...psqlCommand.slice(1), '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}
async function call(path, bearer, init = {}) {
  const response = await fetch(`${base}${path}`, { ...init, headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), 'Content-Type': 'application/json', ...init.headers } })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}
const identity = bearer => call('/rpc/platform_check_identity', bearer, { method: 'POST', body: '{}' })
async function reload(kind) { psql(`notify pgrst, 'reload ${kind}'`); await sleep(1500) }

before(async () => {
  psql(`
    insert into auth.identity_requirements (issuer, role_claim, role) values ('${IDP}', '${ROLE_CLAIM}', 'user') on conflict (issuer) do update set role_claim = excluded.role_claim, role = excluded.role;
    insert into auth.users (id, issuer, subject) values ('${OWNER}', '${IDP}', '${OWNER_SUBJECT}'), ('${OTHER}', '${IDP}', '${OTHER_SUBJECT}') on conflict do nothing;
    insert into public.websites (owner_id, fqdn) values ('${OWNER}', 'mine.example.com'), ('${OTHER}', 'theirs.example.com') on conflict do nothing;
    create or replace function public.platform_check_identity() returns jsonb language sql stable as
      $$ select jsonb_build_object('role', current_user, 'uid', auth.uid(), 'anonymous', auth.jwt()->>'is_anonymous') $$;`)
  await reload('schema')
})
after(() => { psql(`drop function if exists public.platform_check_identity(); delete from public.websites where fqdn in ('mine.example.com','theirs.example.com'); delete from auth.users where issuer = '${IDP}';`) })

test('the gateway serves PostgREST under /rest/v1 and nothing else', async () => {
  assert.equal((await fetch(`${base}/`)).status, 200)
  assert.equal((await fetch(`${process.env.HTP_STACK_URL}/websites`)).status, 404)
})

test('a person with an HTP account is authenticated as their HTP user id', async () => {
  const who = await identity(person(OWNER_SUBJECT))
  assert.deepEqual(who.body, { role: 'authenticated', uid: OWNER, anonymous: 'false' })
  // Reads run in a read-only transaction; the mapping must not need a write.
  const sites = await call('/websites?select=fqdn', person(OWNER_SUBJECT))
  assert.deepEqual(sites, { status: 200, body: [{ fqdn: 'mine.example.com' }] })
})

test('a user token signed by HTP acts as that user and nobody else', async () => {
  // The API mints these for callers whose provider token is opaque (agents).
  const minted = token('htp', { iss: 'htp', htp_role: 'authenticated', sub: OWNER })
  assert.deepEqual((await identity(minted)).body, { role: 'authenticated', uid: OWNER, anonymous: 'false' })
  assert.deepEqual(await call('/websites?select=fqdn', minted), { status: 200, body: [{ fqdn: 'mine.example.com' }] })
  // The same claims signed by the identity provider's key name no role and no account.
  const forged = token('idp', { iss: 'htp', htp_role: 'authenticated', sub: OWNER })
  const refused = async bearer => assert.ok([401, 403].includes((await identity(bearer)).status))
  assert.ok([401, 403].includes((await call('/websites?select=fqdn', forged)).status))
  await refused(forged)
  await refused(token('idp', { iss: 'htp', htp_role: 'service_role' }))
  await refused(token('idp', { iss: 'htp', sub: OWNER }))
  // Naming HTP's key id while signing with the provider's key fails signature verification.
  assert.equal((await identity(token('htp', { iss: 'htp', htp_role: 'service_role' }, key('idp')))).status, 401)
})

test('ownership rules apply to the mapped user', async () => {
  const removed = await call('/websites?fqdn=eq.theirs.example.com', person(OWNER_SUBJECT), { method: 'DELETE', headers: { Prefer: 'return=representation' } })
  assert.deepEqual(removed.body, [])
  assert.equal(psql(`select count(*) from public.websites where fqdn = 'theirs.example.com'`), '1')
})

test('a verified token without an HTP account stays signed out', async () => {
  for (const bearer of [person('404961330831880000'), token('idp', { iss: 'https://other-idp.example', sub: OWNER_SUBJECT }), undefined]) {
    assert.deepEqual((await identity(bearer)).body, { role: 'anon', uid: null, anonymous: 'false' })
    assert.equal((await call('/websites?select=fqdn', bearer)).status, 401)
  }
})

test('tokens that fail verification are refused', async () => {
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
  const refused = [
    person(OWNER_SUBJECT, { aud: ['some-client'] }),
    person(OWNER_SUBJECT, { exp: Math.floor(Date.now() / 1000) - 60 }),
    token('idp', { iss: IDP, sub: OWNER_SUBJECT }, stranger),
    token('htp', { iss: 'htp', htp_role: 'service_role' }, stranger),
  ]
  for (const bearer of refused) assert.equal((await identity(bearer)).status, 401)
})

test('only HTP\'s own issuer can name a database role', async () => {
  // Signed by a key PostgREST trusts, but not HTP's issuer: must not become service_role.
  for (const role of ['service_role', 'authenticated']) {
    const forged = await call('/websites?select=fqdn', person(OWNER_SUBJECT, { htp_role: role }))
    assert.equal(forged.status, 403, JSON.stringify(forged.body))
  }
  const all = await call('/websites?select=fqdn&order=fqdn', service())
  assert.deepEqual(all.body, [{ fqdn: 'mine.example.com' }, { fqdn: 'theirs.example.com' }])
  assert.equal((await identity(service())).body.role, 'service_role')
  assert.equal((await identity(service({ sub: OWNER }))).body.uid, OWNER)
})

test('ensure_user creates an account once and only for the service role', async () => {
  const args = { method: 'POST', body: JSON.stringify({ p_issuer: IDP, p_subject: '404961330831887777', p_email: 'new@example.test' }) }
  const first = await call('/rpc/ensure_user', service(), args)
  assert.equal(first.status, 200); assert.match(first.body, /^[0-9a-f-]{36}$/)
  assert.equal((await call('/rpc/ensure_user', service(), args)).body, first.body)
  assert.equal((await identity(person('404961330831887777'))).body.uid, first.body)
  for (const bearer of [person(OWNER_SUBJECT), undefined]) assert.ok([401, 403, 404].includes((await call('/rpc/ensure_user', bearer, args)).status))
})

test('the provider key set is replaced through the data API without a restart', async () => {
  const provider = JSON.parse(readFileSync(join(state, 'jwks.json'), 'utf8')).keys.filter(item => item.kid !== 'local-htp')
  const set = async keys => {
    const response = await call('/rpc/platform_set_identity_keys', service(), { method: 'POST', body: JSON.stringify({ p_keys: keys }) })
    await reload('config')
    return response
  }
  try {
    assert.equal((await set([])).body, 0)
    assert.equal((await identity(person(OWNER_SUBJECT))).status, 401)
    // HTP's own key is never removed, so the service token still works.
    assert.equal((await identity(service())).status, 200)
  } finally { assert.equal((await set(provider)).body, provider.length) }
  assert.equal((await identity(person(OWNER_SUBJECT))).body.uid, OWNER)
})

test('the provider key set is refused from other callers and when it is unsafe', async () => {
  const provider = JSON.parse(readFileSync(join(state, 'jwks.json'), 'utf8')).keys.filter(item => item.kid !== 'local-htp')
  for (const bearer of [person(OWNER_SUBJECT), undefined]) {
    assert.ok([401, 403, 404].includes((await call('/rpc/platform_set_identity_keys', bearer, { method: 'POST', body: JSON.stringify({ p_keys: provider }) })).status))
  }
  const unsafe = [
    [{ ...provider[0], d: 'private-part' }],
    [{ ...provider[0], kid: 'local-htp' }],
    [{ ...provider[0], kty: 'oct' }],
    [{ kty: 'RSA', kid: 'no-modulus', e: 'AQAB' }],
    { keys: provider },
  ]
  for (const keys of unsafe) assert.equal((await call('/rpc/platform_set_identity_keys', service(), { method: 'POST', body: JSON.stringify({ p_keys: keys }) })).status, 400)
  assert.equal((await identity(person(OWNER_SUBJECT))).body.uid, OWNER)
})

test('an account whose token lacks the granted role is treated as signed out', async () => {
  // The provider adds the audience for any client that asks; only the role shows a grant.
  for (const roles of [undefined, {}, { other: {} }, ['user'], 'user']) {
    const bearer = person(OWNER_SUBJECT, { [ROLE_CLAIM]: roles })
    assert.deepEqual((await identity(bearer)).body, { role: 'anon', uid: null, anonymous: 'false' }, String(JSON.stringify(roles)))
    assert.equal((await call('/websites?select=fqdn', bearer)).status, 401)
  }
  assert.equal((await identity(person(OWNER_SUBJECT))).body.uid, OWNER)
})

// The function service: the same Deno handlers, behind the gateway.
const fn = (name, init = {}) => fetch(`${process.env.HTP_STACK_URL}/functions/v1/${name}`, { method: 'POST', ...init })
test('scheduled functions refuse a caller without their secret', async () => {
  for (const name of ['google-sync', 'bing-sync', 'form-notifications']) {
    const response = await fn(name, { headers: { 'x-htp-sync-secret': 'wrong' } })
    // form-notifications is held (503) until mail delivery is configured.
    assert.ok([401, 403, 404, ...(name === 'form-notifications' ? [503] : [])].includes(response.status), `${name}: ${response.status}`)
  }
  assert.equal((await fn('no-such-function')).status, 404)
})
test('a scheduled function reaches the database with the service token', async () => {
  // No provider is connected, so the run has nothing to do; a 200 shows the
  // secret was accepted and the service-role RPC calls succeeded.
  const response = await fn('bing-sync', { headers: { 'x-htp-sync-secret': 'local-bing-sync', 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(response.status, 200, await response.text())
})
const rum = (bearer, enabled) => call('/rpc/set_website_rum', bearer, { method: 'POST', body: JSON.stringify({ p_website_id: psql(`select id from public.websites where fqdn = 'mine.example.com'`), p_enabled: enabled }) })
const rumSite = (bearer, key) => call('/rpc/rum_site', bearer, { method: 'POST', body: JSON.stringify({ p_key: key }) })
test('rum: owner enables and gets a 32-hex key', async () => {
  const saved = await rum(person(OWNER_SUBJECT), true)
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  assert.equal(saved.body.length, 1)
  assert.equal(saved.body[0].enabled, true)
  assert.match(saved.body[0].key, /^[0-9a-f]{32}$/)
})
test('rum: disabling keeps the key', async () => {
  const first = (await rum(person(OWNER_SUBJECT), true)).body[0].key
  const off = await rum(person(OWNER_SUBJECT), false)
  assert.deepEqual(off.body, [{ enabled: false, key: first }])
  assert.deepEqual((await rum(person(OWNER_SUBJECT), true)).body, [{ enabled: true, key: first }])
})
test('rum: another user gets no row', async () => {
  const before = psql(`select rum_enabled from public.websites where fqdn = 'mine.example.com'`)
  assert.deepEqual((await rum(person(OTHER_SUBJECT), false)).body, [])
  assert.equal(psql(`select rum_enabled from public.websites where fqdn = 'mine.example.com'`), before)
})
test('rum: an owner cannot choose the key', async () => {
  const direct = await call('/websites?fqdn=eq.mine.example.com', person(OWNER_SUBJECT), { method: 'PATCH', body: JSON.stringify({ rum_key: 'a'.repeat(32) }) })
  assert.ok(direct.status === 401 || direct.status === 403, String(direct.status))
})
test('rum: site lookup is service-only', async () => {
  const key = (await rum(person(OWNER_SUBJECT), true)).body[0].key
  const found = await rumSite(service(), key)
  assert.equal(found.status, 200, JSON.stringify(found.body))
  assert.deepEqual(found.body, [{ id: psql(`select id from public.websites where fqdn = 'mine.example.com'`), fqdn: 'mine.example.com' }])
  for (const bearer of [null, person(OWNER_SUBJECT)]) assert.ok([401, 403, 404].includes((await rumSite(bearer, key)).status))
  await rum(person(OWNER_SUBJECT), false)
  assert.deepEqual((await rumSite(service(), key)).body, [])
})
test('site scans: simultaneous claims hand out one scan', async () => {
  const workerToken = 'w'.repeat(64)
  psql(`insert into public.seosmith_workers (name, token_sha256) values ('check', encode(sha256(convert_to('${workerToken}', 'UTF8')), 'hex'))`)
  let scan // the only one this test makes: while it is active, a claim adds none
  try {
    const site = psql(`select id from public.websites where fqdn = 'mine.example.com'`)
    const requested = await call('/rpc/request_site_scan', person(OWNER_SUBJECT), { method: 'POST', body: JSON.stringify({ p_website_id: site }) })
    assert.equal(requested.body?.outcome, 'created', JSON.stringify(requested))
    scan = requested.body.scan.active.id
    const claims = await Promise.all(Array.from({ length: 8 }, () => call('/rpc/claim_site_scan', service(), { method: 'POST', body: JSON.stringify({ p_token: workerToken }) })))
    for (const claimed of claims) assert.equal(claimed.status, 200, JSON.stringify(claimed.body))
    const handedOut = claims.filter(claimed => claimed.body !== null)
    assert.equal(handedOut.length, 1, JSON.stringify(claims))
    assert.equal(handedOut[0].body.request_id, scan)
    assert.equal(psql(`select count(*) from public.site_scans where state = 'running'`), '1')
  } finally {
    if (scan) psql(`delete from public.site_scans where id = '${scan}'`)
    psql(`delete from public.seosmith_workers where name = 'check'`)
  }
})
test('site scans: a migration that fails part way leaves nothing behind', () => {
  // As migrate.sh sends it: psql in autocommit. Its own database holds only what the migration refers to.
  const run = (sql, db) => spawnSync(psqlCommand[0], [...psqlCommand.slice(1), '-d', db, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' })
  const migration = readFileSync(new URL('../../supabase/migrations/20261223000000_site_scans.sql', import.meta.url), 'utf8')
  const added = `select (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname ~ 'site_scans|seosmith_workers')
    + (select count(*) from pg_proc where pronamespace = 'public'::regnamespace) + (select count(*) from pg_trigger where not tgisinternal)`
  psql('drop database if exists site_scans_check')
  psql('create database site_scans_check')
  try {
    const stub = run(`create schema auth; create table auth.users (id uuid primary key);
      create function auth.jwt() returns jsonb language sql as $$ select '{}'::jsonb $$;
      create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
      create table public.websites (id uuid primary key, owner_id uuid, fqdn text); create table public.seosmith_audits (delivery_id uuid)`, 'site_scans_check')
    assert.equal(stub.status, 0, stub.stderr)
    // The last statement fails, whether or not a commit follows it.
    const broken = migration.replace(/\n(commit;\s*)?$/, (_, commit) => `\nselect 1/0;\n${commit ?? ''}`)
    const failed = run(broken, 'site_scans_check')
    assert.notEqual(failed.status, 0)
    assert.match(failed.stderr, /division by zero/)
    assert.equal(run(added, 'site_scans_check').stdout.trim(), '0')
    const applied = run(migration, 'site_scans_check')
    assert.equal(applied.status, 0, applied.stderr)
    assert.notEqual(run(added, 'site_scans_check').stdout.trim(), '0')
  } finally { psql('drop database site_scans_check') }
})
test('migrate.sh applies nothing on a second run', () => {
  const result = spawnSync(new URL('./migrate.sh', import.meta.url).pathname, [], { encoding: 'utf8', env: { ...process.env, PSQL: process.env.HTP_STACK_PSQL } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /migrations applied: 0/)
})
