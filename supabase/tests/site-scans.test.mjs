// Migration 20261223000000_site_scans.sql: one queue of website scans, filled by
// owners and by a 48-hour rule, and worked by one scanner. Postgres is PGlite
// (PG17); every test boots the whole migration chain. Time is moved by updating
// stored timestamps as the superuser.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { hash, v2 } from './s14-report.mjs'

const owner = '00000000-0000-0000-0000-000000000001', other = '00000000-0000-0000-0000-000000000002'
const A = '00000000-0000-0000-0000-00000000000a', B = '00000000-0000-0000-0000-00000000000b', C = '00000000-0000-0000-0000-00000000000c'
const TOKEN = 'x'.repeat(64)
const SIZE_CODES = ['report_byte_limit', 'policy_manifest_limit', 'evidence_extension_limit', 'policy_extension_limit', 'htp_report_limit', 'report_upload_timeout']
const migrations = new URL('../migrations/', import.meta.url)
const files = (await readdir(migrations)).filter(f => f.endsWith('.sql')).sort()
const read = path => readFile(new URL(path, import.meta.url), 'utf8')

async function boot() {
  const db = new PGlite()
  await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    create function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;
    grant usage on schema auth,public to authenticated,anon,service_role;
    alter default privileges grant execute on functions to anon,authenticated;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;`)
  for (const f of files) await db.exec(await read(`../migrations/${f}`))
  await db.query('insert into auth.users values($1),($2)', [owner, other])
  await db.query("insert into public.websites(id,owner_id,fqdn) values($1,$4,'a.example'),($2,$4,'b.example'),($3,$5,'c.example')", [A, B, C, owner, other])
  await db.query("insert into public.seosmith_workers(name,token_sha256) values('scanner',$1)", [hash(TOKEN)])
  return db
}
const as = (db, role) => db.exec(`reset role;set role ${role}`)
const signedIn = async (db, sub = owner, anon = false) => {
  await db.exec('reset role;set role authenticated')
  await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ sub, is_anonymous: anon })])
}
const scenario = fn => async () => {
  const db = await boot()
  try { await fn(db) } finally { await db.close() }
}

const one = async (db, sql, params) => (await db.query(sql, params)).rows[0]
const admin = async (db, sql, params) => { await db.exec('reset role'); return (await db.query(sql, params)).rows }
const scan = async (db, id) => (await admin(db, 'select * from public.site_scans where id=$1', [id]))[0]
const onlySite = (db, id) => admin(db, 'delete from public.websites where id<>$1', [id])

const request = async (db, site, sub = owner) => {
  await signedIn(db, sub)
  return (await one(db, 'select public.request_site_scan($1) r', [site])).r
}
const status = async (db, site, sub = owner) => {
  await signedIn(db, sub)
  return (await one(db, 'select public.site_scan_status($1) r', [site])).r
}
const worker = async (db, fn, args) => {
  await as(db, 'service_role')
  return (await one(db, `select public.${fn}(${args.map((_, i) => `$${i + 1}`)}) r`, args)).r
}
const claim = db => worker(db, 'claim_site_scan', [TOKEN])
const report = (db, id) => worker(db, 'report_site_scan', [TOKEN, id])
const fail = (db, id, code) => worker(db, 'fail_site_scan', [TOKEN, id, code])

// Ends a scan the way the report-saving rule or a failure would, `ago` in the past.
const end = (db, id, { state = 'done', error = null, ago = '0 seconds' } = {}) =>
  admin(db, 'update public.site_scans set state=$2,error=$3,finished_at=now()-$4::interval where id=$1', [id, state, error, ago])
const age = (db, id, column, ago) => admin(db, `update public.site_scans set ${column}=now()-$2::interval where id=$1`, [id, ago])
// An ended scan of a site's current address, planted directly.
const history = (db, site, opts) => admin(db, `insert into public.site_scans(website_id,fqdn,reason,state,limits)
  select id,fqdn,'scheduled','waiting','{"max_pages":300,"max_resources":1000}'::jsonb from public.websites where id=$1 returning id`, [site])
  .then(async ([row]) => { await end(db, row.id, opts); return row.id })

test('owner gets created then active with the same id; other user and anonymous get null', scenario(async db => {
  const created = await request(db, A)
  assert.equal(created.outcome, 'created')
  assert.equal(created.available_at, null)
  assert.equal(created.scan.active.state, 'waiting')
  assert.equal(created.scan.active.reason, 'requested')
  const again = await request(db, A)
  assert.equal(again.outcome, 'active')
  assert.equal(again.scan.active.id, created.scan.active.id)

  assert.equal(await request(db, A, other), null)
  assert.equal(await status(db, A, other), null)
  await signedIn(db, owner, true)
  assert.equal((await one(db, 'select public.request_site_scan($1) r', [A])).r, null)
  assert.equal((await one(db, 'select public.site_scan_status($1) r', [A])).r, null)
  assert.equal(await request(db, randomUUID()), null)
  assert.deepEqual(await admin(db, 'select count(*)::int n, min(requested_by::text) by from public.site_scans'), [{ n: 1, by: owner }])
}))

test('clients cannot read the tables or call worker functions', scenario(async db => {
  for (const role of ['anon', 'authenticated']) {
    await as(db, role)
    for (const sql of [
      'select * from public.seosmith_workers', 'select * from public.site_scans',
      `select public.claim_site_scan('${TOKEN}')`,
      `select public.report_site_scan('${TOKEN}','${A}')`,
      `select public.fail_site_scan('${TOKEN}','${A}','store_error')`,
    ]) await assert.rejects(() => db.query(sql), { code: '42501' }, `${role}: ${sql}`)
  }
  await as(db, 'anon')
  for (const fn of ['request_site_scan', 'site_scan_status']) await assert.rejects(() => db.query(`select public.${fn}('${A}')`), { code: '42501' })
  await as(db, 'service_role')
  await db.query('select * from public.site_scans')
  await db.query('update public.seosmith_workers set enabled=true')
  await assert.rejects(() => db.query('delete from public.seosmith_workers'), { code: '42501' })
  await assert.rejects(() => db.query('delete from public.site_scans'), { code: '42501' })
  await assert.rejects(() => db.query("update public.site_scans set state='done'"), { code: '42501' })
  // Private helpers are granted to nobody.
  const helpers = await admin(db, `select p.proname, r.role from pg_proc p, (values('anon'),('authenticated'),('service_role')) r(role)
    where p.pronamespace='public'::regnamespace and p.proname in ('site_scan_last','site_scan_size_codes','site_scan_limits','site_scan_due_at','site_scan_view','site_scan_worker','fail_scans_on_website_rename')
    and has_function_privilege(r.role,p.oid,'execute')`)
  assert.deepEqual(helpers, [])
}))

test('claim returns exactly the CrawlRequest fields and limits', scenario(async db => {
  const id = (await request(db, A)).scan.active.id
  const claimed = await claim(db)
  assert.deepEqual(claimed, { request_id: id, website_id: A, binding_generation: 1, url: 'https://a.example/',
    max_pages: 300, max_resources: 1000, max_duration_seconds: 3600, delay_ms: 1000, check_external_links: false })
  const row = await scan(db, id)
  assert.equal(row.state, 'running')
  assert.equal(row.attempts, 1)
  assert.ok(row.started_at && row.last_report_at)
}))

test('requested scans run oldest first, before overdue sites; never-scanned sites come before overdue ones', scenario(async db => {
  // a.example sorts first by name but is only overdue; b and c were never scanned.
  await history(db, A, { ago: '100 hours' })
  const second = (await request(db, C, other)).scan.active.id
  const first = (await request(db, B)).scan.active.id
  await age(db, first, 'requested_at', '1 minute')
  const order = []
  for (let i = 0; i < 3; i++) {
    const claimed = await claim(db)
    order.push(claimed.request_id === first ? 'first' : claimed.request_id === second ? 'second' : claimed.url)
    await end(db, claimed.request_id)
  }
  assert.deepEqual(order, ['first', 'second', 'https://a.example/'])

  await admin(db, 'delete from public.site_scans')
  await history(db, A, { ago: '100 hours' })
  const due = []
  for (let i = 0; i < 3; i++) {
    const claimed = await claim(db)
    due.push(claimed.url)
    assert.equal((await scan(db, claimed.request_id)).reason, 'scheduled')
    await end(db, claimed.request_id)
  }
  assert.deepEqual(due, ['https://b.example/', 'https://c.example/', 'https://a.example/'])
  assert.equal(await claim(db), null)

  // Among overdue sites the longest overdue goes first, whatever its name.
  await admin(db, 'delete from public.site_scans')
  await history(db, A, { ago: '50 hours' })
  await history(db, B, { ago: '90 hours' })
  await history(db, C, { ago: '70 hours' })
  assert.equal((await claim(db)).url, 'https://b.example/')
}))

test('a second claim gets null while the first scan is reporting', scenario(async db => {
  await request(db, A)
  await request(db, B)
  assert.ok(await claim(db))
  assert.equal(await claim(db), null)
}))

test('the indexes refuse two active scans of a site and two running scans', scenario(async db => {
  const insert = (site, state) => admin(db, "insert into public.site_scans(website_id,fqdn,reason,state,limits) values($1,'x.example','requested',$2,'{}')", [site, state])
  await insert(A, 'running')
  await assert.rejects(() => insert(A, 'waiting'), { code: '23505' })
  await assert.rejects(() => insert(B, 'running'), { code: '23505' })
  await insert(B, 'waiting')
  // An ended scan has to say when it ended.
  for (const state of ['done', 'failed']) await assert.rejects(() => insert(A, state), { code: '23514' }, state)
  await admin(db, "insert into public.site_scans(website_id,fqdn,reason,state,limits,finished_at) values($1,'x.example','requested','done','{}',now())", [A])
}))

test('48 hours: finished 47h59m ago is not due, 48h01m is', scenario(async db => {
  await onlySite(db, A)
  const id = await history(db, A, { ago: '47 hours 59 minutes' })
  assert.equal(await claim(db), null)
  await age(db, id, 'finished_at', '48 hours 1 minute')
  assert.equal((await claim(db)).website_id, A)
}))

test('6 hours after a failed scan: 5h59m not due, 6h01m due', scenario(async db => {
  await onlySite(db, A)
  const id = await history(db, A, { state: 'failed', error: 'store_error', ago: '5 hours 59 minutes' })
  assert.equal(await claim(db), null)
  await age(db, id, 'finished_at', '6 hours 1 minute')
  assert.equal((await claim(db)).website_id, A)
}))

test('1 hour: 59m after done is too_soon with available_at = finished_at + 1h; 61m creates; after failed creates at once', scenario(async db => {
  const id = await history(db, A, { ago: '59 minutes' })
  const soon = await request(db, A)
  assert.equal(soon.outcome, 'too_soon')
  assert.equal(soon.scan.active, null)
  assert.equal(soon.scan.can_request_at, soon.available_at)
  assert.equal(Date.parse(soon.available_at) - (await scan(db, id)).finished_at.getTime(), 3600_000)
  // A later failure does not open the hour after a success.
  await history(db, A, { state: 'failed', error: 'store_error' })
  assert.equal((await request(db, A)).outcome, 'too_soon')
  await age(db, id, 'finished_at', '61 minutes')
  assert.equal((await request(db, A)).outcome, 'created')
  await history(db, B, { state: 'failed', error: 'store_error' })
  assert.equal((await request(db, B)).outcome, 'created')
}))

test('stale scan is handed out again with the same id and attempts 2', scenario(async db => {
  const id = (await request(db, A)).scan.active.id
  const first = await claim(db)
  await age(db, id, 'last_report_at', '4 minutes 50 seconds')
  assert.equal(await claim(db), null)
  await age(db, id, 'last_report_at', '5 minutes 1 second')
  assert.deepEqual(await claim(db), first)
  assert.equal((await scan(db, id)).attempts, 2)
  assert.equal(await claim(db), null) // the hand-out restarted the 5 minutes
}))

test('fifth hand-out fails the scan and gives the next site', scenario(async db => {
  const id = (await request(db, A)).scan.active.id
  await claim(db)
  for (let i = 0; i < 3; i++) {
    await age(db, id, 'last_report_at', '6 minutes')
    assert.equal((await claim(db)).request_id, id)
  }
  assert.equal((await scan(db, id)).attempts, 4)
  await age(db, id, 'last_report_at', '6 minutes')
  assert.equal((await claim(db)).url, 'https://b.example/')
  const row = await scan(db, id)
  assert.deepEqual([row.state, row.error, row.attempts], ['failed', 'too_many_attempts', 4])
  assert.ok(row.finished_at)
}))

test('each size failure halves both limits; they stay low; floors 50 and 100', scenario(async db => {
  const next = async (code, state) => {
    await request(db, A)
    const claimed = await claim(db)
    assert.equal(claimed.website_id, A)
    if (state === 'done') await end(db, claimed.request_id, { ago: '2 hours' })
    else await fail(db, claimed.request_id, code)
    return [claimed.max_pages, claimed.max_resources]
  }
  const seen = []
  for (const code of SIZE_CODES) seen.push(await next(code))
  seen.push(await next('crawl_internal_error'))
  seen.push(await next(null, 'done'))
  seen.push(await next('store_error'))
  assert.deepEqual(seen, [[300, 1000], [150, 500], [75, 250], [50, 125], [50, 100], [50, 100], [50, 100], [50, 100], [50, 100]])

  // Each code halves by itself, not only while the limits are above the floors.
  for (const code of SIZE_CODES) {
    await admin(db, 'delete from public.site_scans')
    await next(code)
    assert.deepEqual(await next('store_error'), [150, 500], code)
  }

  // One halving is kept by a success; another site is not affected.
  await request(db, B)
  const b = await claim(db)
  await fail(db, b.request_id, 'report_byte_limit')
  await request(db, B)
  const lowered = await claim(db)
  await end(db, lowered.request_id, { ago: '2 hours' })
  await request(db, B)
  const kept = await claim(db)
  assert.deepEqual([b.max_pages, lowered.max_pages, kept.max_pages, kept.max_resources], [300, 150, 150, 500])
}))

test('a lower default reaches sites already scanned, per field', scenario(async db => {
  // [limits and outcome of the last scan, limits of the next one]; the defaults are 300 and 1000.
  for (const [pages, resources, error, next] of [
    [600, 400, null, [300, 400]],
    [200, 3000, null, [200, 1000]],
    [600, 3000, 'store_error', [300, 1000]],
    // Half of what was too big, but never more than the default.
    [500, 1200, 'htp_report_limit', [250, 600]],
    [900, 1200, 'htp_report_limit', [300, 600]],
  ]) {
    await admin(db, 'delete from public.site_scans')
    const id = await history(db, A, { state: error ? 'failed' : 'done', error, ago: '2 hours' })
    await admin(db, 'update public.site_scans set limits=$2 where id=$1', [id, { max_pages: pages, max_resources: resources }])
    await request(db, A)
    const claimed = await claim(db)
    assert.deepEqual([claimed.max_pages, claimed.max_resources], next, `${pages}/${resources} ${error}`)
  }
}))

test('report: running true; ended, unknown and deleted scans false', scenario(async db => {
  const id = (await request(db, A)).scan.active.id
  await claim(db)
  await age(db, id, 'last_report_at', '30 minutes')
  await admin(db, "update public.seosmith_workers set last_seen_at=now()-interval '30 minutes'")
  assert.deepEqual(await report(db, id), { continue: true })
  const fresh = await admin(db, `select s.last_report_at > now()-interval '1 minute' scan, w.last_seen_at > now()-interval '1 minute' worker
    from public.site_scans s, public.seosmith_workers w where s.id=$1`, [id])
  assert.deepEqual(fresh, [{ scan: true, worker: true }])
  await end(db, id)
  assert.deepEqual(await report(db, id), { continue: false })
  assert.deepEqual(await report(db, randomUUID()), { continue: false })
  const waiting = (await request(db, B)).scan.active.id
  assert.deepEqual(await report(db, waiting), { continue: false })
  await claim(db)
  await admin(db, 'delete from public.websites where id=$1', [B])
  assert.deepEqual(await report(db, waiting), { continue: false })
  await assert.rejects(() => worker(db, 'report_site_scan', ['y'.repeat(64), id]), { code: '42501', message: /invalid_worker/ })
}))

test('disabled worker: claim null, report false, scan failed stopped_by_operator', scenario(async db => {
  const id = (await request(db, A)).scan.active.id
  await claim(db)
  await request(db, B)
  await admin(db, await read('../rollbacks/20261223000000_site_scans_disable.sql'))
  assert.equal(await claim(db), null)
  assert.deepEqual(await report(db, id), { continue: false })
  const row = await scan(db, id)
  assert.deepEqual([row.state, row.error], ['failed', 'stopped_by_operator'])
  assert.ok(row.finished_at)
  assert.equal(await claim(db), null)
  assert.equal((await status(db, B)).active.state, 'waiting')
}))

test('fail: known code stored; unknown code stored as scan_error; ended scan unchanged; unknown token refused', scenario(async db => {
  const known = ['crawl_internal_error', 'population_mismatch', 'generation_invariant', 'store_error', 'adapter_deadline_exceeded',
    ...SIZE_CODES, 'htp_delivery_conflict', 'htp_semantic_mismatch', 'htp_delivery_expired', 'too_many_attempts',
    'report_unavailable', 'invalid_scan_request', 'stopped_by_operator']
  // Codes only the database sets are unknown when a worker sends them.
  const cases = [...known.map(c => [c, c]), ...['site_unreachable', 'site_changed', 'scan_error', 'boom', '', null].map(c => [c, 'scan_error'])]
  let id
  for (const [sent, stored] of cases) {
    await request(db, A)
    id = (await claim(db)).request_id
    assert.deepEqual(await fail(db, id, sent), { ok: true })
    const row = await scan(db, id)
    assert.deepEqual([row.state, row.error], ['failed', stored], String(sent))
    assert.ok(row.finished_at)
  }
  const before = await scan(db, id)
  assert.deepEqual(await fail(db, id, 'store_error'), { ok: true })
  assert.deepEqual(await scan(db, id), before)
  await end(db, id)
  await fail(db, id, 'store_error')
  assert.equal((await scan(db, id)).state, 'done')
  await assert.rejects(() => worker(db, 'fail_site_scan', ['y'.repeat(64), id, 'store_error']), { code: '42501', message: /invalid_worker/ })
  await assert.rejects(() => worker(db, 'claim_site_scan', ['y'.repeat(64)]), { code: '42501', message: /invalid_worker/ })
  await assert.rejects(() => worker(db, 'claim_site_scan', [null]), { code: '42501', message: /invalid_worker/ })
}))

test('rename fails the active scan with site_changed; new address can be requested at once with 300/1000', scenario(async db => {
  await history(db, A, { state: 'failed', error: 'report_byte_limit', ago: '7 hours' })
  await history(db, A, { ago: '10 minutes' })
  await history(db, B, { state: 'failed', error: 'report_byte_limit' })
  const running = (await request(db, B)).scan.active.id
  assert.equal((await claim(db)).max_pages, 150)
  const rename = async (site, fqdn) => {
    await signedIn(db)
    await db.query('update public.websites set fqdn=$2 where id=$1', [site, fqdn])
  }
  await rename(B, 'b2.example')
  const row = await scan(db, running)
  assert.deepEqual([row.state, row.error], ['failed', 'site_changed'])
  assert.ok(row.finished_at)
  assert.deepEqual(await report(db, running), { continue: false })
  const renamed = await status(db, B)
  assert.deepEqual([renamed.active, renamed.last, renamed.next_automatic_at, renamed.can_request_at], [null, null, null, null])

  await rename(A, 'a2.example')
  assert.equal((await request(db, A)).outcome, 'created')
  const claimed = await claim(db)
  assert.deepEqual([claimed.url, claimed.max_pages, claimed.max_resources], ['https://a2.example/', 300, 1000])

  // A waiting scan fails the same way.
  const waiting = (await request(db, B)).scan.active.id
  await rename(B, 'b3.example')
  assert.equal((await scan(db, waiting)).error, 'site_changed')
  // Saving the same name again is not a rename.
  const kept = (await request(db, B)).scan.active.id
  await rename(B, 'b3.example')
  assert.equal((await scan(db, kept)).state, 'waiting')
}))

test('delete removes the site scans', scenario(async db => {
  await history(db, A, { ago: '2 hours' })
  await history(db, B)
  assert.equal((await request(db, A)).outcome, 'created')
  await signedIn(db)
  await db.query('delete from public.websites where id=$1', [A])
  assert.deepEqual(await admin(db, 'select website_id from public.site_scans'), [{ website_id: B }])
}))

test('status: waiting ahead count, scanning, paused, done with next at +48h, failed with next at +6h, scanner_offline', scenario(async db => {
  const empty = await status(db, A)
  assert.deepEqual(empty, { active: null, last: null, next_automatic_at: null, can_request_at: null, scanner_offline: true })

  const a = (await request(db, A)).scan.active.id
  const b = (await request(db, B)).scan.active.id
  const c = (await request(db, C, other)).scan.active.id
  await age(db, a, 'requested_at', '3 minutes')
  await age(db, b, 'requested_at', '2 minutes')
  const ahead = async () => [(await status(db, A)).active.ahead, (await status(db, B)).active.ahead, (await status(db, C, other)).active.ahead]
  assert.deepEqual(await ahead(), [0, 1, 2])
  const waiting = (await status(db, B)).active
  assert.deepEqual(Object.keys(waiting).sort(), ['ahead', 'id', 'reason', 'requested_at', 'started_at', 'state'])
  assert.deepEqual([waiting.id, waiting.state, waiting.started_at], [b, 'waiting', null])

  assert.equal((await claim(db)).request_id, a)
  assert.deepEqual(await ahead(), [0, 1, 2])
  const scanning = await status(db, A)
  assert.equal(scanning.active.state, 'scanning')
  assert.ok(scanning.active.started_at)
  assert.equal(scanning.next_automatic_at, null)
  assert.equal(scanning.scanner_offline, false)

  await age(db, a, 'last_report_at', '5 minutes 1 second')
  assert.equal((await status(db, A)).active.state, 'paused')
  for (const [ago, offline] of [['9 minutes', false], ['11 minutes', true]]) {
    await admin(db, 'update public.seosmith_workers set last_seen_at=now()-$1::interval', [ago])
    assert.equal((await status(db, A)).scanner_offline, offline, ago)
  }
  await admin(db, 'update public.seosmith_workers set last_seen_at=now(), enabled=false')
  assert.equal((await status(db, A)).scanner_offline, true)
  await admin(db, 'update public.seosmith_workers set enabled=true')

  await end(db, a)
  const done = await status(db, A)
  const finished = (await scan(db, a)).finished_at.getTime()
  assert.equal(done.active, null)
  assert.deepEqual(Object.keys(done.last).sort(), ['error', 'finished_at', 'id', 'report_saved', 'state'])
  assert.deepEqual([done.last.id, done.last.state, done.last.error, done.last.report_saved], [a, 'done', null, false])
  assert.equal(Date.parse(done.next_automatic_at) - finished, 48 * 3600_000)
  assert.equal(Date.parse(done.can_request_at) - finished, 3600_000)
  await db.exec('reset role;set session_replication_role=replica') // plant a saved report without the receiver's checks
  await db.query(`insert into public.seosmith_audits(delivery_id,website_id,fqdn,generation,sha256,report) values($1,$2,'a.example',1,$3,'{}')`, [a, A, hash('{}')])
  await db.exec('set session_replication_role=origin')
  assert.equal((await status(db, A)).last.report_saved, true)

  assert.equal((await claim(db)).request_id, b)
  await fail(db, b, 'store_error')
  const failed = await status(db, B)
  assert.deepEqual([failed.last.state, failed.last.error, failed.can_request_at], ['failed', 'store_error', null])
  assert.equal(Date.parse(failed.next_automatic_at) - (await scan(db, b)).finished_at.getTime(), 6 * 3600_000)
  assert.equal((await scan(db, c)).state, 'waiting')
}))

// Saving a report: the credential names the worker, the delivery id names the scan.
const enableV2 = db => admin(db, "update public.seosmith_s14_validators set enabled=true where revision like 's14-wire-2/%'")
const commit = (db, f, token = TOKEN) => worker(db, 'commit_seosmith_audit_v4', [token, f.id, f.sha, f.raw, f.summary, f.rev])
// The wire-2 report the scanner makes for a claimed scan, which it takes as its request.
const reportFor = (claimed, { request: changed, ...options } = {}) =>
  v2({ id: claimed.request_id, pages: 1, ...options, request: { ...claimed, ...changed } })
const claimedScan = async db => {
  await enableV2(db)
  await request(db, A)
  return claim(db)
}
const saved = async db => (await admin(db, 'select delivery_id,website_id,fqdn,generation,ingestion_source from public.seosmith_audits'))
const outcomeOf = async (db, id) => {
  const row = await scan(db, id)
  return [row.state, row.error]
}
const receipt = f => ({ delivery_id: f.id, sha256: f.sha, accepted: true })
// Delivers one report for a fresh scan of site A and returns how the scan ended.
const deliver = async (db, options) => {
  await admin(db, 'delete from public.site_scans')
  const f = reportFor(await claimedScan(db), options)
  assert.deepEqual(await commit(db, f), receipt(f))
  return outcomeOf(db, f.id)
}
const withStatus = status => page => ({ ...page, status })

test('a report for the running scan is saved and the scan is done in one step', scenario(async db => {
  await request(db, A)
  const claimed = await claim(db)
  const f = reportFor(claimed)
  // A report that is not admitted changes nothing.
  await assert.rejects(() => commit(db, f), { code: '55000', message: /validator_disabled/ })
  assert.deepEqual(await saved(db), [])
  assert.deepEqual(await outcomeOf(db, f.id), ['running', null])
  await enableV2(db)
  assert.deepEqual(await commit(db, f), receipt(f))
  assert.deepEqual(await saved(db), [{ delivery_id: f.id, website_id: A, fqdn: 'a.example', generation: 1, ingestion_source: 'worker' }])
  assert.deepEqual(await outcomeOf(db, f.id), ['done', null])
  assert.ok((await scan(db, f.id)).finished_at)
  assert.equal((await status(db, A)).last.report_saved, true)
}))

test('the same report again returns the same receipt, also after the worker is disabled', scenario(async db => {
  const f = reportFor(await claimedScan(db))
  const first = await commit(db, f)
  const ended = await scan(db, f.id)
  assert.deepEqual(await commit(db, f), first)
  await admin(db, 'update public.seosmith_workers set enabled=false')
  assert.deepEqual(await commit(db, f), first)
  assert.deepEqual(await scan(db, f.id), ended)
  assert.equal((await saved(db)).length, 1)
}))

test('different bytes for a saved scan raise delivery_conflict', scenario(async db => {
  const f = reportFor(await claimedScan(db))
  await commit(db, f)
  const raw = f.raw + ' '
  const conflict = { code: '23505', message: /delivery_conflict/ }
  await assert.rejects(() => commit(db, { ...f, raw, sha: hash(raw) }), conflict)
  await assert.rejects(() => commit(db, { ...f, summary: f.summary + ' ' }), conflict)
}))

test('unknown, waiting and ended scans raise scan_not_active and save nothing', scenario(async db => {
  await enableV2(db)
  const refused = async (claimed, label) => {
    await assert.rejects(() => commit(db, reportFor(claimed)), { code: '55000', message: /scan_not_active/ }, label)
    assert.deepEqual(await saved(db), [], label)
  }
  const id = (await request(db, A)).scan.active.id
  const asClaimed = { request_id: id, website_id: A, binding_generation: 1, url: 'https://a.example/',
    max_pages: 300, max_resources: 1000, max_duration_seconds: 3600, delay_ms: 1000, check_external_links: false }
  await refused({ ...asClaimed, request_id: randomUUID() }, 'unknown')
  await refused(asClaimed, 'waiting')
  assert.equal((await scan(db, id)).state, 'waiting')
  for (const state of ['done', 'failed']) {
    await end(db, id, { state })
    await refused(asClaimed, state)
    assert.equal((await scan(db, id)).state, state)
  }
  await admin(db, 'delete from public.websites where id=$1', [A])
  await refused(asClaimed, 'deleted')
}))

test('another website_id, host, request_id or binding_generation 2 raises scan_mismatch and leaves the scan running', scenario(async db => {
  const claimed = await claimedScan(db)
  const f = reportFor(claimed)
  const bytes = raw => ({ ...f, raw, sha: hash(raw) })
  const edited = change => bytes(JSON.stringify({ ...f.report, ...change }))
  const cases = {
    website_id: reportFor(claimed, { request: { website_id: B } }),
    host: reportFor(claimed, { request: { url: 'https://b.example/' } }),
    request_id: reportFor(claimed, { request: { request_id: randomUUID() } }),
    binding_generation: reportFor(claimed, { request: { binding_generation: 2 } }),
    'not JSON': bytes('{'),
    schema_version: edited({ schema_version: 2 }),
    outcome: edited({ outcome: 'abandoned' }),
    'no pages': edited({ pages: null }),
    'no findings': edited({ findings: {} }),
  }
  for (const [label, wrong] of Object.entries(cases)) {
    await assert.rejects(() => commit(db, wrong), { code: '22023', message: /scan_mismatch/ }, label)
    assert.deepEqual(await outcomeOf(db, claimed.request_id), ['running', null], label)
  }
  assert.deepEqual(await saved(db), [])
  assert.deepEqual(await commit(db, f), receipt(f)) // the right report is still wanted
}))

test('disabled worker with an unsaved report raises invalid_worker', scenario(async db => {
  const f = reportFor(await claimedScan(db))
  const invalid = { code: '42501', message: /invalid_worker/ }
  await assert.rejects(() => commit(db, f, 'y'.repeat(64)), invalid)
  await admin(db, 'update public.seosmith_workers set enabled=false')
  await assert.rejects(() => commit(db, f), invalid)
  assert.deepEqual(await saved(db), [])
  assert.deepEqual(await outcomeOf(db, f.id), ['running', null])
  for (const role of ['anon', 'authenticated']) {
    await as(db, role)
    await assert.rejects(() => db.query("select public.commit_seosmith_audit_v4('t',$1,'s','r','s','v')", [f.id]), { code: '42501', message: /permission denied/ }, role)
  }
}))

test("outcome 'failed' saves the report and fails the scan with site_unreachable", scenario(async db => {
  assert.deepEqual(await deliver(db, { outcome: 'failed' }), ['failed', 'site_unreachable'])
  assert.equal((await saved(db)).length, 1)
  const after = await status(db, A)
  assert.equal(after.last.report_saved, true)
  assert.equal(after.can_request_at, null)
  assert.equal(Date.parse(after.next_automatic_at) - Date.parse(after.last.finished_at), 6 * 3600_000)
}))

test('no page with status 200-299 fails the scan with site_unreachable', scenario(async db => {
  for (const code of [199, 300, 301, null]) {
    assert.deepEqual(await deliver(db, { page: withStatus(code) }), ['failed', 'site_unreachable'], String(code))
  }
  assert.deepEqual(await deliver(db, { pages: 0 }), ['failed', 'site_unreachable'])
  assert.deepEqual(await deliver(db, { page: withStatus(299) }), ['done', null])
}))

test('a 200 stylesheet does not count as a page that answered', scenario(async db => {
  const page = (p, i) => i === 0 ? { ...p, status: 301 } : { ...p, is_resource: true, content_type: 'text/css' }
  assert.deepEqual(await deliver(db, { pages: 2, page }), ['failed', 'site_unreachable'])
}))

test("outcome 'partial' with one 200 page is done", scenario(async db => {
  const page = (p, i) => i === 0 ? p : { ...p, status: 500 }
  assert.deepEqual(await deliver(db, { pages: 2, outcome: 'partial', page }), ['done', null])
}))
