import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runRealityNative } from '../src/native-vm.mjs';
import { induceOperatorSpace } from '../src/operator-induction.mjs';
import { selectOperatorLayout } from '../src/pipeline-planner.mjs';

const xs = [[1,2,-3,0,4,3,-2,1],[-2,1,0,3,-1,-4,1,2],[3,-1,2,-3,1,1,0,-1],[-1,2,-3,4,-1,2,3,4]];
const pairs = fn => xs.map(x => [x, fn(x)]);
const scan = step => x => {
  let s = 0;
  return x.map(v => (s = step(s, v)));
};
const sum = scan((s, v) => s + v);
const run = scan((s, v) => v > 0 ? s + 1 : 0);
const segment = scan((s, v) => v > 0 ? s + v : 0);
const peak = scan(Math.max);
const probes = [pairs(sum), pairs(run), pairs(peak)];

test('new guarded and squared operators extend the reachable set on frozen probes', () => {
  const goals = [pairs(x => sum(sum(peak(segment(x))))), pairs(x => sum(x.map(v => v * v))),
    pairs(x => sum(sum(sum(run(sum(x))))))];
  const base = induceOperatorSpace(probes, goals, {expand:false});
  const expanded = induceOperatorSpace(probes, goals);
  assert.equal(expanded.requested, true);
  assert.deepEqual(expanded.retained, [0,1,2,6,8]);
  const easy = induceOperatorSpace(probes, goals.slice(2));
  assert.equal(easy.requested, false);
  assert.equal(easy.rules.length, 3);
  assert.deepEqual(base.solutions.slice(0, 2), [null, null]);
  assert.deepEqual(expanded.rules.slice(0, 3), base.rules);
  assert.deepEqual(expanded.rules[0].inverse, ['-', 'x', 's']);
  assert.deepEqual(expanded.solutions.map(r => r.path.length), [4, 2, 5]);
  const [a, b, c] = expanded.solutions;
  assert.deepEqual(expanded.rules[a.path[0]].body, ['if', ['>', 'x', 0], ['+', 's', 'x'], 0]);
  assert.deepEqual(expanded.rules[b.path[0]].body, ['*', 'x', 'x']);
  assert.equal(c.split, 2);
  assert.equal(c.layouts.length, 16);
  assert.deepEqual(c.layouts[0], [1,2,3,4,5]);
  assert.deepEqual(c.layouts.at(-1), [5]);
});

test('inverse learned by exchange must still pass the integer affine identity', () => {
  const bounded = [[[1,2,3],[1,2,3]], [[1,3],[1,3]]];
  const space = induceOperatorSpace([bounded], [pairs(x => x)], {expand:false});
  assert.equal(space.rules[0].inverse, 'x');
  assert.deepEqual(space.solutions[0].path, []);
  const peakOnly = induceOperatorSpace([pairs(peak)], [pairs(sum)]);
  assert.equal(peakOnly.rules[0].inverse, null);
  assert.equal(peakOnly.solutions[0], null);
  const diff = scan((s, v) => s - v);
  const sub = induceOperatorSpace([pairs(diff)], [pairs(x => diff(diff(diff(x))))], {expand:false});
  assert.deepEqual(sub.rules[0].inverse, ['-', 's', 'x']);
  assert.equal(sub.solutions[0].split, 0);
});

test('ill-formed and contradictory observations do not produce a plan', () => {
  for (const bad of [[], [[[1], [1]], [[1], [2]]], [[[0], [1]], [[0, 2], [2, 3]]],
    [[[1], [1]], [[2], [Infinity]]], [[[true], [1]], [[2], [2]]]]) {
    assert.throws(() => induceOperatorSpace([bad], [pairs(sum)]), RangeError);
  }
});

test('layout policy requires a repeatable win against fully staged execution', () => {
  const base = Array(6).fill(100);
  assert.equal(selectOperatorLayout([base, [80,80,80,103,103,103], base.map(() => 99)]), 0);
  assert.equal(selectOperatorLayout([base, base.map(() => 84), base.map(() => 65)]), 2);
  assert.throws(() => selectOperatorLayout([base, [1]]));
});

test('native RCL generates the induction vocabulary and all cut sets', async () => {
  const program = name => fs.readFileSync(new URL('../src/operator-' + name + '.rcl', import.meta.url), 'utf8').trim().slice(0, -1);
  const {state} = await runRealityNative(program('induction') +
    ' facet test.terms : Sequence = grow(0,0,0,empty_sequence()) }');
  assert.equal(state['test.terms'].length, 52);
  const res = await runRealityNative(program('search') +
    ' facet test.cuts : Sequence = layouts(3,1,empty_sequence(),empty_sequence()) }');
  assert.deepEqual(res.state['test.cuts'], [[1,2,3],[1,3],[2,3],[3]]);
});
