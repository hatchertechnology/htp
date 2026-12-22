// End to end: the Rust API and the data API accept the same identity-provider
// token and agree on who the person is. Run with: scripts/platform/stack.sh check-api
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, sign as rsaSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import http from 'node:http'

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

// Real user monitoring, against a stand-in for the store on the port the API was given.
function fakeStore() {
  const batches = []
  const server = http.createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const url = new URL(request.url, 'http://store')
    if (url.pathname === '/rum/v1/default/rum') {
      batches.push({ query: Object.fromEntries(url.searchParams), agent: request.headers['user-agent'], forwardedFor: request.headers['x-forwarded-for'], body })
      response.writeHead(202).end()
    } else if (url.pathname === '/api/default/_search') {
      const sql = JSON.parse(body).query.sql
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ hits: / AS sessions /.test(sql) ? [{ views: batches.length, sessions: 1 }] : [] }))
    } else response.writeHead(404).end()
  })
  return new Promise(resolve => server.listen(Number(process.env.HTP_STACK_O2_PORT), '127.0.0.1', () => resolve({ server, batches })))
}

test('rum: enable, load the tag, post a batch, read the summary, and lose the store gracefully', async () => {
  const dashboard = process.env.HTP_STACK_DASHBOARD_ORIGIN, site = `rum-${Date.now()}.example.com`
  // Its own person: the sign-in test above removes the account it created.
  const person = `40497${Date.now()}`, mine = token({ sub: person })
  assert.equal((await fetch(`${api}/secured`, { headers: bearer(mine) })).status, 200)
  const created = await fetch(`${api}/websites`, { method: 'POST', headers: bearer(mine), body: JSON.stringify({ fqdn: site }) })
  assert.equal(created.status, 201, await created.clone().text())
  const { id } = await created.json()
  const store = await fakeStore()
  try {
    const preflight = await fetch(`${api}/websites/${id}/rum/summary`, { method: 'OPTIONS', headers: { Origin: dashboard, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } })
    assert.ok(preflight.status < 300, String(preflight.status))
    assert.equal(preflight.headers.get('access-control-allow-origin'), dashboard)

    const before = await (await fetch(`${api}/websites/${id}/rum/summary`, { headers: bearer(mine) })).json()
    assert.deepEqual(before, { available: false, reason: 'disabled' })

    const enabled = await fetch(`${api}/websites/${id}/rum`, { method: 'PUT', headers: bearer(mine), body: JSON.stringify({ enabled: true }) })
    assert.equal(enabled.status, 200, await enabled.clone().text())
    const { key, snippet } = await enabled.json()
    assert.match(key, /^[0-9a-f]{32}$/)
    assert.equal(snippet, `<script async src="${api}/rum/s/${key}.js"></script>`)

    const tag = await fetch(`${api}/rum/s/${key}.js`)
    assert.equal(tag.status, 200)
    assert.match(await tag.text(), new RegExp(key))

    const forward = encodeURIComponent('/rum/v1/default/rum?o2source=browser&o2-api-key=from-the-browser&batch_time=1')
    const line = JSON.stringify({ type: 'view', application: { id: 'from-the-browser' }, htp_website_id: 'from-the-browser', view: { url: `https://${site}/pricing?x=1` } })
    const post = origin => fetch(`${api}/rum/i/${key}?o2forward=${forward}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'text/plain;charset=UTF-8', 'X-Forwarded-For': '203.0.113.7' }, body: line })
    assert.equal((await post('https://elsewhere.example.net')).status, 403)
    const accepted = await post(`https://${site}`)
    assert.equal(accepted.status, 202)
    assert.equal(accepted.headers.get('access-control-allow-origin'), `https://${site}`)
    assert.equal(store.batches.length, 1)
    const [batch] = store.batches, event = JSON.parse(batch.body)
    assert.equal(batch.query['o2-api-key'], 'fixture-rum-token')
    assert.equal(batch.forwardedFor, undefined)
    assert.equal(event.htp_website_id, id)
    assert.equal(event.application.id, id)
    assert.equal(event.service, site)
    assert.equal(event.htp_path, '/pricing')
    assert.doesNotMatch(batch.body, /from-the-browser/)

    const summary = await (await fetch(`${api}/websites/${id}/rum/summary`, { headers: bearer(mine) })).json()
    assert.equal(summary.available, true)
    assert.equal(summary.views, 1)
  } finally {
    store.server.closeAllConnections()
    await new Promise(resolve => store.server.close(resolve))
  }
  // The store is gone: reads say so with 200, ingest still answers 202, settings still work.
  const gone = await fetch(`${api}/websites/${id}/rum/pages`, { headers: bearer(mine) })
  assert.equal(gone.status, 200)
  assert.deepEqual(await gone.json(), { available: false, reason: 'unavailable' })
  const key = psql(`select rum_key from public.websites where id = '${id}'`)
  const dropped = await fetch(`${api}/rum/i/${key}?o2forward=${encodeURIComponent('/rum/v1/default/rum')}`, { method: 'POST', headers: { Origin: `https://${site}` }, body: '{"type":"view"}' })
  assert.equal(dropped.status, 202)
  const settings = await fetch(`${api}/websites/${id}/rum`, { headers: bearer(mine) })
  assert.equal(settings.status, 200)
  assert.equal((await settings.json()).enabled, true)
  psql(`delete from public.websites where id = '${id}'; delete from auth.users where issuer = '${ISSUER}' and subject = '${person}'`)
})
