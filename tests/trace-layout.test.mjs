import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileTraceLayout } from '../src/trace-layout.mjs';
import { runRealityNative } from '../src/native-vm.mjs';

test('a chain carries one cell and a fork retains each still-live value', () => {
  const chain = compileTraceLayout([[0], [1], [2], [3]], 200, 100);
  assert.deepEqual(chain.slots, [0, 0, 0, 0]);
  assert.equal(chain.capacity, 100);
  const fork = compileTraceLayout([[0], [0], [1, 2], [0, 3]], 199, 100);
  assert.deepEqual(fork.slots, [0, 1, 2, 1]);
  assert.deepEqual(fork.reads, [[0], [0], [1, 2], [0, 1]]);
  assert.equal(fork.capacity, 0);
  assert.equal(compileTraceLayout([[0], [1]], 4000, 1025).capacity, 0);
});

test('native RCL emits the same layout including repeated operands and ordered returns', async () => {
  const rows = [[0], [0, 1], [1, 2, 1], [3, 1]];
  const seq = xs => xs.reduce((s, x) => 'sequence_append(' + s + ',' + x + ')', 'empty_sequence()');
  const rules = readFileSync(new URL('../src/trace-layout.rcl', import.meta.url), 'utf8');
  const script = rules.trimEnd().slice(0, -1) + `
    facet test.rows : Sequence = ${seq(rows.map(seq))}
    facet test.ends : Sequence = lifetimes(test.rows, 0, empty_sequence())
    facet test.slots : Sequence = assign(test.ends, empty_sequence())
    facet test.reads : Sequence = emit(test.rows, test.slots, 0, empty_sequence())
  }`;
  const layout = compileTraceLayout(rows);
  const { state } = await runRealityNative(script);
  assert.deepEqual(state['test.slots'], layout.slots);
  assert.deepEqual(state['test.reads'], layout.reads);
});

test('bounded data flow rejects cycles, forward reads, empty and oversized calls', () => {
  for (const rows of [[[1], [1]], [[0], [2]], [[], [0]], [[0], [0, 1, 0, 1, 0]], Array(14).fill([0])]) {
    assert.throws(() => compileTraceLayout(rows), RangeError);
  }
  assert.throws(() => compileTraceLayout([[0], [1]], 5, 6), RangeError);
  const wide = Array.from({ length: 12 }, (_, i) => [i]);
  assert.deepEqual(compileTraceLayout([...wide, [12]]).slots, Array(13).fill(0));
});
