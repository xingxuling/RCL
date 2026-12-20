import test from 'node:test';
import assert from 'node:assert/strict';
import { runReality } from '../src/runtime.mjs';
import { runRealityNative } from '../src/native-vm.mjs';
import { checkSequenceRewrite, proposeSequenceRewrite } from '../src/sequence-rewrite.mjs';

const direct = `reality Sum {
  reckon pmc_result0(u : Number, x : Number) -> Number = u + x
  reckon walk(xs : Sequence, i : Number, u : Number, ys : Sequence) -> Sequence =
    choose(i >= length(xs), ys, walk(xs, i + 1, pmc_result0(u, sequence_get(xs, i)),
      sequence_append(ys, pmc_result0(u, sequence_get(xs, i)))))
  facet world.out : Sequence = walk(sequence_append(sequence_append(empty_sequence(), 3), 4), 0, 0, empty_sequence())
}`;
const staged = `reality Sum {
  reckon walk(xs : Sequence, i : Number, u : Number, ys : Sequence) -> Sequence =
    choose(i >= length(xs), ys, stage0(xs, i, u, ys, sequence_get(xs, i)))
  reckon stage0(a : Sequence, j : Number, v : Number, b : Sequence, y : Number) -> Sequence =
    stage1(a, j, v + y, b)
  reckon stage1(a : Sequence, j : Number, v : Number, b : Sequence) -> Sequence =
    walk(a, j + 1, v, sequence_append(b, v))
  facet world.out : Sequence = walk(sequence_append(sequence_append(empty_sequence(), 3), 4), 0, 0, empty_sequence())
}`;

test('substitution across renamed stages preserves base and step under a decreasing rank', async () => {
  const result = checkSequenceRewrite(direct, staged);
  assert.equal(result.status, 'conditional-match');
  assert.equal(result.decrease, 1);
  assert.deepEqual(result.reads, [2, 1]);
  assert.equal(result.equalNextArguments, 4);
  for (const source of [direct, staged]) {
    assert.deepEqual((await runReality(source)).state['world.out'], [3, 7]);
    assert.deepEqual((await runRealityNative(source)).state['world.out'], [3, 7]);
  }
});

test('rejects unsafe index, base, recursion and step shapes without executing them', () => {
  for (const [before, after, reason] of [
    ['j + 1', 'j + 0', /advance/],
    ['i >= length', 'i > length', /exit/],
    ['sequence_get(xs, i)', 'sequence_get(xs, i + 1)', /read/],
    ['walk(a, j + 1', 'walk(b, j + 1', /input sequence/],
    ['v + y', 'v - y', /next argument/],
    ['length(xs), ys', 'length(xs), empty_sequence()', /base/],
    ['stage1(a, j, v + y, b)', 'stage0(a, j, v, b, y)', /cycle/],
    ['sequence_append(b, v)', 'sequence_append(b, v + 1)', /next argument/],
  ]) {
    const r = checkSequenceRewrite(direct, staged.replace(before, after));
    assert.equal(r.status, 'unknown');
    assert.match(r.reason, reason);
  }
});

test('checks eager helper arguments even when the callee ignores them', () => {
  const unsafe = staged.replace('stage1(a, j, v + y, b)', 'stage1(a, j, v + y, b, sequence_get(a, j + 1))')
    .replace('v : Number, b : Sequence) ->', 'v : Number, b : Sequence, ignored : Number) ->');
  assert.match(checkSequenceRewrite(direct, unsafe).reason, /read/);
});

test('a different update is visible even when the only concrete input is empty', async () => {
  const empty = staged.replace('sequence_append(sequence_append(empty_sequence(), 3), 4)', 'empty_sequence()');
  const mutant = empty.replace('v + y', 'v - y');
  assert.deepEqual((await runReality(empty)).state, (await runReality(mutant)).state);
  assert.equal(checkSequenceRewrite(empty, mutant).status, 'unknown');
});

test('the entry contract does not assert agreement of unrelated state or entry arguments', () => {
  const other = staged.replace('), 0, 0, empty_sequence()', '), 0, 7, empty_sequence()');
  assert.equal(checkSequenceRewrite(direct, other).status, 'conditional-match');
  assert.equal(checkSequenceRewrite(direct, staged, 'missing').status, 'unknown');
  assert.throws(() => checkSequenceRewrite(direct, 'invalid source'));
});

test('a proposal preserves CRLF, uses fresh names and marks an unprofitable helper', async () => {
  const text = direct.replaceAll('u : Number', 'fold_item0 : Number').replaceAll(/\bu\b/g, 'fold_item0')
    .replace('reality Sum {', 'reality Sum {\n  reckon fold_cached0(n : Number) -> Number = n')
    .replaceAll('\n', '\r\n');
  const r = proposeSequenceRewrite(text);
  assert.equal(r.status, 'candidate');
  assert.equal(r.check.status, 'conditional-match');
  assert.equal(r.replacedReads, 2);
  assert.match(r.source, /\r\nreckon fold_cached1\(.*fold_item1 : Number/);
  assert.equal(r.recommendation, 'keep-original');
  assert.ok(r.instructions.original < r.instructions.candidate);
  assert.deepEqual((await runRealityNative(r.source)).state['world.out'], [3, 7]);
  assert.equal(proposeSequenceRewrite(r.source).status, 'unchanged');
});

test('a heavier direct step saves bytecode and keeps its native result', async () => {
  const read = 'sequence_get(xs, i)';
  const source = direct.replaceAll(read, '(' + [read, read, read, read].join(' + ') + ')');
  const r = proposeSequenceRewrite(source);
  assert.equal(r.status, 'candidate');
  assert.equal(r.recommendation, 'review-candidate');
  assert.ok(r.instructions.original > r.instructions.candidate);
  assert.equal(r.replacedReads, 8);
  assert.deepEqual((await runRealityNative(r.source)).state, (await runRealityNative(source)).state);
  assert.equal(proposeSequenceRewrite(direct.replace('i + 1', 'i + 0')).status, 'unknown');
});
