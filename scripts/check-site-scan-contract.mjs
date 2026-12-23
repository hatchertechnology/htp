#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { siteScanFixtures, syntheticSiteScanResults, validateSiteScanResults } from './site-scan-contract.mjs';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--site-scan-results'), 'usage: node scripts/check-site-scan-contract.mjs [--site-scan-results results.json]');
let results = syntheticSiteScanResults();
if (args.length) {
  assert.ok(statSync(args[1]).size <= 1024 * 1024, 'offline evidence file bound');
  results = JSON.parse(readFileSync(args[1], 'utf8'));
}
validateSiteScanResults(siteScanFixtures, results);
console.log('Synthetic offline site scan semantics passed; no backend or host executed. This is fixture consistency, not deployment or live support evidence.');
