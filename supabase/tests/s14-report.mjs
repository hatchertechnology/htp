// Builds a SQL-valid schema-4 report (the database binds bytes and checks S01, not
// admission) for the tests that save one. Not a test file.
import { readFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { buildSummary } from '../../scripts/s14-schema4-native/gen.mjs'

export const V1 = 's14-wire-1/full-population-1/evidence-v1'
export const V2 = 's14-wire-2/full-population-1/evidence-v1/families-v1'
export const hash = v => createHash('sha256').update(v).digest('hex')
const contracts = JSON.parse(await readFile(new URL('./fixtures/contracts/v2-complete.json', import.meta.url), 'utf8'))
const RULES = contracts.evidence_contract.coverage.map(c => c.rule)
export const FOUR = ['deadend', 'little_content', 'missing_language', 'missing_description']
export const FAMILIES = { version: 1, semantics: 's14-families-1', max_bytes: 786432, budget_state: 'within_budget', families: {} }

// The evidence policy states the request it was crawled under.
function policyFor(request) {
  const { canonical_json } = contracts.evidence_contract.policy
  const policy = JSON.parse(canonical_json)
  for (const key of ['max_pages', 'max_resources', 'max_duration_seconds', 'delay_ms', 'check_external_links']) policy[key] = request[key]
  policy.seed_url = request.url
  const json = JSON.stringify(policy) // the fixture's keys are already in canonical order
  return { canonical_json: json, signature: 'sha256:' + hash(json) }
}

// `obs` pages carry an observation; `fails` is a list of [rule, pageIndex] failing
// evaluations; `page` changes each page; `request` overrides request fields.
export function build({ id = randomUUID(), websiteId = '00000000-0000-0000-0000-000000000003', pages = 3, obs = pages, fails = null,
  wire = 1, families, request: requested = {}, outcome = 'completed', page = p => p } = {}) {
  fails ??= FOUR.flatMap(rule => Array.from({ length: obs }, (_, i) => [rule, i]))
  const request = { ...contracts.request, request_id: id, website_id: websiteId, binding_generation: 1, ...requested }
  const url = i => new URL(`/p/${i}`, request.url).href
  const ps = Array.from({ length: pages }, (_, i) => page({ ...structuredClone(contracts.pages[0]), url: url(i), title: `Page ${i}`, links: [] }, i))
  const entity = i => 'sha256:' + hash(`seosmith-entity-v1\n${ps[i].is_resource ? 'resource' : 'page'}\n${url(i)}`)
  const findings = [], evaluations = []
  const observations = Array.from({ length: obs }, (_, i) => ({ entity_id: entity(i), source_locator: `/pages/${i}`,
    ...(ps[i].status === null ? { state: 'unavailable', unknown_reason: 'not_fetched' } : { state: 'available', unknown_reason: null }) }))
  for (const [rule, i] of fails) {
    const n = findings.length, key = hash(`${rule}\n${url(i)}`)
    findings.push({ key, rule, severity: 'warning', url: url(i), evidence: 'synthetic', evidence_items: ['synthetic'], details: {} })
    evaluations.push({ entity_id: entity(i), rule, rule_version: contracts.ruleset_version, validator_version: 's01-1',
      eligibility: 'eligible', attempt: 'completed', outcome: 'fail', unknown_reason: null, source_locator: `/findings/${n}`,
      actual: { state: 'source', source_locator: `/findings/${n}/evidence_items` },
      expected: { state: 'unavailable', reason: 'legacy_expectation_not_recorded' }, confidence: 'high', finding_key: key })
  }
  const coverage = RULES.map(rule => {
    const k = fails.filter(([r]) => r === rule).length, unknown_reasons = {}
    if (obs - k > 0) unknown_reasons.legacy_not_instrumented = obs - k
    if (pages - obs > 0) unknown_reasons.contract_limit = pages - obs
    return { rule, entities: pages, eligible: k, ineligible: 0, eligibility_unknown: pages - k, attempted: k, not_attempted: 0,
      attempt_unknown: pages - k, passed: 0, failed: k, not_applicable: 0, unknown: pages - k, unknown_reasons }
  })
  const policy = policyFor(request)
  const report = {
    schema_version: 4, engine_version: contracts.engine_version, ruleset_version: contracts.ruleset_version, request,
    started_at: contracts.started_at, finished_at: contracts.finished_at, outcome, stop_reason: contracts.stop_reason,
    coverage_complete: true, pages: ps, findings,
    policy_guidance: { synthetic: true, version: wire === 2 ? 's14-wire-2' : 's14-wire-1' },
    evidence_contract: { version: 1, policy, comparison_key: policy.signature,
      observed_at: { started_at: contracts.started_at, finished_at: contracts.finished_at }, observations, evaluations, coverage,
      truncated: pages > obs, omitted_observations: pages - obs, evaluation_coverage_complete: pages === 0 },
  }
  if (families !== undefined) report.evidence_families = families
  const raw = JSON.stringify(report)
  const summary = JSON.stringify({ ...JSON.parse(buildSummary(report)), wire_contract_version: wire === 2 ? 's14-wire-2' : 's14-wire-1' })
  return { id, report, raw, sha: hash(raw), summary, rev: wire === 2 ? V2 : V1 }
}
export const v2 = (opts = {}) => build({ wire: 2, families: FAMILIES, ...opts })
