import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const REPO_ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const VERIFY_SCRIPT = path.join(REPO_ROOT, 'scripts/verify.mjs');

test('verify harness CLI supports --help, --dry-run, static --json, and self-correcting error envelopes', async () => {
  const help = spawnSync(process.execPath, [VERIFY_SCRIPT, '--help'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Codeck Verification Harness/);
  assert.match(help.stdout, /browser/);
  assert.match(help.stdout, /--json/);

  const dry = spawnSync(process.execPath, [VERIFY_SCRIPT, 'browser', '--dry-run', '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const dryData = JSON.parse(dry.stdout);
  assert.equal(dryData.ok, true);
  assert.equal(dryData.dry_run, true);
  assert.ok(Array.isArray(dryData.data.flows) && dryData.data.flows.length >= 5);

  // Intentional failure path must emit machine-readable next_action recovery guidance
  const bad = spawnSync(process.execPath, [VERIFY_SCRIPT, 'nonexistent', '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  const badData = JSON.parse(bad.stdout);
  assert.equal(badData.ok, false);
  assert.equal(badData.error, 'UNKNOWN_COMMAND');
  assert.match(badData.next_action, /scripts\/verify\.mjs --help/);

  // Feature map exists and documents every verify entry command
  const featureMap = await fs.readFile(path.join(REPO_ROOT, 'docs/feature-map.md'), 'utf8');
  assert.match(featureMap, /npm run verify/);
  assert.match(featureMap, /npm run verify:browser/);
  assert.match(featureMap, /npm run verify:live/);
  assert.match(featureMap, /已知盲区/);
});
