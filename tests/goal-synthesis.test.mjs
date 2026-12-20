import fs from 'node:fs';
import { runRealityNative } from '../src/native-vm.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { synthesizeGoals as synth, verifyGoalPlan as verify } from '../src/goal-synthesis.mjs';

const high = [1, 'Hx', 1], low = [1, 'Lx', 1], range = [high, [-1, 'Lx', 1]];

test('extra outputs reverse the optimum for the same signed moment', () => {
  const single = synth([range]);
  assert.deepEqual(single.costs, [4, 5]);
  assert.equal(single.candidates[single.winner], 'S-HxLx');
  const goals = [range, [high], [low]], joint = synth(goals);
  assert.deepEqual(joint.costs, [6, 5]);
  assert.equal(joint.candidates[joint.winner], '-SHxSLx|SHx|SLx');
  assert.equal(verify(goals, joint), true);
});

test('inverse synthesis explores nested signs and all common depths', () => {
  const goals = [[[1, 'Hx', 3], [-1, 'Lx', 3], [1, 'x', 3]]];
  const plan = synth(goals);
  assert.equal(plan.candidates.length, 20);
  assert.ok(plan.candidates.includes('SSS-Hx-Lxx'));
  assert.ok(plan.candidates.includes('+-SSSHxSSSLxSSSx'));
  assert.equal(verify(goals, plan), true);
  assert.deepEqual(synth([[[1, 'x', 0]]]).outputs, [0]);
});

test('reject incomplete cover, forged sign, nonminimal winner and dead code', () => {
  const goals = [range], plan = synth(goals);
  for (const tamper of [
    p => p.candidates.pop(), p => p.candidates[0] = p.candidates[1],
    p => p.candidates[0] = 'S+HxLx', p => p.nodes.push(['S', 0]),
    p => p.outputs[0] = 1, p => p.costs[0] = 7, p => p.winner = 1,
  ]) {
    const copy = structuredClone(plan);
    tamper(copy);
    assert.throws(() => verify(goals, copy), RangeError);
  }
});

test('reject ambiguous, injected or over-budget goals before search', () => {
  for (const goals of [[], [[]], [[high, high]], [[[-1, 'x', 0]]], [[[1, 'x")', 1]]],
    [[[1, 'SLx', 1]]], [[[1, 'x', 4]]], Array(7).fill(range)]) {
    assert.throws(() => synth(goals), RangeError);
  }
});

test('native RCL derives both trees and chooses sharing over the single-output optimum', async () => {
  const rules = fs.readFileSync(new URL('../src/goal-synthesis.rcl', import.meta.url), 'utf8');
  const pack = list => Array.isArray(list)
    ? list.reduce((s, x) => 'sequence_append(' + s + ',' + pack(x) + ')', 'empty_sequence()')
    : JSON.stringify(list);
  const goals = [range, [high], [low]];
  const visits = [[1, 2, 3, 4, 1, 5, 2, 6], [1, 2, 3, 4, 5, 1, 2, 3, 4]];
  const result = await runRealityNative(rules.trimEnd().slice(0, -1) +
    'facet test.plans : Sequence = joint(' + pack(goals) + ',0,sequence_append(empty_sequence(),""))\n' +
    'facet test.pick : Number = best(score_all(' + pack(visits) + ',0,empty_sequence()),1,0)\n}');
  assert.deepEqual(result.state['test.plans'], synth(goals).candidates);
  assert.equal(result.state['test.pick'], 1);
});
