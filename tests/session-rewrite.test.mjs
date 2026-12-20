import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkSessionRewrite } from '../src/session-rewrite-check.mjs';

const fixture = new URL('../examples/sessions/governed-counter.rcl', import.meta.url);
const source = fs.readFileSync(fixture, 'utf8');
const plan = JSON.parse(fs.readFileSync(new URL('../examples/sessions/counter-rewrite.json', import.meta.url)));
const inc = (delta, mode = 'realize') => ({
  rule: 'increment', mode, inputs: { 'event.delta': delta, 'event.label': '计数 🌱' },
});
const revoke = { rule: 'revoke' }, grant = { rule: 'grant' };
const trace = [inc(5), inc(4, 'foresee'), inc(-6), inc(0), inc(96), inc(95), inc(1), inc(-100),
  revoke, inc(1), inc(1, 'foresee'), grant, inc(1)];
for (let i = 1; i <= 6; i++) trace.push(inc(i, 'foresee'), inc(i), revoke, inc(i + 1), grant, inc(-i));

test('a source rewrite may change program identity while preserving all observed transitions', async () => {
  const other = source.replace('counter.value + event.delta', 'event.delta + counter.value');
  const result = await checkSessionRewrite(source, other, trace);
  assert.notEqual(result.originalSha256, result.candidateSha256);
  assert.equal(result.matched, true);
  assert.equal(result.checkedSteps, 49);
  assert.deepEqual(result.statuses, {
    realized: 30, projected: 7, 'not-triggered': 1,
    RCL_REALITY_BOUND_BROKEN: 3, RCL_AUTHORITY_DENIED: 8,
  });
});

test('a witness-only mutation fails even if both states, status and counter values agree', async () => {
  const other = source.replace('counter:governed-increment', 'counter:other');
  const result = await checkSessionRewrite(source, other, trace);
  assert.deepEqual(result.firstDifference, {
    scenario: 1, step: 1, fields: ['transition.witnesses'],
    originalStatus: 'realized', candidateStatus: 'realized',
  });
  assert.equal(result.matched, false);
  assert.ok(!JSON.stringify(result).includes('计数'));
});

test('conditional authority and bound changes produce different first counterexamples', async () => {
  const permission = await checkSessionRewrite(source, source.replace(' while access.enabled', ''), trace);
  assert.equal(permission.firstDifference.step, 10);
  assert.equal(permission.firstDifference.originalStatus, 'RCL_AUTHORITY_DENIED');
  const boundary = await checkSessionRewrite(source, source.replace('<= 100', '<= 101'), trace);
  assert.equal(boundary.firstDifference.step, 5);
  assert.equal(boundary.firstDifference.originalStatus, 'RCL_REALITY_BOUND_BROKEN');
});

test('a projection is checked even when its resulting state is never committed', async () => {
  const other = source.replace('counter.value + event.delta', 'counter.value + event.delta + 1');
  const result = await checkSessionRewrite(source, other, [inc(2, 'foresee')]);
  assert.ok(result.firstDifference.fields.includes('transition.changes'));
  assert.ok(!result.firstDifference.fields.includes('state'));
});

test('a later overwrite cannot erase a difference in initial state', async () => {
  const other = source.replace('counter.lastLabel : Text = ""', 'counter.lastLabel : Text = "other"');
  const result = await checkSessionRewrite(source, other, [inc(1)]);
  assert.equal(result.firstDifference.step, 0);
  assert.equal(result.checkedSteps, 0);
});

test('bounded enumeration starts every word in fresh sessions and locates revoke followed by increment', async () => {
  const ok = await checkSessionRewrite(source, source, plan);
  assert.equal(ok.matched, true);
  assert.equal(ok.scenarios, 16);
  assert.equal(ok.checkedSteps, 32);
  const other = source.replace(' while access.enabled', '');
  const bad = await checkSessionRewrite(source, other, plan);
  assert.equal(bad.firstDifference.scenario, 9);
  assert.equal(bad.firstDifference.step, 2);
});

test('invalid and excessive requests cannot yield a vacuous success', async () => {
  for (const invalid of [[], {}, [{ rule: 'increment', input: {} }], { ...plan, reset: false }, { alphabet: [], depth: 2 }, { ...plan, depth: 4 }, Array(1001).fill(grant)]) {
    await assert.rejects(checkSessionRewrite(source, source, invalid), { code: 'RCL_REWRITE_PLAN_INVALID' });
  }
  await assert.rejects(checkSessionRewrite(source, source, [{ rule: 'missing' }]), { code: 'RCL_RULE_UNKNOWN' });
  await assert.rejects(checkSessionRewrite(source, source, [inc('1')]), { code: 'RCL_SESSION_INPUT_TYPE_MISMATCH' });
});

test('observer failure aborts verification and releases both sessions', async () => {
  await assert.rejects(checkSessionRewrite(source, source, [inc(1)], {
    observe() { throw Error('judge unavailable'); },
  }), /judge unavailable/);
});

test('CLI distinguishes matches, differences and invalid invocations', t => {
  const script = fileURLToPath(new URL('../scripts/check-session-rewrite.mjs', import.meta.url));
  const original = fileURLToPath(fixture);
  const planPath = fileURLToPath(new URL('../examples/sessions/counter-rewrite.json', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 60000 });
  const result = run(original, original, planPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).matched, true);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-rewrite-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const other = path.join(directory, 'candidate.rcl');
  fs.writeFileSync(other, source.replace('counter:governed-increment', 'counter:other'));
  const mismatch = run(original, other, planPath);
  assert.equal(mismatch.status, 2, mismatch.stderr);
  assert.deepEqual(JSON.parse(mismatch.stdout).firstDifference.fields, ['transition.witnesses']);
  assert.equal(run(original, original).status, 1);
});
