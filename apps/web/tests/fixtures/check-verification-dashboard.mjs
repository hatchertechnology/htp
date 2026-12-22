// Whole-app fixture for the verification-only switch. Runs against the built
// static dashboard only (`npm run build:static`, then `npm run static:serve`;
// loopback, override the origin with HTP_TEST_ORIGIN).
// Default: a build with NUXT_PUBLIC_ROLLOUT_FORMS_VERIFICATION=true (add the
// Forms flags too: they must stay held). HTP_VERIFICATION_OFF=1: a build
// without the switch. The identity provider and the HTP API are answered
// here; the data API and every other host fail the run.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { API_HOST, accessTokenFor, identityProvider, launchOptions, seedIdentity } from './identity-session.mjs'
const origin = process.env.HTP_TEST_ORIGIN || 'http://127.0.0.1:8788'
const target = new URL(origin)
if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('This test only runs against loopback HTTP.')
const site = '10000000-0000-0000-0000-000000000001', host = '30000000-0000-0000-0000-000000000001'
const owner = '20000000-0000-0000-0000-000000000001', other = '20000000-0000-0000-0000-000000000002'
const txt = 'htp-verification=' + 'a'.repeat(64)
const browser = await chromium.launch(launchOptions())
async function open(user) {
  const context = await browser.newContext(), page = await context.newPage()
  const seen = { api: [], foreign: [], wrongBearers: [], unmatched: [], errors: [] }
  page.on('pageerror', e => seen.errors.push(e.message))
  await seedIdentity(page, user, 'owner@example.test')
  const provider = identityProvider({ account: () => ({ sub: user, email: 'owner@example.test' }) })
  await page.route('**/*', async route => {
    const request = route.request(), u = new URL(request.url()), path = u.pathname
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
    if (u.hostname === target.hostname) return route.continue()
    if (await provider(route, u)) return
    if (u.hostname !== API_HOST) { seen.foreign.push(`${u.hostname}${path}`); return route.abort() }
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'GET,POST' } })
    if (request.headers().authorization !== `Bearer ${accessTokenFor(user)}`) seen.wrongBearers.push(path)
    if (path === '/secured') return json({})
    if (path === '/websites') return json({ items: [{ id: site, fqdn: 'www.example.test' }], has_more: false })
    if (path.startsWith('/providers/google/') || path.startsWith('/providers/bing/')) return json({ connected: false, configured: false })
    if (path.includes('/forms') ) seen.api.push(`${request.method()} ${path}`)
    // The API decides eligibility from its own private binding; here only the owner is eligible.
    if (path === `/websites/${site}/forms/pilot-eligibility`) return json({ eligible: user === owner })
    if (request.method() === 'POST' && path === `/websites/${site}/forms/host-verifications`) { assert.deepEqual(request.postDataJSON(), { hostname: 'www.example.test' }); return json({ host_id: host, txt_name: '_htp-verification.www.example.test', txt_value: txt }) }
    if (request.method() === 'POST' && path === `/forms/host-verifications/${host}/confirm`) { assert.deepEqual(request.postDataJSON(), { token: 'a'.repeat(64) }); return json({ verified: true, host_id: host }) }
    if (path.startsWith(`/websites/${site}/`)) return json({ items: [], has_more: false, next_cursor: null })
    seen.unmatched.push(path)
    return json({ error: 'unmatched fixture API route' }, 500)
  })
  await page.goto(`${origin}/websites`)
  await page.getByTestId('website-settings-fqdn').getByText('www.example.test').waitFor()
  return { page, seen, close: () => context.close() }
}
function clean(seen) {
  assert.deepEqual(seen.foreign, [], 'no host other than the API and the identity provider')
  assert.deepEqual(seen.wrongBearers, [], 'every API request carries the signed-in bearer')
  assert.deepEqual(seen.unmatched, [])
  assert.deepEqual(seen.errors, [])
}
const button = page => page.getByRole('button', { name: 'Verify domain', exact: true })
try {
  if (process.env.HTP_VERIFICATION_OFF === '1') {
    const { page, seen, close } = await open(owner)
    await page.waitForTimeout(500)
    assert.equal(await button(page).count(), 0)
    assert.equal(await page.getByRole('heading', { name: 'Domain verification' }).count(), 0)
    assert.deepEqual(seen.api.filter(x => x.includes('host-verifications')), [])
    clean(seen); await close()
    console.log('PASS switch off: no verification control and no verification request')
  } else {
    let { page, seen, close } = await open(other)
    await page.getByRole('heading', { name: 'Domain verification' }).waitFor()
    await page.waitForTimeout(500)
    assert.equal(await button(page).count(), 0)
    assert.deepEqual(seen.api, [`GET /websites/${site}/forms/pilot-eligibility`])
    clean(seen); await close()
    ;({ page, seen, close } = await open(owner))
    await button(page).click()
    await page.getByRole('button', { name: 'Create DNS challenge' }).click()
    await page.getByText(txt).waitFor()
    await page.getByRole('button', { name: 'Verify DNS record' }).click()
    await page.getByText('Domain verified.').waitFor()
    assert.deepEqual(seen.api, [`GET /websites/${site}/forms/pilot-eligibility`, `POST /websites/${site}/forms/host-verifications`, `POST /forms/host-verifications/${host}/confirm`])
    // The other Forms surfaces stay held under this switch.
    await page.goto(`${origin}/forms`)
    await page.getByText('Forms are not available in this workspace yet.').waitFor()
    assert.equal(await page.getByRole('link', { name: 'Forms', exact: true }).count(), 0)
    await page.goto(`${origin}/forms/confirm`)
    await page.getByText('Form notifications are not available yet.').waitFor()
    assert.equal(seen.api.length, 3, 'held Forms pages make no Forms request')
    clean(seen); await close()
    console.log('PASS switch on: non-owner sees no control; owner creates and verifies through the API only; other Forms surfaces held')
  }
} finally { await browser.close() }
