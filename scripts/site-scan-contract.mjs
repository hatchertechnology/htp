// Offline semantic validator for additive site scan profile 1.5.0.
// No network, credentials, shell or scanner; executes no backend or host.
import assert from 'node:assert/strict';
import { readJson } from './plugin-contract.mjs';

export const siteScanProfile = readJson(new URL('../docs/plugin-contract/v1.5/site-scans.json', import.meta.url));
export const siteScanFixtures = readJson(new URL('../docs/plugin-contract/v1.5/conformance.json', import.meta.url));

const fields = (v, names, message = 'field inventory') => {
  assert.ok(v && typeof v === 'object' && !Array.isArray(v), 'object required');
  assert.deepEqual(Object.keys(v).sort(), [...names].sort(), message);
};
const uuid = v => assert.match(v, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'UUID');
const instant = v => assert.ok(typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v)), 'RFC3339 instant');
const optionalInstant = v => { if (v !== null) instant(v); };
const oneOf = (v, list, message) => assert.ok(list.includes(v), message + ': ' + v);
const contextFields = ['authorized', 'owner', 'capability', 'anonymous', 'upstream'];

export function siteScanOperation(scenario) {
  const operation = siteScanProfile.operations.find(o => o.id === scenario.operation);
  assert.ok(operation, 'unknown site scan operation: ' + scenario.operation);
  return operation;
}

// Required rejection derived independently of the golden expected result.
export function requiredSiteScanRejection(scenario) {
  const c = scenario.context;
  fields(c, contextFields, 'scenario context');
  for (const key of contextFields) assert.equal(typeof c[key], 'boolean', 'context ' + key);
  if (!c.capability) return 'unsupported';
  if (!c.authorized || c.anonymous) return 'auth_required';
  if (!c.owner) return 'not_found';
  if (!c.upstream) return 'unavailable';
  return null;
}

function validateStatus(status) {
  fields(status, siteScanProfile.operations.find(o => o.binding === 'get_website_scan').resultFields, 'status shape');
  const { active, last } = status;
  if (active !== null) {
    fields(active, siteScanProfile.statusFields.active, 'active scan shape');
    uuid(active.id);
    oneOf(active.state, siteScanProfile.activeStates, 'active state');
    oneOf(active.reason, siteScanProfile.reasons, 'reason');
    instant(active.requested_at);
    optionalInstant(active.started_at);
    assert.ok(Number.isInteger(active.ahead) && active.ahead >= 0, 'ahead');
    if (active.state !== 'waiting') assert.equal(active.ahead, 0, 'nothing is ahead of the running scan');
    assert.equal(status.next_automatic_at, null, 'no automatic time while a scan is active');
  }
  if (last !== null) {
    fields(last, siteScanProfile.statusFields.last, 'last scan shape');
    uuid(last.id);
    oneOf(last.state, siteScanProfile.lastStates, 'last state');
    instant(last.finished_at);
    if (last.state === 'done') assert.equal(last.error, null, 'a done scan has no error');
    else oneOf(last.error, siteScanProfile.failureCodes, 'fixed failure code');
    assert.equal(typeof last.report_saved, 'boolean', 'report_saved');
  }
  optionalInstant(status.next_automatic_at);
  optionalInstant(status.can_request_at);
  assert.equal(typeof status.scanner_offline, 'boolean', 'scanner_offline');
}

export function validateSiteScanObservation(scenario, observation) {
  const operation = siteScanOperation(scenario);
  fields(observation, ['id', 'result', 'effects'], 'trace envelope');
  assert.equal(observation.id, scenario.id, 'scenario order');
  const { result, effects } = observation;
  fields(effects, ['scansCreated', 'crawlRunsCreated', 'collectionRegistered'], 'effects shape');
  assert.equal(effects.crawlRunsCreated, 0, 'only the scanner starts a crawl');
  assert.equal(effects.collectionRegistered, false, 'scan tools register no provider collection');
  const created = operation.effect === 'write' && result.outcome === 'created' ? 1 : 0;
  assert.equal(effects.scansCreated, created, 'only a created outcome adds a scan');

  const rejection = requiredSiteScanRejection(scenario);
  if (rejection === 'unsupported') {
    assert.deepEqual(result, { code: 'unsupported' }, 'required rejection: ' + scenario.id);
    return;
  }
  if (rejection) {
    // The server answers the REST status; a 401 is refused before any tool runs.
    fields(result, rejection === 'auth_required' ? ['status'] : ['status', 'error'], 'rejection shape');
    assert.equal(result.status, siteScanProfile.failures[rejection], 'required rejection: ' + scenario.id);
    return;
  }
  if (operation.effect === 'read') {
    validateStatus(result);
    return;
  }
  const refused = result.outcome === 'too_soon';
  fields(result, refused ? operation.refusalFields : operation.resultFields, 'request shape');
  oneOf(result.outcome, siteScanProfile.outcomes, 'outcome');
  validateStatus(result.scan);
  if (refused) {
    instant(result.available_at);
    assert.equal(result.available_at, result.scan.can_request_at, 'available_at is the status time');
    assert.equal(result.scan.active, null, 'an active scan is returned, not refused');
    assert.equal(result.status, siteScanProfile.failures.too_soon, 'refusal status');
    assert.ok(typeof result.error === 'string' && result.error, 'refusal message');
  } else {
    assert.equal(result.available_at, null, 'no refusal time');
    assert.ok(result.scan.active, 'the scan is active');
  }
}

export function validateSiteScanResults(fixtures, results) {
  assert.equal(fixtures.contractVersion, siteScanProfile.contractVersion);
  assert.equal(fixtures.evidenceKind, 'synthetic');
  assert.ok(Array.isArray(fixtures.scenarios) && fixtures.scenarios.length > 0 && fixtures.scenarios.length <= 128, 'bounded scenarios');
  assert.equal(new Set(fixtures.scenarios.map(s => s.id)).size, fixtures.scenarios.length, 'duplicate scenario');
  fields(results, ['contractVersion', 'host', 'observations'], 'results envelope');
  assert.equal(results.contractVersion, fixtures.contractVersion);
  oneOf(results.host, ['backend', 'claude', 'codex', 'pi'], 'unknown host');
  assert.ok(Array.isArray(results.observations), 'observations array required');
  assert.equal(results.observations.length, fixtures.scenarios.length, 'missing or extra scenario');
  const seen = new Set();
  for (const observation of results.observations) {
    assert.ok(!seen.has(observation.id), 'duplicate observation');
    seen.add(observation.id);
    const scenario = fixtures.scenarios.find(s => s.id === observation.id);
    assert.ok(scenario, 'unknown scenario');
    validateSiteScanObservation(scenario, observation);
    assert.deepEqual(observation, { id: scenario.id, ...structuredClone(scenario.expected) }, 'observation differs from synthetic contract');
  }
}

export function syntheticSiteScanResults(host = 'backend') {
  return {
    contractVersion: siteScanProfile.contractVersion,
    host,
    observations: siteScanFixtures.scenarios.map(s => ({ id: s.id, ...structuredClone(s.expected) })),
  };
}
