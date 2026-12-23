import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import {
  siteScanFixtures,
  siteScanProfile,
  syntheticSiteScanResults,
  validateSiteScanObservation,
  validateSiteScanResults,
} from './site-scan-contract.mjs';
import { readJson } from './plugin-contract.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const contracts = join(root, 'docs/plugin-contract');
const scenarioById = id => siteScanFixtures.scenarios.find(s => s.id === id);
const expected = scenario => ({ id: scenario.id, ...structuredClone(scenario.expected) });
const source = readFileSync(join(root, 'apps/api/src/mcp.rs'), 'utf8');
const STATUS = { active: null, last: null, next_automatic_at: null, can_request_at: null, scanner_offline: false };

test('all hosts validate the synthetic owner and denial transcripts', () => {
  for (const host of ['backend', 'claude', 'codex', 'pi']) {
    assert.equal(validateSiteScanResults(siteScanFixtures, syntheticSiteScanResults(host)), undefined);
  }
});

// The semantic rules on their own, without the golden comparison.
test('every synthetic expectation satisfies the semantic rules', () => {
  for (const scenario of siteScanFixtures.scenarios) {
    assert.equal(validateSiteScanObservation(scenario, expected(scenario)), undefined);
  }
});

test('1.5.0 is the additive minor profile naming the two scan tools, none in earlier inventories', () => {
  assert.equal(siteScanProfile.contractVersion, '1.5.0');
  assert.deepEqual(siteScanProfile.extends, ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']);
  const bindings = siteScanProfile.operations.map(o => o.binding).sort();
  assert.deepEqual(bindings, ['get_website_scan', 'request_website_scan']);
  const earlier = [
    readJson(join(contracts, 'v1/capabilities.json')),
    ...['v1.1/provider-requests', 'v1.2/audit-exports', 'v1.3/audit-reads', 'v1.4/parity-reads']
      .map(f => readJson(join(contracts, f + '.json'))),
  ].flatMap(p => p.operations.map(o => o.binding));
  for (const binding of bindings) assert.ok(!earlier.includes(binding), binding + ' belongs only to 1.5.0');
});

test('the MCP source declares the profile tool names, inputs and annotations, with no rollout flag', () => {
  for (const op of siteScanProfile.operations) {
    assert.ok(!('rolloutFlag' in op), 'not behind a rollout flag');
    assert.deepEqual(Object.keys(op.inputs), ['website_id']);
    const tool = source.match(new RegExp(`#\\[tool\\(((?:(?!#\\[tool\\()[\\s\\S])*?)\\)\\]\\s*async fn ${op.binding}\\(([\\s\\S]*?)\\) -> CallToolResult`));
    assert.ok(tool, op.binding + ' is a tool');
    assert.match(tool[2], /Parameters<WebsiteIdInput>/, op.binding + ' input');
    for (const [hint, value] of [['read_only_hint', op.effect === 'read'], ['idempotent_hint', op.idempotency], ['destructive_hint', op.destructive]]) {
      assert.equal(tool[1].match(new RegExp(hint + '\\s*=\\s*(true|false)'))?.[1], String(value), op.binding + ':' + hint);
    }
  }
  const input = source.match(/#\[serde\(deny_unknown_fields\)\]\s*struct WebsiteIdInput \{([\s\S]*?)\n\}/);
  assert.deepEqual([...input[1].matchAll(/^ {4}(\w+):/gm)].map(m => m[1]), ['website_id']);
});

test('every operation covers success, denials and a missing capability', () => {
  const ids = siteScanFixtures.scenarios.map(s => s.id);
  for (const op of siteScanProfile.operations) {
    for (const suffix of ['.anonymous', '.non_owner', '.missing_capability']) assert.ok(ids.includes(op.id + suffix), op.id + suffix);
  }
  for (const suffix of ['.created', '.active', '.too_soon']) assert.ok(ids.includes('htp.request_website_scan' + suffix), suffix);
  for (const suffix of ['.waiting', '.paused', '.failed']) assert.ok(ids.includes('htp.get_website_scan' + suffix), suffix);
});

// Profiles 1.0.0 to 1.4.0 are frozen: the digest covers each file's path and bytes.
test('no file under v1 to v1.4 changed, was added or was removed', () => {
  const files = ['v1', 'v1.1', 'v1.2', 'v1.3', 'v1.4']
    .flatMap(dir => readdirSync(join(contracts, dir), { recursive: true, withFileTypes: true }))
    .filter(f => f.isFile())
    .map(f => relative(contracts, join(f.parentPath, f.name)))
    .sort();
  const digest = createHash('sha256');
  for (const file of files) digest.update(file + '\0' + createHash('sha256').update(readFileSync(join(contracts, file))).digest('hex') + '\n');
  assert.equal(digest.digest('hex'), '1ba5a7c0cba6080e1cd6907671c5e32f8c469dec94493088bc0ae2b65c059999');
});

for (const [name, id, mutate] of [
  ['too soon without a time', 'htp.request_website_scan.too_soon', o => { o.result.available_at = null; }],
  ['too soon reported as success', 'htp.request_website_scan.too_soon', o => { delete o.result.status; delete o.result.error; }],
  ['a refused request creates a scan', 'htp.request_website_scan.too_soon', o => { o.effects.scansCreated = 1; }],
  ['a repeat request creates another scan', 'htp.request_website_scan.active', o => { o.effects.scansCreated = 1; }],
  ['active without an active scan', 'htp.request_website_scan.active', o => { o.result.scan.active = null; }],
  ['unknown outcome', 'htp.request_website_scan.active', o => { o.result.outcome = 'queued'; }],
  ['unknown scan state', 'htp.get_website_scan.paused', o => { o.result.active.state = 'stalled'; }],
  ['free text as a failure code', 'htp.get_website_scan.failed', o => { o.result.last.error = 'Connection to the site timed out'; }],
  ['unexpected status field', 'htp.get_website_scan.waiting', o => { o.result.worker = 'fixture-only'; }],
  ['a read creates a scan', 'htp.get_website_scan.waiting', o => { o.effects.scansCreated = 1; }],
  ['owner denial erased', 'htp.get_website_scan.non_owner', o => { o.result = structuredClone(STATUS); }],
  ['anonymous denial erased', 'htp.get_website_scan.anonymous', o => { o.result = structuredClone(STATUS); }],
  ['missing capability succeeds', 'htp.get_website_scan.missing_capability', o => { o.result = structuredClone(STATUS); }],
  ['non-owner told the site exists', 'htp.request_website_scan.non_owner', o => { o.result.status = 403; }],
]) {
  test('reject ' + name, () => {
    const scenario = scenarioById(id);
    const observation = expected(scenario);
    mutate(observation);
    assert.throws(() => validateSiteScanObservation(scenario, observation), assert.AssertionError);
  });
}

test('reject missing, extra, duplicate and unknown scenarios', () => {
  for (const mutate of [
    r => r.observations.pop(),
    r => r.observations.push(r.observations[0]),
    r => { r.observations[1] = r.observations[0]; },
    r => { r.observations[0].id = 'unknown'; },
    r => { r.contractVersion = '1.4.0'; },
    r => { r.host = 'unknown'; },
    r => { r.credentials = 'fixture-only'; },
  ]) {
    const results = syntheticSiteScanResults();
    mutate(results);
    assert.throws(() => validateSiteScanResults(siteScanFixtures, results));
  }
});
