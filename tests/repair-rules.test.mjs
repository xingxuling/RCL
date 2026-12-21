import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { runRealityNative } from '../src/native-vm.mjs';
import { learnRepairRules, verifyRepairRules } from '../src/repair-rules.mjs';

const seed = [[0,0,1,0,1,1,0,1], [1,0,1,0,1,1,1,1], [2,0,-2,0,1,1,2,-2], [4,0,3,0,1,1,4,3]];
const pool = [[2,1,1,0,1,1,1,1], [2,1,2,0,2,1,1,1], [4,2,-4,2,-3,1,2,2], [3,0,3,-1,2,1,3,2]];

test('counterexamples replace the generation rules and survive serialization', () => {
  const learned = learnRepairRules(seed, pool);
  assert.deepEqual(learned.position.at(-2), [2,0,1,5]);
  assert.deepEqual(learned.weight.at(-2), [2,2,3,4]);
  assert.ok(learned.weight.length >= 6);
  assert.ok(verifyRepairRules(JSON.parse(JSON.stringify(learned))));
  for (const change of [
    x => x.position[1] = -1, x => x.weight.pop(), x => x.weight.at(-2)[0] = 3,
    x => x.weight[0][1] = 7, x => x.seed[0][4] = 0, x => x.pool[0][0] = 1e15,
  ]) {
    const copy = structuredClone(learned);
    change(copy);
    assert.throws(() => verifyRepairRules(copy), RangeError);
  }
});

test('contradictory repair supervision abstains', () => {
  assert.throws(() => learnRepairRules(seed, [[0,0,1,0,1,1,0,-1]]), /no verified rule/);
});

test('native RCL reproduces the counterexample sequence for the gain', async () => {
  const pack = a => Array.isArray(a) ? a.reduce((s,x) =>
    'sequence_append(' + s + ',' + pack(x) + ')', 'empty_sequence()') : String(a);
  const source = fs.readFileSync(new URL('../src/repair-rules.rcl', import.meta.url), 'utf8').trim().slice(0,-1);
  const result = await runRealityNative(source + ' facet out.trace : Sequence = reconsider(' +
    pack(seed) + ',' + pack(pool) + ',7,empty_sequence(),12) }');
  assert.deepEqual(result.state['out.trace'], learnRepairRules(seed,pool).weight);
});
