// Mocked sign-in and data; runs against the built static dashboard only
// (`npm run build:static`, then `npm run static:serve`; loopback, override the
// origin with HTP_TEST_ORIGIN). Default: a build with no rollout flags (held).
// HTP_ENABLED=1: a build with NUXT_PUBLIC_ROLLOUT_FORMS=true and
// NUXT_PUBLIC_ROLLOUT_FORMS_CONFIRMATION=true (the non-pilot Forms page, which
// reads the owner's tables through the data API). The identity provider, the
// HTP API and the data API are answered here; any other host fails the run.
// Set HTP_FIXTURE_CHROME to use a system Chrome.
import { chromium } from 'playwright'
import { API_HOST, DATA_HOST, accessTokenFor, identityProvider, launchOptions, seedIdentity } from './identity-session.mjs'
const origin = process.env.HTP_TEST_ORIGIN || 'http://127.0.0.1:8788'
const target = new URL(origin)
if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('This test only runs against loopback HTTP.')
let rpcCalls = 0
const unmatchedApi = [], independentCalls = [], foreign = [], wrongBearers = []
const browser=await chromium.launch(launchOptions()), page=await browser.newPage(), errors=[]
page.on('pageerror',e=>errors.push(e.message))
const id='00000000-0000-0000-0000-000000000003', a='00000000-0000-0000-0000-000000000004', b='00000000-0000-0000-0000-000000000005', src='00000000-0000-0000-0000-000000000006', user='00000000-0000-0000-0000-000000000001'
await seedIdentity(page, user, 'owner@example.test')
const provider = identityProvider({ account: () => ({ sub: user, email: 'owner@example.test' }) })
const report={schema_version:1,engine_version:'0.2.0',ruleset_version:'2026-11-01.1',outcome:'completed',stop_reason:'frontier_exhausted',coverage_complete:true,pages:[{url:'https://example.com/',status:200,content_type:'text/html',error:null,is_resource:false,blocked_by_robots:false,flags:[],extraction_truncated:false}],findings:[]}
const snapshot={id:'00000000-0000-0000-0000-000000000007',fqdn:'old.example.com',created_at:'saved comparison',semantics:'s15-metadata-1',import_id:src,delivery_id:a,unmodified_v1_asserted:true}
const unsupported={...snapshot,id:'00000000-0000-0000-0000-000000000008',created_at:'future comparison',semantics:'future-semantics'}
const source={id:src,fqdn:'example.com',source_text:'url,rule,state\nhttps://example.com/,missing_title,absent\n',metadata:{filename:'example.csv'},source_sha256:'x'}
await page.route('**/*',async route=>{
 const request=route.request(), u=new URL(request.url()), path=u.pathname
 const json=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
 if(u.hostname===target.hostname) return route.continue()
 if(await provider(route,u)) return
 if(u.hostname===DATA_HOST){
   if(request.headers().authorization!==`Bearer ${accessTokenFor(user)}`) wrongBearers.push(`data ${path}`)
   if (path.includes('/rest/v1/rpc/')) rpcCalls++
   // The enabled non-pilot Forms page reads its synthetic owner data through the data API (PostgREST).
   if(path.endsWith('/website_forms')) return json([{id:'00000000-0000-0000-0000-000000000009',form_key:'fixture_form',name:'Fixture form',fields:[{key:'name',label:'Name',kind:'text',required:true,max_length:100}],active:true}])
   if(path.endsWith('/website_form_hosts')) return json([{id:'00000000-0000-0000-0000-000000000011',hostname:'example.com',verified_at:'2026-11-24'}])
   if(path.endsWith('/website_form_responses')) return json([{id:'00000000-0000-0000-0000-000000000010',received_at:'2026-11-24T12:00:00Z',status:'new',values:{name:'Fixture response'}}])
   if(path.endsWith('/website_form_recipients')||path.endsWith('/website_form_delivery_jobs')||path.endsWith('/website_form_origins')) return json([])
   return json(null)
 }
 if(u.hostname!==API_HOST){ foreign.push(`${u.hostname}${path}`); return route.abort() }
 // The dashboard calls the API origin directly (no /api prefix).
 if(request.headers().authorization!==`Bearer ${accessTokenFor(user)}`) wrongBearers.push(`api ${path}`)
 if(path==='/secured') return json({})
 if(path==='/websites') return json({items:[{id,fqdn:'example.com'}],has_more:false})
 if(path===`/websites/${id}/seo/audits`) return json({items:[{delivery_id:a,scan_at:'run one',summary:{outcome:'completed'}},{delivery_id:b,scan_at:'run two',summary:{outcome:'completed'}}],next_cursor:null})
 if(path.startsWith(`/websites/${id}/seo/audits/`)) return json({report})
 if(path.startsWith('/providers/google/')||path.startsWith('/providers/bing/')) return json({connected:false,configured:false})
 if(path.startsWith(`/websites/${id}/independent-`)) independentCalls.push(path)
 unmatchedApi.push(path)
 return json({error:'unmatched fixture API route'},500)
})
const finish=()=>{
  if(unmatchedApi.length) throw Error(`unmatched API routes: ${unmatchedApi.join(', ')}`)
  if(foreign.length) throw Error(`unexpected external hosts: ${foreign.join(', ')}`)
  if(wrongBearers.length) throw Error(`requests without the signed-in bearer: ${wrongBearers.join(', ')}`)
  if(errors.length) throw Error(JSON.stringify(errors))
}
if (process.env.HTP_ENABLED === '1') {
  await page.goto(`${origin}/websites`)
  await page.getByTestId('website-settings-fqdn').getByText('example.com').waitFor()
  await page.goto(`${origin}/forms`)
  await page.getByRole('heading',{name:'Forms',exact:true}).waitFor()
  await page.getByRole('tab',{name:'Responses'}).waitFor()
  if (await page.getByText('Forms are not available in this workspace yet.').count()) throw Error('enabled forms page showed the held message')
  await page.getByRole('button',{name:/Fixture form/}).waitFor()
  await page.getByRole('cell',{name:'Fixture response',exact:true}).waitFor()
  await page.goto(`${origin}/forms/confirm`)
  await page.getByRole('button',{name:'Confirm notifications'}).waitFor()
  finish()
  console.log('enabled app: forms page and confirmation controls available')
  await browser.close()
  process.exit(0)
}
await page.goto(`${origin}/independent-audits`)
await page.getByText('Independent audit comparisons are not available yet.').waitFor()
await page.waitForTimeout(1000)
if (rpcCalls) throw Error(`held comparison issued ${rpcCalls} RPCs`)
if (independentCalls.length) throw Error(`held comparison requested independent evidence: ${independentCalls}`)
if (await page.getByRole('button',{name:'Export all independent evidence'}).count()) throw Error('held comparison controls visible')
await page.goto(`${origin}/websites`)
await page.getByTestId('website-settings-fqdn').getByText('example.com').waitFor()
await page.goto(`${origin}/forms`)
await page.getByText('Forms are not available in this workspace yet.').waitFor()
if (await page.getByRole('link',{name:'Forms',exact:true}).count()) throw Error('held Forms nav link visible')
await page.goto(`${origin}/forms/confirm`)
await page.getByText('Form notifications are not available yet.').waitFor()
if (await page.getByRole('button',{name:'Confirm notifications'}).count()) throw Error('held confirmation visible')
finish()
console.log('held app: comparison makes no RPC or API request, forms and confirmation controls hidden')
await browser.close()
