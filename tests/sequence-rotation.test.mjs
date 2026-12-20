import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { optimizeSequence, verifySequenceOptimization, planSequenceRun } from '../src/sequence-optimizer.mjs';
import { checkDelayedFold } from '../src/sequence-rewrite.mjs';
import { runRealityNative } from '../src/native-vm.mjs';
import { runReality } from '../src/runtime.mjs';

const src = `reality Rotation {
  reckon fold_pending(x : Number) -> Number = x
  reckon walk(xs : Sequence, i : Number, u : Number, ys : Sequence) -> Sequence =
    choose(i >= length(xs), ys, walk(xs, i + 1, u + sequence_get(xs, i),
      sequence_append(sequence_append(ys, u + sequence_get(xs, i)), (u + sequence_get(xs, i)) * 2)))
  facet out.a : Sequence = walk(empty_sequence(), 0, 9, sequence_append(empty_sequence(), 71))
  facet out.b : Sequence = walk(sequence_append(empty_sequence(), -3), 0, 5, empty_sequence())
  facet out.c : Sequence = walk(sequence_append(sequence_append(sequence_append(empty_sequence(), 1), 2), -4), 1, 3, empty_sequence())
}`;
const rotate = s => optimizeSequence(s, 'walk', { rotate: 'first' });
const sha = b => createHash('sha256').update(b).digest('hex');

test('infer an output from next slots and constants, preserving empty, singleton and partial inputs', async () => {
  const plan = await rotate(src);
  assert.equal(plan.certificate?.mode, 'rotate', JSON.stringify(plan.trials));
  assert.equal(plan.trials.length, 1);
  assert.equal(plan.certificate.rotation.name, 'fold_pending_');
  assert.equal(plan.certificate.claims.length, 10);
  assert.equal(await verifySequenceOptimization(src, JSON.parse(JSON.stringify(plan))), true);
  for (const vm of [runReality, runRealityNative]) {
    const { state } = await vm(plan.source);
    assert.deepEqual(state['out.a'], [71]);
    assert.deepEqual(state['out.b'], [2, 4]);
    assert.deepEqual(state['out.c'], [5, 10, 1, 2]);
  }
  const tampered = structuredClone(plan);
  tampered.certificate.claims.pop();
  assert.equal(await verifySequenceOptimization(src, tampered), false);
  const pending = plan.certificate.rotation.pending;
  const compare = candidate => checkDelayedFold(src, candidate, 'walk', plan.certificate.rotation.name);
  assert.throws(() => compare(plan.source.replace(pending, 'ys')), /prime next/);
  assert.throws(() => compare(plan.source.replaceAll(pending, 'ys')), /prime next/);
  const i = plan.source.lastIndexOf(pending);
  assert.throws(() => compare(plan.source.slice(0, i) + 'ys' + plan.source.slice(i + pending.length)), /resume next/);
});

test('a previous input unavailable in next state does not get silently substituted', async () => {
  const input = src.replace('(u + sequence_get(xs, i)) * 2', 'sequence_get(xs, i)');
  const report = await rotate(input);
  assert.equal(report.trials[0].reason, 'uncovered output');
  assert.notEqual(report.certificate?.mode, 'rotate');
  assert.deepEqual((await runRealityNative(report.source)).state['out.c'], [5, 2, 1, -4]);
});

test('cost gate accounts for search vs replay and rejects stale or tampered plans', {
  skip: process.platform !== 'win32',
}, async t => {
  const profiles = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-rotation-'));
  t.after(() => fs.rmSync(profiles, { recursive: true, force: true }));
  const file = path.join(profiles, sha(src) + '.json');
  const data = {
    format: 'rcl.sequence-profile.v1', original: sha(src),
    vm: sha(fs.readFileSync(new URL('../native/rclvm.dll', import.meta.url))),
    searchNs: 900, verifyNs: 100, baselineNs: 100, selectedNs: 90,
    wins: 6, rounds: 6, artifact: await rotate(src),
  };
  const decide = (runs, fresh = false) => planSequenceRun(src, { profiles, runs, fresh });
  const save = patch => fs.writeFileSync(file, JSON.stringify({ ...data, ...patch }));
  assert.equal((await decide(1000)).status, 'unchanged');
  save({});
  assert.equal((await decide(10)).reason, 'insufficient reuse');
  assert.equal((await decide(11)).status, 'proposed');
  assert.equal((await decide(100, true)).reason, 'insufficient reuse');
  assert.equal((await decide(101, true)).status, 'proposed');
  for (const patch of [{ wins: 2 }, { vm: 'stale' }, { selectedNs: 101 }, { baselineNs: -1 },
    { original: 'wrong' }, { artifact: { ...data.artifact, source: 'wrong' } }]) {
    save(patch);
    assert.equal((await decide(10000)).status, 'unchanged');
  }
  await assert.rejects(decide(-1), TypeError);
});
