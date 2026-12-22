import { mint, dashboardSession } from '../platform/token.mjs'
import { rpcFor, answer } from './api-calls.mjs'
import { launchOptions } from '../../apps/web/tests/fixtures/identity-session.mjs'
import { readFile } from 'node:fs/promises'
import { chromium } from '../../apps/web/node_modules/playwright/index.mjs'
const base=process.env.FIXTURE_REST
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('loopback only')
const site='00000000-0000-0000-0000-000000000003', src='00000000-0000-0000-0000-000000000006', cmp='00000000-0000-0000-0000-000000000007'
const state=process.env.STACK_STATE
const web=process.env.WEB_ORIGIN, api=`http://127.0.0.1:${process.env.API_PORT}`
// Data API calls from this script act as each HTP user; the browser carries the stand-in provider's token, as the dashboard does.
const owner=mint(state,'user','00000000-0000-0000-0000-000000000001'), other=mint(state,'user','00000000-0000-0000-0000-000000000002')
const person={'00000000-0000-0000-0000-000000000001':mint(state,'person','404960000000000001'),'00000000-0000-0000-0000-000000000002':mint(state,'person','404960000000000002')}
const rpc=async (token,name,body)=>{const r=await fetch(`${base}/rest/v1/rpc/${name}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body)});const text=await r.text();return {status:r.status,text,json:JSON.parse(text||'null'),bytes:Buffer.byteLength(text)}}
const cases=[['independent_audit_history',{p_website_id:site}],['independent_audit_history',{p_website_id:site,p_id:src}],['independent_comparison_history',{p_website_id:site}],['independent_comparison_detail',{p_website_id:site,p_comparison_id:cmp}]]
for(const [name,body] of cases){const a=await rpc(owner,name,body),b=await rpc(other,name,body);if(a.status!==200 || b.status!==403)throw Error(`${name}: ${a.status}/${b.status} ${a.text} ${b.text}`);console.log(`${name} ${body.p_id||body.p_comparison_id?'detail':'list'}: ${a.bytes} bytes; nonowner ${b.status}`)}
const bounded=await rpc(owner,'independent_audit_history',{p_website_id:'00000000-0000-0000-0000-000000000008'});if(bounded.status!==200 || bounded.json.items.length!==100 || !bounded.json.next_cursor)throw Error('bounded list pagination');console.log(`bounded 100-item import list (1024-byte metadata note): ${bounded.bytes} bytes`);const next=await rpc(owner,'independent_audit_history',{p_website_id:'00000000-0000-0000-0000-000000000008',p_before:bounded.json.next_cursor.before,p_before_id:bounded.json.next_cursor.before_id});if(next.status!==200 || next.json.items.length!==1 || next.json.next_cursor)throw Error('bounded second page');
for(const [name,body] of [['import_independent_audit',{p_website_id:site,p_format:'controlled-csv-v1',p_source:'url,rule,state',p_metadata:{}}],['save_independent_comparison',{p_website_id:site,p_import_id:src,p_delivery_id:'00000000-0000-0000-0000-000000000004',p_asserted:true}],['delete_independent_audit_evidence',{p_website_id:site,p_confirmation:'DELETE INDEPENDENT EVIDENCE',p_export_fingerprint:'x'}],['independent_evidence_fingerprint',{p_website_id:site}]]){const r=await rpc(owner,name,body);if(r.status!==403)throw Error(`unexpected denial ${name}: ${r.status}`);console.log(`${name}: held ${r.status}`)}
const browser=await chromium.launch(launchOptions());
try { for(const [label,token,id] of [['owner',owner,'00000000-0000-0000-0000-000000000001'],['nonowner',other,'00000000-0000-0000-0000-000000000002']]){
 const page=await browser.newPage(), calls=[],errors=[]; page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(([key,value])=>localStorage.setItem(key,value),dashboardSession(person[id]));
 await page.route('**/*',async route=>{const u=new URL(route.request().url());if(u.origin===api){const name=rpcFor(route.request(),u);if(name)calls.push(name);if(u.pathname==='/websites')return answer(route,web,{items:[{id:site,fqdn:'fixture.invalid'}],has_more:false})} if(u.hostname!=='127.0.0.1')return route.abort(); return route.continue()});
 await page.goto(`${web}/independent-audits`);
 if(label==='owner'){await page.getByRole('button',{name:/s15-controlled.csv/}).waitFor();await page.getByRole('button',{name:/s15-controlled.csv/}).click();const download=page.waitForEvent('download');await page.getByRole('button',{name:'Download original CSV'}).click();const d=await download;const got=await readFile(await d.path(),'utf8'),expected=await readFile('apps/web/tests/fixtures/s15-controlled.csv','utf8');if(got!==expected)throw Error('CSV mismatch');await page.getByRole('button',{name:/s15-metadata-1/}).click();await page.getByRole('table').waitFor();await page.getByRole('table').getByText('https://fixture.invalid/missing-title',{exact:true}).first().waitFor();for(const name of ['Save import','Save comparison','Delete independent evidence','Export all independent evidence'])if(await page.getByRole('button',{name,exact:true}).count())throw Error(`visible ${name}`)}else {await page.getByRole('alert').first().waitFor()}
 if(errors.length)throw Error(errors.join(';'));const allowed=['independent_audit_history','independent_comparison_history','independent_comparison_detail'];if(calls.some(x=>!allowed.includes(x)))throw Error(`unexpected RPC ${calls}`);console.log(`${label} browser RPCs: ${calls.join(', ')}`);await page.close()
} } finally {await browser.close()}
