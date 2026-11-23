// Disposable native PostgreSQL + PostgREST + real HTP API, synthetic RSA identities.
// No hosted URL, credentials or externally supplied database accepted.
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign, randomBytes, randomUUID } from 'node:crypto'
import { createServer, request as proxyRequest } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
const root=resolve(fileURLToPath(new URL('../../..',import.meta.url)))
const producer=resolve(process.argv[2]??'')
const bundle=join(producer,'fixtures/contracts/s14-wire-1-candidate')
const output=resolve(process.argv[3]??'/tmp/s14-auth-evidence.json')
const sha=x=>createHash('sha256').update(x).digest('hex')
const work=mkdtempSync(join(tmpdir(),'s14-auth-')), name=`s14-auth-${process.pid}`
const pg=`${name}-pg`, rest=`${name}-rest`, containers=[]
const password=randomBytes(24).toString('hex'), token=randomBytes(32).toString('hex')
const owner='00000000-0000-4000-8000-0000000000aa', other='00000000-0000-4000-8000-0000000000bb'
const site='00000000-0000-4000-8000-000000000002'
const pgImage='public.ecr.aws/supabase/postgres:17.11.0.004'
const restImage='public.ecr.aws/supabase/postgrest:v16.4'
const evidence={status:'running',node:process.version,api_binary_sha256:sha(readFileSync(join(root,'target/debug/htp-api'))),harness_sha256:sha(readFileSync(fileURLToPath(import.meta.url))),htp_head:git(root),producer_head:git(producer),pg_image:pgImage,postgrest_image:restImage,checks:[],migrations:[]}
let api, gateway
function git(cwd){const r=spawnSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'});assert.equal(r.status,0);return r.stdout.trim()}
function command(args,input){const r=spawnSync('podman',args,{input,encoding:'utf8',maxBuffer:20*1024*1024});assert.equal(r.status,0,`${args[0]} failed: ${r.stderr}`);return r.stdout.trim()}
function sql(text){return command(['exec','-i','-e',`PGPASSWORD=${password}`,pg,'psql','-X','-v','ON_ERROR_STOP=1','-qAt','-U','supabase_admin','-h','127.0.0.1','-d','postgres'],text)}
function note(name,detail={}){evidence.checks.push({name,...detail});console.log(`PASS ${name}`)}
async function ready(check,label){let last;for(let i=0;i<100;i++){try{if(await check())return}catch(e){last=e}await delay(200)}throw new Error(`${label} readiness failed: ${last??''}`)}
const key=generateKeyPairSync('rsa',{modulusLength:2048})
const jwk={...key.publicKey.export({format:'jwk'}),kid:'s14-disposable',alg:'RS256',use:'sig'}
const jwks={keys:[jwk]}
function jwt(subject,extra={}){const b=x=>Buffer.from(JSON.stringify(x)).toString('base64url');const body=b({alg:'RS256',kid:jwk.kid,typ:'JWT'})+'.'+b({sub:subject,role:'authenticated',is_anonymous:false,aud:'authenticated',iss:`${gatewayUrl}/auth/v1`,iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+900,...extra});return body+'.'+sign('RSA-SHA256',Buffer.from(body),key.privateKey).toString('base64url')}
let gatewayUrl,apiUrl
async function call(path,{body,bearer,key:idem,method}={}){
 const headers={};if(body!==undefined)headers['content-type']='application/json';if(bearer)headers.authorization=`Bearer ${bearer}`;if(idem)headers['idempotency-key']=idem
 const r=await fetch(apiUrl+path,{method:method??(body===undefined?'GET':'POST'),headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(30000)})
 return {status:r.status,body:await r.text(),cache:r.headers.get('cache-control')}
}
async function worker(raw,options={}){const id=JSON.parse(raw).request.request_id;return call('/integrations/seosmith/audits',{body:{delivery_id:id,sha256:options.hash??sha(raw),report_json:raw},bearer:options.token??token,key:options.key??id})}
async function imported(raw,bearer){return call(`/websites/${site}/seo/audits/import`,{body:{report_json:raw},bearer})}
function receipt(response,raw){assert.equal(response.status,200,response.body);const id=JSON.parse(raw).request.request_id;assert.deepEqual(JSON.parse(response.body),{delivery_id:id,sha256:sha(raw),accepted:true});assert.equal(response.cache,'no-store')}
function deny(response){assert.ok(response.status>=400&&response.status<500,`${response.status} ${response.body}`);assert.ok(!response.body.includes('"accepted":true'))}
const count=()=>Number(sql('select count(*) from public.seosmith_audits;'))
function reset(){sql('truncate public.seosmith_audits cascade;')}
try {
 const manifestRaw=readFileSync(join(bundle,'manifest.json'));assert.equal(sha(manifestRaw),'2491686040291c370cae4c1aa19d536c22c3ce084b6257c1ce13eea0a33112ae')
 const manifest=JSON.parse(manifestRaw);for(const e of manifest.files){const b=readFileSync(join(bundle,e.path));assert.equal(b.length,e.bytes);assert.equal(sha(b),e.sha256)}
 evidence.bundle_sha256=sha(manifestRaw);note('pinned bundle 61/61')
 evidence.image_ids={postgres:command(['image','inspect','--format','{{.Id}}',pgImage]),postgrest:command(['image','inspect','--format','{{.Id}}',restImage])}
 containers.push(pg)
 command(['run','-d','--rm','--name',pg,'--memory','3g','--shm-size','256m','--tmpfs','/var/lib/postgresql/data:rw,size=2g','-e',`POSTGRES_PASSWORD=${password}`,'-p','127.0.0.1::3000',pgImage])
 await ready(()=>{try{return sql('select 1;')==='1'}catch{return false}},'PG17')
 evidence.postgres=sql('select version();')
 sql(`create or replace function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
 create or replace function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;
 alter role authenticator password '${password}'; grant anon,authenticated to authenticator;`)
 const migrations=['20261028142440_create_websites.sql','20261031053344_seosmith_audits.sql','20261031053413_seosmith_history.sql','20261031053524_seosmith_explicit_function_privileges.sql','20261101054016_seosmith_expanded_evidence.sql','20261101060006_seosmith_policy_exclusions.sql','20261116210550_seosmith_versioned_receiver.sql','20261116221958_seosmith_summary_target_lookup.sql','20261116223631_h01_scanner_budget.sql','20261116224641_seosmith_summary_compact_input.sql','20261117120000_seosmith_ingest_budget.sql','20261121120000_seosmith_input_cap.sql','20261121130000_seosmith_rfc3339_intervals.sql']
 for(const path of migrations){const raw=readFileSync(join(root,'supabase/migrations',path));sql(raw.toString());evidence.migrations.push({path,sha256:sha(raw)})}
 sql(`insert into auth.users(id) values('${owner}'),('${other}');insert into public.websites(id,owner_id,fqdn) values('${site}','${owner}','example.com');insert into public.seosmith_bindings(website_id,token_sha256) values('${site}','${sha(token)}');`)
 containers.push(rest)
 command(['run','-d','--rm','--name',rest,'--network',`container:${pg}`,'-e',`PGRST_DB_URI=postgres://authenticator:${password}@127.0.0.1:5432/postgres`,'-e','PGRST_DB_ANON_ROLE=anon','-e','PGRST_DB_SCHEMAS=public','-e','PGRST_DB_EXTRA_SEARCH_PATH=public,extensions','-e',`PGRST_JWT_SECRET=${JSON.stringify(jwks)}`,'-e','PGRST_DB_CONFIG=false',restImage])
 const restUrl='http://'+command(['port',pg,'3000/tcp']).trim()
 await ready(async()=>{const r=await fetch(restUrl+'/rpc/seosmith_receiver_capabilities',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});return r.status===200},'PostgREST')
 gateway=createServer((req,res)=>{
  if(req.url==='/auth/v1/.well-known/jwks.json'){res.setHeader('content-type','application/json');res.end(JSON.stringify(jwks));return}
  if(!req.url.startsWith('/rest/v1/')){res.writeHead(404);res.end();return}
  const target=new URL(req.url.slice('/rest/v1'.length),restUrl)
  const forward=proxyRequest(target,{method:req.method,headers:{...req.headers,host:target.host}},up=>{res.writeHead(up.statusCode,up.headers);up.pipe(res)})
  forward.on('error',()=>{res.writeHead(502);res.end()});req.pipe(forward)
 })
 await new Promise(r=>gateway.listen(0,'127.0.0.1',r));gatewayUrl=`http://127.0.0.1:${gateway.address().port}`
 // Reserve an ephemeral API port; startup is polled, not assumed ready.
 const portServer=createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const apiPort=portServer.address().port;await new Promise(r=>portServer.close(r));apiUrl=`http://127.0.0.1:${apiPort}`
 api=spawn(join(root,'target/debug/htp-api'),[],{env:{...process.env,SUPABASE_URL:gatewayUrl,SUPABASE_PUBLISHABLE_KEY:'disposable-public-key',BIND_ADDR:`127.0.0.1:${apiPort}`,HTP_ROLLOUT_LIFECYCLE:'false',HTP_ROLLOUT_SEARCH_EVIDENCE:'false'},stdio:['ignore','ignore','ignore']})
 await ready(async()=>{const r=await fetch(apiUrl+'/');return r.ok},'HTP API')
 if(process.argv[4]==='--fail-after-startup')throw new Error('injected disposable cleanup failure')
 const ownerJwt=jwt(owner),otherJwt=jwt(other)
 // Both independent JWT verifiers must reject invalid signatures, expiration and audience.
 const ownerPath=`/websites/${site}/seo/audits`
 for(const [label,credential] of [['missing',undefined],['invalid-signature',ownerJwt.slice(0,-10)+'abcdefghij'],['expired',jwt(owner,{exp:1})],['wrong-audience',jwt(owner,{aud:'other'})],['anonymous-user',jwt(owner,{is_anonymous:true})]]){assert.equal((await call(ownerPath,{bearer:credential})).status,401);note(`owner auth ${label}`)}
 const caps=await call('/integrations/seosmith/capabilities');assert.deepEqual(JSON.parse(caps.body).schema_versions,[1,2]);note('real capability gate unchanged')
 // Schema4 positives and negatives remain rejected by BOTH real HTTP+RPC paths.
 let rejected=0
 for(const e of manifest.files.filter(e=>e.path.endsWith('.json')&&(e.path.startsWith('v4-candidate-')||e.path.startsWith('invalid-')))){
  reset();const raw=readFileSync(join(bundle,e.path),'utf8');deny(await worker(raw));deny(await imported(raw,ownerJwt));assert.equal(count(),0);rejected++
 }
 note('schema4 candidate both-path rejection/no rows',{files:rejected,requests:rejected*2})
 for(const name of ['complete','partial','omitted','intent','blocked','reordered','resolved']){reset();const raw=readFileSync(join(producer,`fixtures/policies/v3-local-${name}.json`),'utf8');deny(await worker(raw));deny(await imported(raw,ownerJwt));assert.equal(count(),0)}
 note('local schema3 seven fixtures rejected both paths',{files:7,requests:14})
 const rpc=async(name,body,bearer)=>{const r=await fetch(`${gatewayUrl}/rest/v1/rpc/${name}`,{method:'POST',headers:{'content-type':'application/json',...(bearer?{authorization:`Bearer ${bearer}`}:{})},body:JSON.stringify(body)});return {status:r.status,body:await r.text()}}
 const args={p_website_id:site,p_limit:50,p_before:null,p_before_id:null}
 assert.equal((await rpc('seosmith_audit_history',args,ownerJwt)).status,200)
 for(const credential of [otherJwt,undefined,ownerJwt.slice(0,-10)+'abcdefghij'])deny(await rpc('seosmith_audit_history',args,credential))
 note('direct PostgREST signature/owner/anonymous enforcement')
 // Legacy/v2 reports exercise true acceptance, exact replay, ownership and preserved bytes.
 for(const [label,path] of [['legacy','seosmith-expanded.json'],['v2','contracts/v2-complete.json']]){
  reset();let raw=readFileSync(join(root,'supabase/tests/fixtures',path),'utf8');let r=JSON.parse(raw);r.request.website_id=site;r.request.request_id=randomUUID();r.request.binding_generation=1;raw=JSON.stringify(r)
  receipt(await worker(raw),raw);receipt(await worker(raw),raw);receipt(await imported(raw,ownerJwt),raw);assert.equal(count(),1)
  assert.equal(sql(`select ingestion_source from public.seosmith_audits;`),'worker')
  const directWorker=await rpc('ingest_seosmith_audit',{p_token:token,p_delivery_id:r.request.request_id,p_sha256:sha(raw),p_report_json:raw});assert.equal(directWorker.status,200,directWorker.body);assert.deepEqual(JSON.parse(directWorker.body),JSON.parse((await worker(raw)).body))
  const directImport=await rpc('import_seosmith_audit',{p_website_id:site,p_report_json:raw},ownerJwt);assert.equal(directImport.status,200,directImport.body);assert.equal(count(),1)
  const detail=await call(`/websites/${site}/seo/audits/${r.request.request_id}`,{bearer:ownerJwt});assert.equal(detail.status,200,detail.body);assert.equal(JSON.parse(detail.body).report_json,raw)
  for(const who of [otherJwt,undefined])deny(await call(`/websites/${site}/seo/audits/${r.request.request_id}`,{bearer:who}))
  deny(await imported(raw,otherJwt));deny(await imported(raw));deny(await worker(raw+' '));deny(await worker(raw,{hash:'0'.repeat(64)}));deny(await worker(raw,{key:randomUUID()}));deny(await worker(raw,{token:randomBytes(32).toString('hex')}));assert.equal(count(),1)
  assert.equal(sql('select sha256 from public.seosmith_audits;'),sha(raw));note(`${label} worker/retry/import/read/negatives`)
  reset();receipt(await imported(raw,ownerJwt),raw);receipt(await worker(raw),raw);assert.equal(sql('select ingestion_source from public.seosmith_audits;'),'import');assert.equal(count(),1)
  sql('update public.seosmith_bindings set enabled=false;');deny(await worker(raw));sql('update public.seosmith_bindings set enabled=true;');note(`${label} import-first provenance and disabled retry`)
  reset();for(const [field,value] of [['binding_generation',0],['binding_generation',2],['website_id',other],['url','https://wrong.example/']]){const changed=structuredClone(r);changed.request[field]=value;deny(await worker(JSON.stringify(changed)));assert.equal(count(),0)}note(`${label} binding website/generation/FQDN denials`)
  receipt(await worker(raw),raw);sql(`update public.websites set fqdn='renamed.example' where id='${site}';`);deny(await worker(raw));const hidden=await call(`/websites/${site}/seo/audits/${r.request.request_id}`,{bearer:ownerJwt});assert.equal(hidden.status,404);assert.equal(count(),1);sql(`update public.websites set fqdn='example.com' where id='${site}';`);note(`${label} host rename hides retained history and denies replay`)
 }
 evidence.status='pass';evidence.limitations=['Synthetic locally signed RSA identities; no GoTrue sign-in flow','Pinned receiver migration subset, not whole HTP deployment','Schema4 is rejected, not accepted; complete semantic validator and summary/display remain required','URL candidate tests separate; no production URL admission change']
} catch(e) {evidence.status='fail';evidence.error=String(e);throw e}
finally {
 const cleanupErrors=[]
 if(api&&api.exitCode===null&&api.signalCode===null){
  const exited=new Promise(r=>api.once('exit',r));api.kill('SIGTERM');await Promise.race([exited,delay(2000)])
  if(api.exitCode===null&&api.signalCode===null){api.kill('SIGKILL');await Promise.race([exited,delay(2000)])}
  if(api.exitCode===null&&api.signalCode===null)cleanupErrors.push('API process did not exit')
 }
 if(gateway)await new Promise(r=>gateway.close(r))
 evidence.container_cleanup=[]
 for(const c of containers.reverse()){
  const removed=spawnSync('podman',['rm','-f',c],{stdio:'ignore'})
  const exists=spawnSync('podman',['container','exists',c],{stdio:'ignore'})
  evidence.container_cleanup.push({name:c,remove_status:removed.status,exists_status:exists.status})
  if(exists.status!==1)cleanupErrors.push(`container absence unverified: ${c}`)
 }
 evidence.cleaned_up=cleanupErrors.length===0;evidence.cleanup_errors=cleanupErrors
 if(cleanupErrors.length)evidence.status='fail';writeFileSync(output,JSON.stringify(evidence,null,2)+'\n');rmSync(work,{recursive:true,force:true});console.log(`Evidence ${output} (${evidence.status})`)
 assert.equal(cleanupErrors.length,0,cleanupErrors.join('; '))
}
