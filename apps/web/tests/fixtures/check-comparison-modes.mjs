// Mocked sign-in and data; runs against the built static dashboard only
// (`npm run build:static`, then `npm run static:serve`; loopback, override the
// origin with HTP_TEST_ORIGIN). The identity provider, the HTP API and the data
// API are answered here; any other host fails the run. Set HTP_FIXTURE_CHROME
// to use a system Chrome.
// Build flags select the mode under test: none (HTP_COMPARISON_MODE=off),
// NUXT_PUBLIC_ROLLOUT_COMPARISONS_READ_ONLY=true (read-only),
// NUXT_PUBLIC_ROLLOUT_COMPARISONS=true (write), or both flags (both: read-only wins).
import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { API_HOST, DATA_HOST, accessTokenFor, identityProvider, launchOptions, seedIdentity } from './identity-session.mjs'
const origin = process.env.HTP_TEST_ORIGIN || 'http://127.0.0.1:8788'
const target = new URL(origin)
if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('This test only runs against loopback HTTP.')
const mode = process.env.HTP_COMPARISON_MODE || 'off'
// `calls` are the independent-evidence requests made to the API; `rpcs` are the data-API RPC names.
const calls = [], rpcs = [], auditRequests = [], importBodies = [], foreign = [], wrongBearers = []
const dashboardRpcs = ['audit_event_history', 'audit_operational_history']
const createComparisonHint = /Select a schema 4 run to create a comparison under s15-metadata-3/
let delaySource = false, releaseSource, sourceRequested
const sourceRequest = new Promise(resolve => { sourceRequested = resolve })
const sourceRelease = new Promise(resolve => { releaseSource = resolve })
const browser=await chromium.launch(launchOptions()), page=await browser.newPage(), errors=[]
page.on('pageerror',e=>errors.push(e.message))
const id='00000000-0000-0000-0000-000000000003', a='00000000-0000-0000-0000-000000000004', b='00000000-0000-0000-0000-000000000005', c='00000000-0000-0000-0000-00000000000f', src='00000000-0000-0000-0000-000000000006', site2='00000000-0000-0000-0000-00000000000b', user='00000000-0000-0000-0000-000000000001'
await seedIdentity(page, user, 'owner@example.test')
const provider = identityProvider({ account: () => ({ sub: user, email: 'owner@example.test' }) })
const report={schema_version:1,engine_version:'0.2.0',ruleset_version:'2026-11-01.1',outcome:'completed',stop_reason:'frontier_exhausted',coverage_complete:true,pages:[{url:'https://example.com/',status:200,content_type:'text/html',error:null,is_resource:false,blocked_by_robots:false,flags:[],extraction_truncated:false}],findings:[]}
// The schema-4 report the dashboard and s15-metadata-2 use. Entity ids are SEOsmith's: sha256('seosmith-entity-v1\npage\n' + url).
const entity=url=>'sha256:'+createHash('sha256').update(`seosmith-entity-v1\npage\n${url}`).digest('hex')
const report4={schema_version:4,engine_version:'0.2.0',ruleset_version:'2026-11-01.1',outcome:'completed',stop_reason:'frontier_exhausted',coverage_complete:true,pages:report.pages,findings:[],evidence_contract:{version:1,truncated:false,omitted_observations:0,observations:[{entity_id:entity('https://example.com/'),source_locator:'/pages/0'}],evaluation_coverage_complete:false,evaluations:[{entity_id:entity('https://example.com/'),rule:'missing_title',outcome:'pass',unknown_reason:null}],coverage:[{rule:'missing_title',entities:1,unknown:0,unknown_reasons:{}},{rule:'missing_description',unknown:1,unknown_reasons:{legacy_not_instrumented:1}}]}}
const snapshot={id:'00000000-0000-0000-0000-000000000007',fqdn:'old.example.com',created_at:'saved comparison',semantics:'s15-metadata-1',import_id:src,delivery_id:a,unmodified_v1_asserted:true}
const snapshot4={...snapshot,id:'00000000-0000-0000-0000-00000000000c',created_at:'schema four comparison',semantics:'s15-metadata-2'}
const unsupported={...snapshot,id:'00000000-0000-0000-0000-000000000008',created_at:'future comparison',semantics:'future-semantics'}
const source={id:src,fqdn:'example.com',source_text:'url,rule,state\nhttps://example.com/,missing_title,absent\n',metadata:{filename:'example.csv'},source_sha256:'x'}
const legacySource={id:'00000000-0000-0000-0000-00000000000a',fqdn:'legacy.example.com',source_text:'url,rule,state\nhttps://legacy.example.com/,missing_title,absent\n',metadata:{filename:'legacy.csv',provenance:'Legacy free-text note: parser and rendering differences not assessed.'},source_sha256:'legacy'}
await page.route('**/*',async route=>{
 const request=route.request(), u=new URL(request.url()), path=u.pathname, method=request.method()
 const json=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
 if(u.hostname===target.hostname) return route.continue()
 if(await provider(route,u)) return
 if(u.hostname===DATA_HOST){
   // The static dashboard reads independent evidence through the API. The only
   // data-API calls expected here are the dashboard's saved-alert RPCs.
   if(path.startsWith('/rest/v1/rpc/')) rpcs.push(path.split('/').pop())
   return json(null)
 }
 if(u.hostname!==API_HOST){ foreign.push(`${u.hostname}${path}`); return route.abort() }
 if(request.headers().authorization!==`Bearer ${accessTokenFor(user)}`) wrongBearers.push(path)
 if(path==='/secured') return json({})
 if(path==='/websites') return json({items:[{id,fqdn:'example.com'},{id:site2,fqdn:'second.example.com'}],has_more:false})
 if(path.startsWith('/providers/google/')||path.startsWith('/providers/bing/')) return json({connected:false,configured:false})
 const scoped=/^\/websites\/([0-9a-f-]{36})\/(.+)$/.exec(path)
 if(!scoped) return json({error:'unmatched fixture API route'},404)
 const [,site,resource]=scoped, [kind,item]=resource.split('/')
 if(resource.startsWith('seo/audits')){
   if(site!==id) return json({items:[],next_cursor:null})
   // Only the comparison page's own reads count: the dashboard may still be
   // settling its saved-run reads when the test moves on.
   if(new URL(request.frame().url()).pathname.startsWith('/independent-audits')) auditRequests.push(path)
   if(resource==='seo/audits') return json({items:[{delivery_id:a,scan_at:'run one',summary:{outcome:'completed'}},{delivery_id:b,scan_at:'run two',summary:{outcome:'completed'}},{delivery_id:c,scan_at:'run three',summary:{outcome:'completed'}}],next_cursor:null})
   // Report-only bodies: enough for the comparison page. The dashboard's own
   // saved-detail validation refuses them, which this fixture does not test.
   return json(resource===`seo/audits/${c}`?{report}:{report:report4})
 }
 if(kind.startsWith('independent-')) calls.push(`${method} ${kind}${item==='fingerprint'?'/fingerprint':''}`)
 if(kind==='independent-audits'&&method==='GET'){
   if(delaySource&&item){ sourceRequested(); await sourceRelease; return json({message:'stale source failure'},500) }
   if(site===site2) return json(item?null:{items:[],next_cursor:null})
   return json(item?(item===legacySource.id?legacySource:source):{items:[source,legacySource],next_cursor:null})
 }
 if(kind==='independent-audits'&&method==='POST'){ importBodies.push(request.postDataJSON()); return json({id:'00000000-0000-0000-0000-000000000009',source_sha256:'x',created_at:'now'}) }
 if(kind==='independent-comparisons'&&method==='GET'){
   if(!item) return json(site===site2?{items:[],next_cursor:null}:{items:[snapshot,snapshot4,unsupported],next_cursor:null})
   return json({comparison:[unsupported,snapshot4].find(saved=>saved.id===item)||snapshot,source,seosmith:{fqdn:'example.com',report:item===snapshot4.id?report4:report,report_json:'original report',sha256:'abc'}})
 }
 if(resource==='independent-evidence/fingerprint'&&method==='GET') return json('fingerprint')
 return json({error:'unmatched fixture API route'},404)
})

const dashboardAudit = page.waitForResponse(response => response.url().includes(`/seo/audits/${a}`))
await page.goto(`${origin}/`)
await dashboardAudit
const link = page.getByRole('link', { name: 'Independent audit comparisons' })
if (mode === 'off') {
  if (await link.count()) throw Error('off mode exposes dashboard link')
  await page.goto(`${origin}/independent-audits`)
  await page.getByText('Independent audit comparisons are not available yet.').waitFor()
  await page.waitForTimeout(1000)
  if (calls.length) throw Error(`off mode requested independent evidence: ${calls}`)
} else {
  await link.click()
  await page.getByRole('button',{name:/example.csv/}).waitFor({timeout:20000})
  await page.goto(`${origin}/independent-audits`)
  await page.getByRole('button',{name:/example.csv/}).waitFor({timeout:20000})
  await page.getByRole('button',{name:/example.csv/}).click()
  await page.getByText('Unknown / not provided').first().waitFor()
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button',{name:'Download original CSV'}).click()
  await downloadPromise
  await page.getByRole('button',{name:/saved comparison/}).click()
  await page.getByRole('table').waitFor()
  await page.getByText(/Compared SEOsmith report: example\.com/).waitFor()
  if (mode === 'read-only' || mode === 'both') {
    await page.getByText(/Read-only: showing/).waitFor()
    // The page select is gone; the header context bar is the only site selector.
    const websiteSelect = page.getByLabel('Select website')
    await websiteSelect.selectOption(site2)
    await page.getByText('No independent imports found.').waitFor()
    if (await page.getByText(/Compared SEOsmith report/).count()) throw Error('website switch retained prior report metadata')
    await websiteSelect.selectOption(id)
    await page.getByRole('button',{name:/example.csv/}).waitFor()
    await page.getByRole('button',{name:/schema four comparison/}).click()
    await page.getByRole('table').waitFor()
    await page.getByText(/1 agreement/).first().waitFor()
    await page.getByRole('table').getByText('absent',{exact:true}).first().waitFor()
    await page.getByText('This schema version 4 report replays under s15-metadata-2.', { exact: true }).waitFor()
    if (await page.getByText(createComparisonHint).count()) throw Error('read-only replay offers a run selection instruction')
    await page.getByRole('button',{name:/saved comparison/}).click()
    await page.getByRole('table').waitFor()
    await page.getByText(/Compared SEOsmith report: example\.com/).waitFor()
    await page.getByRole('button',{name:/legacy.csv/}).click()
    await page.getByText('Legacy source note').waitFor()
    await page.getByText('Legacy free-text note: parser and rendering differences not assessed.').waitFor()
    if (await page.getByText(/Compared SEOsmith report/).count()) throw Error('legacy import selection retained prior report metadata')
    delaySource = true
    await page.getByRole('button',{name:/example.csv/}).click()
    await sourceRequest
    await page.getByRole('button',{name:/saved comparison/}).click()
    await page.getByRole('table').waitFor()
    const rejectedResponse = page.waitForResponse(response => response.url().includes('/independent-audits/') && response.status() === 500)
    releaseSource()
    await rejectedResponse
    await page.waitForTimeout(100)
    if (await page.getByText('stale source failure').count()) throw Error('stale selection failure shown after opening snapshot')
    await page.getByRole('table').waitFor()
    await page.getByRole('button',{name:/example.csv/}).click()
    await page.getByRole('alert').getByText('stale source failure').waitFor()
    if (await page.getByText(/Compared SEOsmith report/).count()) throw Error('failed import selection retained prior report metadata')
    delaySource = false
    await page.getByRole('button',{name:/example.csv/}).click()
    await page.getByText(/Original file: example\.csv/).waitFor()
    if (await page.getByText(/Compared SEOsmith report/).count()) throw Error('import selection retained prior report metadata')
    await page.getByRole('button',{name:/saved comparison/}).click()
    await page.getByRole('table').waitFor()
    for (const name of ['Save import', 'Delete independent evidence', 'Save comparison', 'Export all independent evidence']) {
      if (await page.getByRole('button',{name,exact:true}).count()) throw Error(`read-only exposes ${name}`)
    }
    // The page's own website select was removed (the header select lives outside main.page-shell).
    if (await page.locator('main.page-shell input[type=file], main.page-shell textarea, main.page-shell input[type=checkbox], main.page-shell select').count() !== 0) throw Error('read-only exposes editing controls')
    await page.getByRole('button',{name:/future comparison/}).click()
    await page.getByRole('alert').getByText(/unsupported semantics/).waitFor()
    // The dashboard entry also reads its saved alerts before opening the comparison page.
    const allowed = ['GET independent-audits', 'GET independent-comparisons']
    if (auditRequests.length) throw Error(`read-only requested SEOsmith audits: ${auditRequests}`)
    if (calls.some(call => !allowed.includes(call))) throw Error(`unexpected independent-evidence request: ${calls}`)
  } else {
    // Saving pins the current semantics, so an older s15-metadata-1 snapshot replays without a Save button.
    if (await page.getByRole('button',{name:'Save comparison'}).count()) throw Error('s15-metadata-1 replay offers Save comparison')
    await page.getByRole('button',{name:/schema four comparison/}).click()
    await page.getByRole('table').waitFor()
    await page.getByText(/replays under s15-metadata-2/).waitFor()
    await page.getByText(createComparisonHint).waitFor()
    if (await page.getByRole('button',{name:'Save comparison'}).count()) throw Error('s15-metadata-2 replay offers Save comparison')
    await page.getByRole('button',{name:'Save import'}).waitFor()
    await page.getByRole('button',{name:'Delete independent evidence'}).waitFor()
    await page.getByText(/Compared SEOsmith report: example\.com/).waitFor()
    const select=page.getByLabel('SEOsmith run'), box=page.getByRole('checkbox')
    if(!await box.isChecked()) throw Error('saved assertion not restored')
    await select.selectOption(b)
    if(await box.isChecked()) throw Error('assertion persisted across run switch')
    await box.check()
    await page.getByRole('button',{name:'Save comparison',exact:true}).waitFor()
    // The default semantics is s15-metadata-3: the schema-4 report gives an absent observation that agrees with the CSV.
    await page.getByText(/1 agreement/).first().waitFor()
    delaySource = true
    const failed = page.waitForResponse(response => response.url().includes('/independent-audits/') && response.status() === 500)
    await page.getByRole('button',{name:/example.csv/}).click()
    releaseSource()
    await failed
    await page.getByRole('alert').getByText('stale source failure').waitFor()
    if(await page.getByText(/Compared SEOsmith report/).count()) throw Error('failed import selection retained prior report metadata')
    delaySource = false
    await page.getByRole('button',{name:/example.csv/}).click()
    await page.getByText(/Original file: example\.csv/).waitFor()
    if(await select.inputValue() !== '' || await box.isChecked() || await page.getByRole('table').count()) throw Error('import switch retained prior run')
    if(await page.getByText(/Compared SEOsmith report/).count()) throw Error('import switch retained prior report metadata')
    await page.getByRole('button',{name:/legacy.csv/}).click()
    await page.getByText('Legacy source note').waitFor()
    await page.getByText('Legacy free-text note: parser and rendering differences not assessed.').waitFor()
    if(await page.getByText(/Compared SEOsmith report/).count()) throw Error('legacy import switch retained prior report metadata')
    const { readFileSync } = await import('node:fs')
    const file = readFileSync(new URL('./independent-tool-controlled.csv', import.meta.url))
    await page.locator('main.page-shell input[type=file]').setInputFiles({ name: 'independent-tool-controlled.csv', mimeType: 'text/csv', buffer: file })
    await page.getByLabel('Independent tool').fill('locally generated standalone crawler')
    await page.getByLabel('Tool version').fill('9.4')
    const imported = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/independent-audits') && response.status() === 200)
    await page.getByRole('button',{name:'Save import'}).click()
    await imported
    if (importBodies.length !== 1 || importBodies[0].format !== 'controlled-csv-v1' || typeof importBodies[0].source !== 'string' || importBodies[0].metadata?.provenance?.tool !== 'locally generated standalone crawler' || importBodies[0].metadata?.provenance?.version !== '9.4') throw Error(`import provenance not submitted: ${JSON.stringify(importBodies)}`)
    await page.getByRole('button',{name:/saved comparison/}).click()
    await page.getByRole('table').waitFor()
    await page.getByText(/1 agreement/).waitFor()
    // A freshly selected schema-1 report replays under s15-metadata-1 and cannot be saved.
    await select.selectOption(c)
    await page.getByText(/schema version 1/).waitFor()
    await page.getByRole('table').waitFor()
    if (await page.getByRole('button',{name:'Save comparison'}).count()) throw Error('fresh schema-1 report offers Save comparison')
  }
}
// Independent evidence never travels through data-API RPCs in the static dashboard.
if(rpcs.some(name=>!dashboardRpcs.includes(name))) throw Error(`unexpected data-API RPC: ${rpcs}`)
if(foreign.length) throw Error(`unexpected external hosts: ${foreign}`)
if(wrongBearers.length) throw Error(`API requests without the signed-in bearer: ${wrongBearers}`)
if(errors.length) throw Error(JSON.stringify(errors))
console.log(`${mode}: dashboard entry and direct page fixture passed; independent-evidence requests: ${[...new Set(calls)].join(', ') || 'none'}; data-API RPCs: ${[...new Set(rpcs)].join(', ') || 'none'}`)
await browser.close()
