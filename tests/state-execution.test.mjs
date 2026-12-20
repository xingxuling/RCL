import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { planStateExecution } from '../src/state-execution.mjs';
import { runRealityNative } from '../src/native-vm.mjs';

const group = k => Array.from({ length: 6 }, (_, i) => [6 * k + i, k, Math.floor(i / 2), i % 2]);

test('emit paired checkpoint and carried lanes in semantic order', () => {
  const rows = [0, 1, 2, 3].flatMap(group).reverse();
  const plan = planStateExecution({ columns: 40, rows, independent: 5, available: 2 });
  assert.equal(plan.workers, 2);
  assert.equal(plan.indexed, true);
  assert.deepEqual(plan.batches, [3, 2, 1, 0].map(k => group(k).map(row => row[0])));
  const partial = group(0);
  partial[0][3] = 1;
  assert.deepEqual(planStateExecution({ columns: 6, rows: partial }).batches, []);
  assert.deepEqual(planStateExecution({ columns: 6, rows: group(0).slice(1) }).batches, []);
  assert.equal(planStateExecution({ columns: 1, rows: [], independent: 2, available: 5 }).workers, 2);
});

test('reject overlapping ordinals, invalid lane tags and worker limits', () => {
  for (const rows of [[[0, 0, 2, 0], [0, 0, 1, 1]], [[5, 1, 2, 1]], [[0, 2, 2, 3]], [[0, 0, 3, 1]]]) {
    assert.throws(() => planStateExecution({ columns: 5, rows }), RangeError);
  }
  assert.throws(() => planStateExecution({ columns: 1, rows: [], available: 0 }), RangeError);
});

test('native RCL reproduces the schedule for interleaved state updates', async () => {
  const rows = group(0).reverse();
  const program = fs.readFileSync(new URL('../src/state-execution.rcl', import.meta.url), 'utf8');
  const packed = rows.flatMap(([id, , term, carry]) => [id, term, carry])
    .reduce((s, i) => 'sequence_append(' + s + ',' + i + ')', 'empty_sequence()');
  const result = await runRealityNative(program.trimEnd().slice(0, -1) +
    'facet test.fused : Sequence = fuse(' + packed + ',empty_sequence())\n}');
  assert.deepEqual(result.state['test.fused'], planStateExecution({ columns: 6, rows }).batches);
});
