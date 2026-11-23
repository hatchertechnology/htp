import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { validate,admit } from './validate.mjs'
const dir=process.argv[2],manifest=readFileSync(join(dir,'manifest.json')),m=JSON.parse(manifest)
const sha=x=>createHash('sha256').update(x).digest('hex')
assert.equal(sha(manifest),'2491686040291c370cae4c1aa19d536c22c3ce084b6257c1ce13eea0a33112ae')
for(const e of m.files){const b=readFileSync(join(dir,e.path));assert.equal(b.length,e.bytes);assert.equal(sha(b),e.sha256)}
let good=0,bad=0,mutations=0
for(const e of m.files.filter(e=>/^(v4-candidate-|invalid-)/.test(e.path))){
 const raw=readFileSync(join(dir,e.path),'utf8'),accept=e.expected_report_validation==='accept'&&e.path!=='v4-candidate-url-normalization.json'
 if(accept){validate(raw);good++}else{assert.throws(()=>validate(raw),e.path);bad++}
}
const base=JSON.parse(readFileSync(join(dir,'v4-candidate-complete.json'),'utf8'))
for(const mutate of [r=>r.pages[0].words=100000,r=>r.policy_guidance.candidate.records[0].actual='unavailable',r=>r.policy_guidance.candidate.records[0].forged=true,r=>r.policy_guidance.manifest[0].candidates.reverse(),r=>r.policy_guidance.candidate.coverage[0].complete=false,r=>r.findings[0].details.classification='defect',r=>r.request.delay_ms++,r=>r.policy_guidance.catalog[0].source='forged',r=>r.pages[0].links[0].url='https://xn--a.example/',r=>r.finished_at='2026-02-30T12:00:00Z',r=>{r.started_at='2026-11-16T12:00:00.0000002Z';r.finished_at='2026-11-16T12:00:00.0000001Z'},r=>r.pages[0].forged=true,r=>r.pages[0].title='\ud800']){
 const r=structuredClone(base);mutate(r);assert.throws(()=>validate(JSON.stringify(r)));mutations++
}
for(const raw of [JSON.stringify(base).replace('"schema_version":4','"schema_version":4.0'),JSON.stringify(base).replace('"schema_version":4','"schema_version":4e0'),JSON.stringify(base).replace('"schema_version":4','"schema_version":4,"schema_versio\\u006e":4'),JSON.stringify(base).replace('"title":','"title":"\\ud800","title":')]){assert.throws(()=>validate(raw));mutations++}
for(const field of ['constructor','__proto__','toString']){
 const r=structuredClone(base);Object.defineProperty(r.pages[0],field,{value:{forged:true},enumerable:true});assert.throws(()=>validate(JSON.stringify(r)));mutations++
 const link=structuredClone(base);Object.defineProperty(link.pages[0].links[0],field,{value:{forged:true},enumerable:true});assert.throws(()=>validate(JSON.stringify(link)));mutations++
}
for(const location of ['details','structured']){
 const r=structuredClone(base)
 if(location==='details')r.findings[0].details.policy_canonical_json='x'.repeat(16385)
 else r.pages[0].structured_data.push({format:'json_ld',data:{policy_canonical_json:'x'.repeat(16385)},error:null})
 assert.throws(()=>validate(JSON.stringify(r)));mutations++
}
const query=structuredClone(base);query.request.url+='?';let qp=JSON.parse(query.policy_guidance.candidate.policy_canonical_json);qp.collection.seed_url=query.request.url;query.policy_guidance.candidate.policy_canonical_json=JSON.stringify(qp);query.policy_guidance.candidate.policy_digest='sha256:'+sha(query.policy_guidance.candidate.policy_canonical_json);for(const rec of query.policy_guidance.candidate.records)rec.policy_ref=query.policy_guidance.candidate.policy_digest;assert.throws(()=>validate(JSON.stringify(query)));mutations++
const omitted=JSON.parse(readFileSync(join(dir,'v4-candidate-edge-omitted.json'),'utf8'))
const row=omitted.policy_guidance.candidate.coverage.find(c=>c.rule_id==='external_link');assert.ok(row.omitted>0);const old=Object.keys(row.outcomes).find(k=>k!=='observed');assert.ok(old);row.outcomes[old]--;row.outcomes.observed=(row.outcomes.observed??0)+1;if(row.outcomes[old]===0)delete row.outcomes[old];assert.throws(()=>validate(JSON.stringify(omitted)));mutations++
console.log(JSON.stringify({node:process.version,good,bad,mutations,manifest:sha(manifest)}))

const urls=JSON.parse(readFileSync(new URL('./url-cases.json',import.meta.url)))
assert.equal(sha(readFileSync(new URL('./url-cases.json',import.meta.url))),'65b7160adb3888ea4b8209354861ad281260f34d0186ecab2010abddad9ee975')
for(const c of urls.cases){if(c.expected.startsWith('reject'))assert.throws(()=>admit(c.stored));else{const u=admit(c.stored);assert.equal(u.hostname==='example.com'&&!u.port?'in_scope':'out_of_scope',c.expected)}}
console.log(`Receiver URL profile ${urls.cases.length} cases pass`)
