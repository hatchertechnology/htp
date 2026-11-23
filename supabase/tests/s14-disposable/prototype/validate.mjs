// Independent receiver review implementation. No producer code is imported.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const schema=JSON.parse(readFileSync(new URL('./schema.json',import.meta.url)))
const registry=JSON.parse(readFileSync(new URL('./registry.json',import.meta.url)))
const bytes=x=>Buffer.byteLength(x), encode=x=>JSON.stringify(x)
const hash=x=>'sha256:'+createHash('sha256').update(x).digest('hex')
const eq=(a,b,label)=>assert.deepEqual(a,b,label)
const need=(x,label)=>assert.ok(x,label)
const count=(o,k)=>{o[k]=(o[k]??0)+1}
const uint=(x,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(x)&&x>=0&&x<=max
const closed=(o,keys,optional=[])=>{need(o&&typeof o==='object'&&!Array.isArray(o),'object');eq(Object.keys(o).sort(),[...keys,...optional.filter(k=>Object.hasOwn(o,k))].sort(),'closed fields')}
function canon(x){if(Array.isArray(x))return '['+x.map(canon).join(',')+']';if(x&&typeof x==='object')return '{'+Object.keys(x).sort((a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b))).map(k=>encode(k)+':'+canon(x[k])).join(',')+'}';return encode(x)}
const tagged=entries=>entries.map(([k,v])=>`${k}=${bytes(v)}:${v}\n`).join('')
const defs=[['advisory','short_title','title_min','title'],['advisory','long_title','title_max','title'],['advisory','short_description','description_min','description'],['advisory','long_description','description_max','description'],['advisory','little_content','words_min','words'],['advisory','too_many_links','links_max','links'],['observation','noindex',null,'robots'],['observation','http_redirect',null,'status'],['observation','alternates_observed',null,'alternates'],['observation','external_target',null,'status'],['policy_violation','noindex','require_indexable','robots'],['policy_violation','http_redirect','forbid_redirects','status'],['observation','external_link',null,'links']]
// Interpret the finite pinned structural schema; semantics below are independent.
function structure(s,v){
 if(s===true)return;if(s===false)throw Error('forbidden schema value')
 if(s.anyOf){need(s.anyOf.some(x=>{try{structure(x,v);return true}catch{return false}}),'schema anyOf');return}
 const types=Array.isArray(s.type)?s.type:[s.type]
 if(s.type)need(types.some(t=>({null:v===null,object:v!==null&&typeof v==='object'&&!Array.isArray(v),array:Array.isArray(v),integer:Number.isInteger(v),number:typeof v==='number'&&Number.isFinite(v),boolean:typeof v==='boolean',string:typeof v==='string'})[t]),'schema type')
 if(Object.hasOwn(s,'const'))eq(v,s.const,'schema const')
 if(s.enum)need(s.enum.includes(v),'schema enum')
 if(typeof v==='number'){if(s.minimum!==undefined)need(v>=s.minimum,'schema minimum');if(s.maximum!==undefined)need(v<=s.maximum,'schema maximum')}
 if(Array.isArray(v)){if(s.minItems!==undefined)need(v.length>=s.minItems,'minItems');if(s.maxItems!==undefined)need(v.length<=s.maxItems,'maxItems');for(const [i,x] of v.entries())structure(s.prefixItems?.[i]??s.items??true,x)}
 else if(v&&typeof v==='object'){
  for(const k of s.required??[])need(Object.hasOwn(v,k),'schema required '+k)
  for(const [k,x] of Object.entries(v))structure(Object.hasOwn(s.properties??{},k)?s.properties[k]:(s.additionalProperties??true),x)
 }
}
function strings(v,path=[]){
 if(typeof v==='string')need(bytes(v)<=(path.length===3&&path[0]==='policy_guidance'&&path[1]==='candidate'&&path[2]==='policy_canonical_json'?65536:16384),'string byte bound')
 else if(Array.isArray(v))for(const x of v)strings(x,path)
 else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v)){need(bytes(k)<=16384,'key bytes');strings(x,[...path,k])}
}
export function parseRaw(raw,limit=4952756){
 need(typeof raw==='string'&&bytes(raw)<=limit,'byte limit')
 let i=0
 const ws=()=>{while(/[ \t\r\n]/.test(raw[i]??'')&&i<raw.length)i++}
 function string(){const start=i++;while(i<raw.length){if(raw[i]==='\\'){i+=2;continue}if(raw[i++]==='"'){const s=JSON.parse(raw.slice(start,i));need(!s.includes('\0')&&!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s),'unicode');return s}}throw Error('string')}
 function value(depth,path){ws();if(raw[i]==='"')return string();if(raw[i]==='{'||raw[i]==='['){need(depth<64,'depth');const object=raw[i++]==='{',close=object?'}':']',seen=new Set();ws();if(raw[i]===close){i++;return}let index=0;while(i<raw.length){ws();let key=String(index++);if(object){need(raw[i]==='"','key');key=string();need(!seen.has(key),'duplicate key');seen.add(key);ws();need(raw[i++]===':','colon')}value(depth+1,[...path,key]);ws();if(raw[i]===close){i++;return}need(raw[i++]===',','comma')}throw Error('container')}
  const start=i;while(i<raw.length&&!/[ \t\r\n,}\]]/.test(raw[i]))i++;const token=raw.slice(start,i);const parsed=JSON.parse(token)
  if(typeof parsed==='number'){
   const key=path.at(-1), integers=['schema_version','binding_generation','max_pages','max_resources','max_duration_seconds','delay_ms','depth','status','bytes','ttfb_ms','words','dom_nodes','title_min','title_max','description_min','description_max','words_min','links_max','candidates','emitted','omitted','count']
   if(integers.includes(key)||path.some(x=>['eligibility_counts','attempt_counts','outcomes','unknown_reasons'].includes(x)))need(/^(0|[1-9][0-9]*)$/.test(token)&&uint(parsed),'integer token')
  }
 }
 value(0,[]);ws();need(i===raw.length,'trailing data');return JSON.parse(raw)
}
export function admit(raw){
 need(typeof raw==='string','URL string');const u=new URL(raw)
 need(['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!raw.includes('#'),'URL scheme/credentials/fragment')
 need(!u.hostname.split('.').some(x=>x.startsWith('xn--')),'xn-- excluded')
 need(u.href===raw,'noncanonical URL');return u
}
const entity=p=>hash(`seosmith-entity-v1\n${p.is_resource?'resource':'page'}\n${p.url}`)
const html=p=>p.status>=200&&p.status<300&&['text/html','application/xhtml+xml','application/vnd.wap.xhtml+xml'].includes(p.content_type.split(';')[0].trim().toLowerCase())
const unavailable=p=>p.status===null||p.error!==null||p.blocked_by_robots||p.extraction_truncated
const noindex=p=>p.robots.split(/[, ;]/).some(s=>['noindex','none'].includes(s.toLowerCase()))
function instant(raw){
 const m=/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/.exec(raw)
 need(m,'RFC3339');const [y,mo,day,h,mi,se]=m.slice(1,7).map(Number)
 need(y>=1&&mo>=1&&mo<=12&&day>=1&&h<24&&mi<60&&se<60,'interval components')
 const d=new Date(0);d.setUTCFullYear(y,mo-1,day);d.setUTCHours(h,mi,se,0)
 need(d.getUTCFullYear()===y&&d.getUTCMonth()===mo-1&&d.getUTCDate()===day,'calendar date')
 const zone=m[8],zh=zone==='Z'?0:Number(zone.slice(1,3)),zm=zone==='Z'?0:Number(zone.slice(4));need(zh<24&&zm<60,'offset')
 const offset=(zh*60+zm)*60*(zone[0]==='-'?-1:1)
 return [BigInt(d.getTime()/1000-offset),m[7]??'']
}
export function validate(raw){
 const r=parseRaw(raw);structure(schema,r);strings(r);closed(r,['schema_version','engine_version','ruleset_version','request','started_at','finished_at','outcome','stop_reason','coverage_complete','pages','findings','policy_guidance'])
 need(r.schema_version===4&&typeof r.coverage_complete==='boolean'&&['completed','partial','cancelled','failed'].includes(r.outcome),'report dispatch')
 need(typeof r.engine_version==='string'&&typeof r.ruleset_version==='string','versions')
 const [startSecond,startFraction]=instant(r.started_at),[endSecond,endFraction]=instant(r.finished_at),digits=Math.max(startFraction.length,endFraction.length)
 need(endSecond>startSecond||(endSecond===startSecond&&endFraction.padEnd(digits,'0')>=startFraction.padEnd(digits,'0')),'interval order')
 const req=r.request;closed(req,['request_id','website_id','binding_generation','url','max_pages','max_duration_seconds','delay_ms','check_external_links','max_resources'])
 for(const k of ['request_id','website_id'])need(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(req[k]),'UUID')
 need(uint(req.binding_generation)&&uint(req.max_pages,20000)&&req.max_pages>=1&&uint(req.max_resources,20000)&&uint(req.max_duration_seconds,7200)&&req.max_duration_seconds>=10&&uint(req.delay_ms,60000)&&req.delay_ms>=1000&&typeof req.check_external_links==='boolean','request bounds')
 const seed=admit(req.url);need(!seed.port&&!req.url.includes('?'),'seed');const scoped=s=>{const u=admit(s);return u.hostname===seed.hostname&&!u.port}
 const g=r.policy_guidance;closed(g,['version','config','catalog','candidate','manifest']);need(g.version==='s14-wire-1','wire version');eq(g.catalog,registry.catalog,'fixed catalog')
 const policy=g.config;closed(policy,['title_min','title_max','description_min','description_max','words_min','links_max','require_indexable','forbid_redirects'])
 for(const [k,v] of Object.entries(policy))need(['require_indexable','forbid_redirects'].includes(k)?typeof v==='boolean':uint(v,1000000),'policy types')
 need(policy.title_min<=policy.title_max&&policy.description_min<=policy.description_max,'policy ranges')
 const c=g.candidate;closed(c,['policy_canonical_json','policy_digest','scope_digest','manifest_digest','observed_at','records','coverage'])
 parseRaw(c.policy_canonical_json,65536)
 const p={catalog_version:'s14-1',collection:{check_external_links:req.check_external_links,delay_ms:req.delay_ms,max_duration_seconds:req.max_duration_seconds,max_pages:req.max_pages,max_resources:req.max_resources,seed_url:req.url},engine_version:r.engine_version,policy,ruleset_version:r.ruleset_version,schema_version:4,validator_version:'s14-wire-1',wire_contract_version:'s14-wire-1'}
 eq(c.policy_canonical_json,canon(p),'canonical bound policy');eq(c.policy_digest,hash(c.policy_canonical_json),'policy digest')
 eq(c.scope_digest,hash('seosmith-scope-v1\n'+tagged([['website_id',req.website_id],['binding_generation',String(req.binding_generation)]])),'scope digest')
 eq(c.observed_at,{started_at:r.started_at,finished_at:r.finished_at},'interval inheritance')
 need(Array.isArray(r.pages)&&r.pages.length<=40000&&Array.isArray(r.findings)&&r.findings.length<=400000,'source bounds')
 need(r.pages.filter(p=>p.is_resource).length<=20000&&r.pages.filter(p=>!p.is_resource).length<=20000,'source kinds')
 const byUrl=new Map(),entities=new Set()
 for(const [i,page] of r.pages.entries()){
  need(typeof page.is_resource==='boolean'&&typeof page.blocked_by_robots==='boolean'&&typeof page.extraction_truncated==='boolean'&&(page.error===null||typeof page.error==='string')&&(page.status===null||uint(page.status,65535))&&uint(page.words)&&Array.isArray(page.links)&&Array.isArray(page.alternates),'page types')
  for(const k of ['title','description','content_type','robots'])need(typeof page[k]==='string','page string')
  admit(page.url);for(const link of page.links)admit(link.url);for(const alternate of page.alternates){admit(alternate.url);need(typeof alternate.language==='string','language')}
  const id=entity(page);need(!entities.has(id),'duplicate entity');entities.add(id)
  if(!scoped(page.url))need(!byUrl.has(page.url),'ambiguous external target')
  byUrl.set(page.url,{p:page,i})
 }
 const records=[],manifest=[],coverage=[];let observations=0
 for(const [category,rule,key,field] of defs){
  const pop=[]
  for(const [i,page] of r.pages.entries()){
   const inside=scoped(page.url)
   if(rule==='external_link'){
    if(!inside||page.is_resource)continue
    for(const [j,link] of page.links.entries()){
     if(scoped(link.url))continue
     const target=byUrl.get(link.url)
     const reason=unavailable(page)||!html(page)?'source_unavailable':!target?(req.check_external_links?'external_target_not_fetched':'external_check_disabled'):(target.p.status===null||target.p.error!==null||target.p.blocked_by_robots)?'external_target_unavailable':null
     pop.push({page,i,discriminator:`edge:${j}`,context:`/pages/${i}/links/${j}`,target,reason,eligibility:reason?'unknown':'eligible',attempt:reason?'not_attempted':'completed',outcome:reason?'unknown':'observed'})
    }continue
   }
   if(category==='observation'&&(rule==='external_target'?inside:!inside||page.is_resource))continue
   const unknown=unavailable(page)||(category==='observation'&&['noindex','alternates_observed'].includes(rule)&&!html(page))
   const applicable=inside&&!page.is_resource&&(rule==='http_redirect'||html(page))&&(rule!=='noindex'||policy.require_indexable)&&(rule!=='http_redirect'||policy.forbid_redirects)&&(!['short_title','long_title'].includes(rule)||page.title!=='')&&(!['short_description','long_description'].includes(rule)||page.description!=='')
   let outcome,reason=null,eligibility,attempt
   if(unknown){outcome='unknown';reason='source_unavailable';eligibility='unknown';attempt='not_attempted'}
   else if(category==='observation'){outcome='observed';eligibility='eligible';attempt='completed'}
   else if(!applicable){outcome='not_applicable';reason='outside_applicability';eligibility='ineligible';attempt='not_attempted'}
   else {
    const hit={short_title:()=>[...page.title].length<policy.title_min,long_title:()=>[...page.title].length>policy.title_max,short_description:()=>[...page.description].length<policy.description_min,long_description:()=>[...page.description].length>policy.description_max,little_content:()=>page.words<policy.words_min,too_many_links:()=>page.links.length>policy.links_max,noindex:()=>noindex(page),http_redirect:()=>page.status>=300&&page.status<400}[rule]()
    outcome=category==='advisory'?(hit?'advisory_triggered':'advisory_not_triggered'):(hit?'violation':'no_violation');eligibility='eligible';attempt='completed'
   }
   pop.push({page,i,discriminator:'self',reason,eligibility,attempt,outcome})
  }
  const expected=key?'/policy/'+key:null
  manifest.push({category,rule_id:rule,rule_version:'s14-1',expected_pointer:expected,candidates:pop.map(x=>entity(x.page)+(rule==='external_link'?'|'+x.discriminator:''))})
  const cv={category,rule_id:rule,candidates:pop.length,emitted:0,omitted:0,omission_reason:null,complete:false,eligibility_counts:{},attempt_counts:{},outcomes:{},unknown_reasons:{}}
  for(const x of pop){
   count(cv.eligibility_counts,x.eligibility);count(cv.attempt_counts,x.attempt);count(cv.outcomes,x.outcome);if(x.outcome==='unknown')count(cv.unknown_reasons,x.reason)
   if(records.length>=512||(category==='observation'&&observations>=128)){cv.omitted++;cv.omission_reason=records.length>=512?'record_limit':'observation_limit';continue}
   const completed=x.attempt==='completed', id=entity(x.page)
   const rec={record_id:hash(`seosmith-record-v1\n${category}\n${rule}\ns14-1\n${id}\n${x.discriminator}`),category,rule_id:rule,rule_version:'s14-1',entity_id:id,discriminator:x.discriminator,eligibility:x.eligibility,attempt:x.attempt,outcome:x.outcome,actual:completed?'source':'unavailable',source_locator:completed?(x.context??`/pages/${x.i}/${field}`):null,expected:completed?expected:null,confidence:completed?'high':'unknown',interval_ref:'candidate.observed_at',policy_ref:c.policy_digest,reason:x.reason}
   if(x.context)rec.context_locator=x.context
   if(completed&&category==='observation'){
    rec.observed_fact=({noindex:()=>noindex(x.page),http_redirect:()=>x.page.status>=300&&x.page.status<400,alternates_observed:()=>({count:x.page.alternates.length,x_default_present:x.page.alternates.some(a=>a.language.toLowerCase()==='x-default')}),external_target:()=>x.page.status,external_link:()=>x.target.p.status})[rule]()
    if(rule==='external_link')rec.target_locator=`/pages/${x.target.i}/status`
   }
   records.push(rec);cv.emitted++;if(category==='observation')observations++
  }
  cv.complete=r.coverage_complete&&cv.omitted===0&&!cv.outcomes.unknown&&(rule!=='external_target'||req.check_external_links)
  if(rule==='external_link')cv.complete&&=req.check_external_links&&r.pages.filter(p=>!p.is_resource&&scoped(p.url)).every(p=>!unavailable(p)&&html(p))
  coverage.push(cv)
 }
 eq(g.manifest,manifest,'independent full manifest/population');eq(c.records,records,'independent full records/states/facts');eq(c.coverage,coverage,'independent full coverage/omitted states')
 const rows=[...manifest].sort((a,b)=>Buffer.compare(Buffer.from([a.category,a.rule_id,a.rule_version].join('\0')),Buffer.from([b.category,b.rule_id,b.rule_version].join('\0'))))
 const digest=hash(`seosmith-manifest-v1\nrows=${rows.length}\n`+rows.map(x=>tagged([['category',x.category],['rule_id',x.rule_id],['rule_version',x.rule_version],['expected_type',x.expected_pointer===null?'null':'pointer'],['expected',x.expected_pointer??'']])).join('')+'end\n')
 eq(c.manifest_digest,digest,'manifest digest')
 need(bytes(encode(g))<=1048576&&bytes(encode(manifest))<=262144&&bytes(encode(coverage))<=262144,'extension bounds')
 // Compatibility findings are checked independently of emitted-record truncation.
 const projected=[]
 for(const page of r.pages){if(!scoped(page.url)||page.is_resource)continue
  const add=(rule,evidence,classification='advisory')=>projected.push({key:hash(`seosmith-s14-finding-v1\n${rule}\n${page.url}`).slice(7),rule,url:page.url,severity:'warning',evidence,evidence_items:[evidence],details:{classification}})
  if(!unavailable(page)&&html(page)){
   for(const [field,lo,hi,short,long] of [['title','title_min','title_max','short_title','long_title'],['description','description_min','description_max','short_description','long_description']]){const n=[...page[field]].length;if(n>0&&n<policy[lo])add(short,`${n} characters`);else if(n>policy[hi])add(long,`${n} characters`)}
   if(page.words<policy.words_min)add('little_content',`${page.words} words`)
   if(page.links.length>policy.links_max)add('too_many_links',String(page.links.length))
   if(policy.require_indexable&&noindex(page))add('noindex',page.robots,'policy_violation')
  }
  if(!unavailable(page)&&policy.forbid_redirects&&page.status>=300&&page.status<400)add('http_redirect',String(page.status),'policy_violation')
 }
 const affected=new Set(defs.filter(d=>d[0]!=='observation').map(d=>d[1]))
 const actual=r.findings.filter(f=>affected.has(f.rule));const order=(a,b)=>Buffer.compare(Buffer.from(a.url+'\n'+a.rule),Buffer.from(b.url+'\n'+b.rule))
 eq(actual.map(f=>({...f,details:{classification:f.details?.classification}})).sort(order),projected.sort(order),'compatibility projection')
 const counts={};for(const rec of records)count(counts,rec.outcome)
 return {report:r,summary:{summary_version:5,schema_version:4,prototype_only:true,policy_wire_contract:'s14-wire-1',record_counts:counts,omitted_records:coverage.reduce((n,x)=>n+x.omitted,0)}}
}
