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
import { validate } from './prototype/validate.mjs'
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
const sourceFiles=['run.mjs','prototype/validate.mjs','prototype/install.sql','prototype/check.mjs','prototype/schema.json','prototype/registry.json','prototype/url-cases.json']
const sourceHashes=Object.fromEntries(sourceFiles.map(path=>[path,sha(readFileSync(new URL(path,import.meta.url)))]))
const evidence={source_inputs:sourceHashes,status:'running',node:process.version,api_binary_sha256:sha(readFileSync(join(root,'target/debug/htp-api'))),harness_sha256:sha(readFileSync(fileURLToPath(import.meta.url))),htp_head:git(root),producer_head:git(producer),pg_image:pgImage,postgrest_image:restImage,checks:[],migrations:[]}
let api, gateway, prototypeActive=false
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
 // Dedicated connection: preserve early auth responses even if the server stops
 // reading a large unauthorized body. No automatic retries or request replays.
 return new Promise((resolve,reject)=>{
  let responding=false
  const req=proxyRequest(apiUrl+path,{method:method??(body===undefined?'GET':'POST'),headers:{...headers,connection:'close'},agent:false},res=>{
   responding=true;const chunks=[]
   res.on('data',chunk=>chunks.push(chunk));res.on('error',reject)
   res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString('utf8'),cache:res.headers['cache-control']??null}))
  })
  req.setTimeout(30000,()=>req.destroy(new Error('HTTP request timeout')))
  req.on('error',error=>{if(!responding)reject(error)})
  req.end(body===undefined?undefined:JSON.stringify(body))
 })
}
async function worker(raw,options={}){const id=JSON.parse(raw).request.request_id;return call('/integrations/seosmith/audits',{body:{delivery_id:id,sha256:options.hash??sha(raw),report_json:raw},bearer:options.token??token,key:options.key??id})}
async function imported(raw,bearer){return call(`/websites/${site}/seo/audits/import`,{body:{report_json:raw},bearer})}
function receipt(response,raw){assert.equal(response.status,200,response.body);const id=JSON.parse(raw).request.request_id;assert.deepEqual(JSON.parse(response.body),{delivery_id:id,sha256:sha(raw),accepted:true});assert.equal(response.cache,'no-store')}
function deny(response){assert.ok(response.status>=400&&response.status<500,`${response.status} ${response.body}`);assert.ok(!response.body.includes('"accepted":true'))}
async function anonymousImportDenied(raw){
 const before=count()
 try{deny(await imported(raw))}catch(error){
  // Actual HTP middleware rejects before reading this maximum-sized anonymous
  // body; TCP may reset before an HTTP response. This is explicitly not a401.
  if(error.code!=='EPIPE'||Buffer.byteLength(raw)!==4952756)throw error
  evidence.early_transport_denials??=[]
  evidence.early_transport_denials.push({actor:'anonymous',report_bytes:4952756,error:'EPIPE',http_status:null,no_accepted_receipt:true,audit_rows_unchanged:count()===before})
  console.log('OBSERVED anonymous exact-cap transport denial EPIPE (no HTTP status)')
 }
 assert.equal(count(),before,'anonymous import must not store an audit')
}
const count=()=>Number(sql('select count(*) from public.seosmith_audits;'))
function reset(){sql('truncate public.seosmith_audits cascade;')}
try {
 assert.equal(spawnSync('git',['status','--porcelain'],{cwd:root,encoding:'utf8'}).stdout,'','HTP source must be clean for exact-head evidence')
 const manifestRaw=readFileSync(join(bundle,'manifest.json'));assert.equal(sha(manifestRaw),'2491686040291c370cae4c1aa19d536c22c3ce084b6257c1ce13eea0a33112ae')
 const manifest=JSON.parse(manifestRaw);for(const e of manifest.files){const b=readFileSync(join(bundle,e.path));assert.equal(b.length,e.bytes);assert.equal(sha(b),e.sha256)}
 evidence.bundle_sha256=sha(manifestRaw);note('pinned bundle 61/61')
 evidence.image_ids={postgres:command(['image','inspect','--format','{{.Id}}',pgImage]),postgrest:command(['image','inspect','--format','{{.Id}}',restImage])}
 command(['run','-d','--rm','--name',pg,'--memory','3g','--shm-size','256m','--tmpfs','/var/lib/postgresql/data:rw,size=2g','-e',`POSTGRES_PASSWORD=${password}`,'-p','127.0.0.1::3000',pgImage]);containers.push(pg)
 await ready(()=>{try{return sql('select 1;')==='1'}catch{return false}},'PG17')
 evidence.postgres=sql('select version();')
 sql(`create or replace function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
 create or replace function auth.uid() returns uuid language sql stable as $$select (auth.jwt()->>'sub')::uuid$$;
 alter role authenticator password '${password}'; grant anon,authenticated to authenticator;`)
 const migrations=['20261028142440_create_websites.sql','20261031053344_seosmith_audits.sql','20261031053413_seosmith_history.sql','20261031053524_seosmith_explicit_function_privileges.sql','20261101054016_seosmith_expanded_evidence.sql','20261101060006_seosmith_policy_exclusions.sql','20261116210550_seosmith_versioned_receiver.sql','20261116221958_seosmith_summary_target_lookup.sql','20261116223631_h01_scanner_budget.sql','20261116224641_seosmith_summary_compact_input.sql','20261117120000_seosmith_ingest_budget.sql','20261121120000_seosmith_input_cap.sql','20261121130000_seosmith_rfc3339_intervals.sql']
 for(const path of migrations){const raw=readFileSync(join(root,'supabase/migrations',path));sql(raw.toString());evidence.migrations.push({path,sha256:sha(raw)})}
 sql(`insert into auth.users(id) values('${owner}'),('${other}');insert into public.websites(id,owner_id,fqdn) values('${site}','${owner}','example.com');insert into public.seosmith_bindings(website_id,token_sha256) values('${site}','${sha(token)}');`)
 command(['run','-d','--rm','--name',rest,'--network',`container:${pg}`,'-e',`PGRST_DB_URI=postgres://authenticator:${password}@127.0.0.1:5432/postgres`,'-e','PGRST_DB_ANON_ROLE=anon','-e','PGRST_DB_SCHEMAS=public','-e','PGRST_DB_EXTRA_SEARCH_PATH=public,extensions','-e',`PGRST_JWT_SECRET=${JSON.stringify(jwks)}`,'-e','PGRST_DB_CONFIG=false',restImage]);containers.push(rest)
 const restUrl='http://'+command(['port',pg,'3000/tcp']).trim()
 await ready(async()=>{const r=await fetch(restUrl+'/rpc/seosmith_receiver_capabilities',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});return r.status===200},'PostgREST')
 gateway=createServer(async(req,res)=>{
  if(req.url==='/auth/v1/.well-known/jwks.json'){res.setHeader('content-type','application/json');res.end(JSON.stringify(jwks));return}
  if(!req.url.startsWith('/rest/v1/')){res.writeHead(404);res.end();return}
  let buffered
  if(prototypeActive&&req.method==='POST'&&['/rest/v1/rpc/ingest_seosmith_audit','/rest/v1/rpc/import_seosmith_audit'].includes(req.url)){
   try{
    const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;assert.ok(size<=32*1024*1024);chunks.push(chunk)}buffered=Buffer.concat(chunks)
    const envelope=JSON.parse(buffered),raw=envelope.p_report_json
    if(JSON.parse(raw).schema_version===4){
     const checked=validate(raw),b64=s=>Buffer.from(s).toString('base64'),lit=s=>`convert_from(decode('${b64(s)}','base64'),'UTF8')`
     sql(`insert into s14_disposable.validated(sha,raw,report,summary) values('${sha(raw)}',${lit(raw)},${lit(raw)}::jsonb,${lit(JSON.stringify(checked.summary))}::jsonb) on conflict(sha) do nothing;`)
    }
   }catch(error){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:'s14_prototype_validation'}));return}
  }
  const target=new URL(req.url.slice('/rest/v1'.length),restUrl)
  const forward=proxyRequest(target,{method:req.method,headers:{...req.headers,host:target.host}},up=>{res.writeHead(up.statusCode,up.headers);up.pipe(res)})
  forward.on('error',()=>{res.writeHead(502);res.end()});if(buffered)forward.end(buffered);else req.pipe(forward)
 })
 await new Promise(r=>gateway.listen(0,'127.0.0.1',r));gatewayUrl=`http://127.0.0.1:${gateway.address().port}`
 // Reserve an ephemeral API port; startup is polled, not assumed ready.
 const portServer=createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const apiPort=portServer.address().port;await new Promise(r=>portServer.close(r));apiUrl=`http://127.0.0.1:${apiPort}`
 api=spawn(join(root,'target/debug/htp-api'),[],{env:{...process.env,SUPABASE_URL:gatewayUrl,SUPABASE_PUBLISHABLE_KEY:'disposable-public-key',BIND_ADDR:`127.0.0.1:${apiPort}`,HTP_ROLLOUT_LIFECYCLE:'false',HTP_ROLLOUT_SEARCH_EVIDENCE:'false'},stdio:['ignore','ignore','ignore']})
 await ready(async()=>{const r=await fetch(apiUrl+'/');return r.ok},'HTP API')
 if(process.argv.slice(4).includes('--fail-after-startup'))throw new Error('injected disposable cleanup failure')
 if(process.argv.slice(4).includes('--fail-source-check'))throw new Error('injected source-check failure scenario')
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
  deny(await imported(raw,otherJwt));await anonymousImportDenied(raw);deny(await worker(raw+' '));deny(await worker(raw,{hash:'0'.repeat(64)}));deny(await worker(raw,{key:randomUUID()}));deny(await worker(raw,{token:randomBytes(32).toString('hex')}));assert.equal(count(),1)
  assert.equal(sql('select sha256 from public.seosmith_audits;'),sha(raw));note(`${label} worker/retry/import/read/negatives`)
  reset();receipt(await imported(raw,ownerJwt),raw);receipt(await worker(raw),raw);assert.equal(sql('select ingestion_source from public.seosmith_audits;'),'import');assert.equal(count(),1)
  sql('update public.seosmith_bindings set enabled=false;');deny(await worker(raw));sql('update public.seosmith_bindings set enabled=true;');note(`${label} import-first provenance and disabled retry`)
  reset();for(const [field,value] of [['binding_generation',0],['binding_generation',2],['website_id',other],['url','https://wrong.example/']]){const changed=structuredClone(r);changed.request[field]=value;deny(await worker(JSON.stringify(changed)));assert.equal(count(),0)}note(`${label} binding website/generation/FQDN denials`)
  receipt(await worker(raw),raw);sql(`update public.websites set fqdn='renamed.example' where id='${site}';`);deny(await worker(raw));const hidden=await call(`/websites/${site}/seo/audits/${r.request.request_id}`,{bearer:ownerJwt});assert.equal(hidden.status,404);assert.equal(count(),1);sql(`update public.websites set fqdn='example.com' where id='${site}';`);note(`${label} host rename hides retained history and denies replay`)
 }
 if(process.argv.slice(4).includes('--prototype')){
  for(const [local,upstream] of [['registry.json','registry-candidate.json'],['schema.json','schema-candidate.json']])assert.equal(sha(readFileSync(new URL('./prototype/'+local,import.meta.url))),sha(readFileSync(join(bundle,upstream))))
  sql(readFileSync(new URL('./prototype/install.sql',import.meta.url),'utf8'));prototypeActive=true
  assert.equal(sql("select bool_and(not has_schema_privilege(rolname,'s14_disposable','usage') and not has_table_privilege(rolname,'s14_disposable.validated','insert')) from pg_roles where rolname in ('anon','authenticated');"),'t');note('prototype private attestation ACLs deny API roles')
  evidence.prototype={validator_sha256:sourceHashes['prototype/validate.mjs'],bridge_sha256:sourceHashes['prototype/install.sql'],registry_sha256:sha(readFileSync(new URL('./prototype/registry.json',import.meta.url))),schema_sha256:sha(readFileSync(new URL('./prototype/schema.json',import.meta.url))),url_profile_sha256:sha(readFileSync(new URL('./prototype/url-cases.json',import.meta.url))),attestation:'private exact raw bytes; independently validated by receiver Node; not native SQL semantics'}
  let accepted=0,rejected=0,workerDenied=0
  for(const e of manifest.files.filter(e=>/^(v4-candidate-|invalid-)/.test(e.path))){
   reset();const raw=readFileSync(join(bundle,e.path),'utf8')
   const positive=e.expected_report_validation==='accept'&&e.path!=='v4-candidate-url-normalization.json'
   if(!positive){deny(await worker(raw));deny(await imported(raw,ownerJwt));assert.equal(count(),0);rejected++;continue}
   const report=JSON.parse(raw),workerResponse=await worker(raw)
   if(report.request.binding_generation!==1){deny(workerResponse);assert.equal(count(),0);workerDenied++}else{receipt(workerResponse,raw);receipt(await worker(raw),raw)}
   receipt(await imported(raw,ownerJwt),raw);assert.equal(count(),1)
   const read=await call(`/websites/${site}/seo/audits/${report.request.request_id}`,{bearer:ownerJwt});assert.equal(read.status,200,read.body);const saved=JSON.parse(read.body)
   assert.equal(saved.report_json,raw);assert.equal(saved.summary.summary_version,5);assert.deepEqual(saved.summary,validate(raw).summary)
   deny(await imported(raw,otherJwt));await anonymousImportDenied(raw);deny(await call(`/websites/${site}/seo/audits/${report.request.request_id}`,{bearer:otherJwt}))
   const whitespace=raw+' ';if(Buffer.byteLength(whitespace)<=4952756){deny(await imported(whitespace,ownerJwt));if(report.request.binding_generation===1)deny(await worker(whitespace))}
   assert.equal(count(),1);accepted++
  }
  note('prototype independent semantic positives/negatives both authenticated paths',{accepted_owner:accepted,accepted_worker:accepted-workerDenied,binding_denied_worker:workerDenied,rejected_both:rejected})
  const complete=readFileSync(join(bundle,'v4-candidate-complete.json'),'utf8'),base=JSON.parse(complete)
  const mutations=[['forged scalar',r=>r.policy_guidance.candidate.records[0].outcome='advisory_not_triggered'],['source mismatch',r=>r.pages[0].words+=1000],['omitted state',r=>r.policy_guidance.candidate.coverage[0].outcomes={advisory_triggered:999}],['manifest population',r=>r.policy_guidance.manifest[0].candidates.pop()],['observation fact',r=>r.policy_guidance.candidate.records.find(x=>x.observed_fact!==undefined).observed_fact='forged'],['policy duration',r=>r.request.max_duration_seconds++],['unknown record key',r=>r.policy_guidance.candidate.records[0].forged=true],['A-label URL',r=>r.pages[0].links[0].url='https://xn--a.example/'],['unknown schema',r=>r.schema_version=5],['inherited schema key',r=>Object.defineProperty(r.pages[0],'__proto__',{value:{forged:true},enumerable:true})],['policy string path bound',r=>r.findings[0].details.policy_canonical_json='x'.repeat(16385)],['rebound empty seed query',r=>{r.request.url+='?';const p=JSON.parse(r.policy_guidance.candidate.policy_canonical_json);p.collection.seed_url=r.request.url;r.policy_guidance.candidate.policy_canonical_json=JSON.stringify(p);r.policy_guidance.candidate.policy_digest='sha256:'+sha(r.policy_guidance.candidate.policy_canonical_json);for(const rec of r.policy_guidance.candidate.records)rec.policy_ref=r.policy_guidance.candidate.policy_digest}]]
  for(const [name,mutate] of mutations){reset();const r=structuredClone(base);mutate(r);const raw=JSON.stringify(r);deny(await worker(raw));deny(await imported(raw,ownerJwt));assert.equal(count(),0);note(`prototype mutation ${name}`)}
  reset();receipt(await imported(complete,ownerJwt),complete);receipt(await worker(complete),complete);assert.equal(sql('select ingestion_source from public.seosmith_audits;'),'import')
  sql('update public.seosmith_bindings set enabled=false;');deny(await worker(complete));sql('update public.seosmith_bindings set enabled=true;');note('prototype import-first no provenance upgrade and revoked retry')
  for(const label of ['seosmith-expanded.json','contracts/v2-complete.json']){
   reset();const r=JSON.parse(readFileSync(join(root,'supabase/tests/fixtures',label),'utf8'));r.request.website_id=site;r.request.request_id=randomUUID();r.request.binding_generation=1;const raw=JSON.stringify(r)
   receipt(await worker(raw),raw);receipt(await imported(raw,ownerJwt),raw);const read=await call(`/websites/${site}/seo/audits/${r.request.request_id}`,{bearer:ownerJwt});assert.equal(JSON.parse(read.body).report_json,raw);assert.equal(JSON.parse(read.body).summary.summary_version,4)
  }
  note('prototype bridge preserves actual legacy/v2 ingestion and reads')
  reset();receipt(await worker(complete),complete)
  sql(`update public.websites set fqdn='renamed.example' where id='${site}';`);deny(await worker(complete));deny(await imported(complete,ownerJwt));assert.equal((await call(`/websites/${site}/seo/audits/${base.request.request_id}`,{bearer:ownerJwt})).status,404);assert.equal(count(),1);sql(`update public.websites set fqdn='example.com' where id='${site}';`);note('prototype schema4 current-host rename isolation')
  // Bypass the validating gateway: unvalidated schema4 bytes must fail at the SQL bridge.
  reset();const unvalidated=JSON.stringify({...base,request:{...base.request,request_id:randomUUID()}})
  const bypass=await fetch(restUrl+'/rpc/ingest_seosmith_audit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({p_token:token,p_delivery_id:JSON.parse(unvalidated).request.request_id,p_sha256:sha(unvalidated),p_report_json:unvalidated})});assert.equal(bypass.status,400);assert.equal(count(),0);note('prototype direct RPC cannot bypass validation attestation')
  assert.deepEqual(JSON.parse((await call('/integrations/seosmith/capabilities')).body).schema_versions,[1,2]);note('prototype does not advertise production support')
 }
 evidence.status='pass';evidence.limitations=['Synthetic locally signed RSA identities; no GoTrue sign-in flow','Pinned receiver migration subset, not whole HTP deployment',prototypeActive?'Schema4 positive acceptance only through independent Node validator/private test attestation; not a native SQL production validator':'Schema4 is rejected, not accepted; complete semantic validator and summary/display remain required','URL candidate tests separate; no production URL admission change']
} catch(e) {evidence.status='fail';evidence.error=String(e);throw e}
finally {
 const cleanupErrors=[],sourceErrors=[]
 const inspect=(label,check)=>{try{if(!check())sourceErrors.push(label)}catch(error){sourceErrors.push(`${label}: ${error.code??error.name}`)}}
 try{
  for(const [path,digest] of Object.entries(sourceHashes))inspect('source changed/unreadable: '+path,()=>sha(readFileSync(new URL(path,import.meta.url)))===digest)
  inspect('source HEAD changed/unreadable',()=>git(root)===evidence.htp_head)
  inspect('API binary changed/unreadable',()=>sha(readFileSync(join(root,'target/debug/htp-api')))===evidence.api_binary_sha256)
  inspect('producer bundle changed/unreadable',()=>{const pinned=JSON.parse(readFileSync(join(bundle,'manifest.json')));for(const e of pinned.files){const b=readFileSync(join(bundle,e.path));assert.equal(b.length,e.bytes);assert.equal(sha(b),e.sha256)}return sha(readFileSync(join(bundle,'manifest.json')))===evidence.bundle_sha256})
  if(process.argv.slice(4).includes('--fail-source-check'))inspect('injected missing source read',()=>readFileSync(join(work,'absent-source-probe')))
 }catch(error){sourceErrors.push(`unexpected source inspection: ${error.name}`)}
 finally{
  // Resource teardown is never conditional on provenance inspection or output writes.
  try{
   if(api&&api.exitCode===null&&api.signalCode===null){
    const exited=new Promise(r=>api.once('exit',r));api.kill('SIGTERM');await Promise.race([exited,delay(2000)])
    if(api.exitCode===null&&api.signalCode===null){api.kill('SIGKILL');await Promise.race([exited,delay(2000)])}
    if(api.exitCode===null&&api.signalCode===null)cleanupErrors.push('API process did not exit')
   }
  }catch(error){cleanupErrors.push(`API teardown: ${error.name}`)}
  evidence.api_pid=api?.pid??null;evidence.api_exit_code=api?.exitCode??null;evidence.api_exit_signal=api?.signalCode??null
  try{if(gateway)await new Promise((resolve,reject)=>{gateway.closeAllConnections();gateway.close(error=>error?reject(error):resolve())})}catch(error){cleanupErrors.push(`gateway teardown: ${error.name}`)}
  evidence.gateway_closed=!gateway?.listening;evidence.container_cleanup=[]
  for(const c of containers.reverse()){
   try{
    const removed=spawnSync('podman',['rm','-f',c],{stdio:'ignore'}),exists=spawnSync('podman',['container','exists',c],{stdio:'ignore'})
    evidence.container_cleanup.push({name:c,remove_status:removed.status,exists_status:exists.status})
    if(exists.status!==1)cleanupErrors.push(`container absence unverified: ${c}`)
   }catch(error){cleanupErrors.push(`container teardown ${c}: ${error.name}`)}
  }
  evidence.cleaned_up=cleanupErrors.length===0;evidence.cleanup_errors=cleanupErrors;evidence.source_stable=sourceErrors.length===0;evidence.source_errors=sourceErrors
  if(cleanupErrors.length||sourceErrors.length)evidence.status='fail'
  try{writeFileSync(output,JSON.stringify(evidence,null,2)+'\n');console.log(`Evidence ${output} (${evidence.status})`)}finally{rmSync(work,{recursive:true,force:true})}
 }
 assert.equal(cleanupErrors.length+sourceErrors.length,0,[...cleanupErrors,...sourceErrors].join('; '))
}
