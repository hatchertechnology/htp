// Mocked sign-in and data; runs against the built static dashboard only
// (`npm run build:static`, then `npm run static:serve`; loopback, override the
// origin with HTP_TEST_ORIGIN). The identity provider, the HTP API and the data
// API are answered here; any other host fails the run. Set HTP_FIXTURE_CHROME
// to use a system Chrome.
// Needs a build with NUXT_PUBLIC_ROLLOUT_COMPARISONS=true.
import { chromium } from 'playwright'
import { API_HOST, DATA_HOST, accessTokenFor, identityProvider, launchOptions, seedIdentity } from './identity-session.mjs'
const origin = process.env.HTP_TEST_ORIGIN || 'http://127.0.0.1:8788'
const target = new URL(origin)
if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('This test only runs against loopback HTTP.')
const browser=await chromium.launch(launchOptions()), page=await browser.newPage(), errors=[], rpcs=[], foreign=[], wrongBearers=[]
page.on('pageerror',e=>errors.push(e.message))
const id='00000000-0000-0000-0000-000000000003', a='00000000-0000-0000-0000-000000000004', b='00000000-0000-0000-0000-000000000005', src='00000000-0000-0000-0000-000000000006', user='00000000-0000-0000-0000-000000000001'
await seedIdentity(page, user, 'owner@example.test')
const provider = identityProvider({ account: () => ({ sub: user, email: 'owner@example.test' }) })
const report={schema_version:1,engine_version:'0.2.0',ruleset_version:'2026-11-01.1',outcome:'completed',stop_reason:'frontier_exhausted',coverage_complete:true,pages:[{url:'https://example.com/',status:200,content_type:'text/html',error:null,is_resource:false,blocked_by_robots:false,flags:[],extraction_truncated:false}],findings:[]}
const snapshot={id:'00000000-0000-0000-0000-000000000007',fqdn:'old.example.com',created_at:'saved comparison',semantics:'s15-metadata-1',import_id:src,delivery_id:a,unmodified_v1_asserted:true}
const unsupported={...snapshot,id:'00000000-0000-0000-0000-000000000008',created_at:'future comparison',semantics:'future-semantics'}
const source={id:src,fqdn:'example.com',source_text:'url,rule,state\nhttps://example.com/,missing_title,absent\n',metadata:{filename:'example.csv'},source_sha256:'x'}
await page.route('**/*',async route=>{
 const request=route.request(), u=new URL(request.url()), path=u.pathname, method=request.method()
 const json=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)})
 if(u.hostname===target.hostname) return route.continue()
 if(await provider(route,u)) return
 if(u.hostname===DATA_HOST){ if(path.startsWith('/rest/v1/rpc/')) rpcs.push(path.split('/').pop()); return json(null) }
 if(u.hostname!==API_HOST){ foreign.push(`${u.hostname}${path}`); return route.abort() }
 if(request.headers().authorization!==`Bearer ${accessTokenFor(user)}`) wrongBearers.push(path)
 if(path==='/secured') return json({})
 if(path==='/websites') return json({items:[{id,fqdn:'example.com'}],has_more:false})
 if(path.startsWith('/providers/google/')||path.startsWith('/providers/bing/')) return json({connected:false,configured:false})
 const base=`/websites/${id}`
 if(path===`${base}/seo/audits`) return json({items:[{delivery_id:a,scan_at:'run one',summary:{outcome:'completed'}},{delivery_id:b,scan_at:'run two',summary:{outcome:'completed'}}],next_cursor:null})
 if(path.startsWith(`${base}/seo/audits/`)) return json({report})
 if(method==='GET'&&path===`${base}/independent-audits`) return json({items:[source],next_cursor:null})
 if(method==='GET'&&path===`${base}/independent-audits/${src}`) return json(source)
 if(method==='GET'&&path===`${base}/independent-comparisons`) return json({items:[snapshot,unsupported],next_cursor:null})
 if(method==='GET'&&path.startsWith(`${base}/independent-comparisons/`)) return json({comparison:path.endsWith(unsupported.id)?unsupported:snapshot,source,seosmith:{fqdn:'example.com',report,report_json:'original report',sha256:'abc'}})
 if(method==='GET'&&path===`${base}/independent-evidence/fingerprint`) return json('fingerprint')
 return json({error:'unmatched fixture API route'},404)
})
await page.goto(`${origin}/independent-audits`); await page.getByRole('button',{name:/example.csv/}).waitFor({timeout:20000}); await page.getByRole('button',{name:/saved comparison/}).click(); await page.getByText(/Compared SEOsmith report/).waitFor(); const select=page.getByLabel('SEOsmith run'); const box=page.getByRole('checkbox'); if(!await box.isChecked()) throw Error('saved assertion not restored'); await select.selectOption(b); if(await box.isChecked()) throw Error('assertion persisted across run switch'); await box.check(); await page.getByRole('button',{name:/example.csv/}).click(); await page.getByText(/Original file: example\.csv/).waitFor(); if(await select.inputValue() !== '' || await box.isChecked() || await page.getByRole('table').count()) throw Error('import switch retained prior run'); if(await page.getByText(/Compared SEOsmith report/).count()) throw Error('import switch retained prior report metadata'); const downloadPromise=page.waitForEvent('download'); await page.getByRole('button',{name:'Export all independent evidence'}).click(); const download=await downloadPromise; const {readFile}=await import('node:fs/promises'); const exported=JSON.parse(await readFile(await download.path(),'utf8')); if(exported.sources.length!==1 || exported.comparisons[0].seosmith.report_json!=='original report' || exported.comparisons[0].comparison.fqdn!=='old.example.com') throw Error('incomplete export'); await page.getByRole('button',{name:/future comparison/}).click(); await page.getByRole('alert').getByText(/unsupported semantics/).waitFor(); if(await page.getByRole('table').count()) throw Error('unsupported semantics replayed'); if(rpcs.some(name=>name.startsWith('independent_')||name.includes('independent'))) throw Error(`independent evidence read through a data-API RPC: ${rpcs}`); if(foreign.length) throw Error(`unexpected external hosts: ${foreign}`); if(wrongBearers.length) throw Error(`API requests without the signed-in bearer: ${wrongBearers}`); console.log('signed-in mock: replay, import/run reset, unsupported version and complete export passed; page errors:',JSON.stringify(errors)); await browser.close(); if(errors.length) process.exitCode=1
