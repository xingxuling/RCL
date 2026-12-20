import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runReality } from '../src/runtime.mjs';
import { runRealityNative } from '../src/native-vm.mjs';
import { optimizeSequence, verifySequenceOptimization } from '../src/sequence-optimizer.mjs';

const computation = `
  reckon pmc_result0(u : Number, x : Number) -> Number = u + (x * x)
  reckon walk(xs : Sequence, i : Number, u : Number, ys : Sequence) -> Sequence =
    choose(i >= length(xs), ys, walk(xs, i + 1, pmc_result0(u, sequence_get(xs, i)),
      sequence_append(ys, pmc_result0(u, sequence_get(xs, i)))))
`;
const fold = 'walk(sequence_append(sequence_append(empty_sequence(), 2), -3), 0, 0, empty_sequence())';
const original = 'reality Total {' + computation + 'facet world.out : Sequence = ' + fold + '\n}';

test('the policy itself scans a fact table and emits programs in both RCL runtimes', async () => {
  const rules = fs.readFileSync(new URL('../src/sequence-policy.rcl', import.meta.url), 'utf8');
  const script = rules.trimEnd().slice(0, -1) + `
    facet test.plans : Sequence = plans(fact(fact(empty_sequence(), 3, 4, 3, 1, 0), 5, 2, 9, 0, 1), 0, empty_sequence())
    facet test.call : Text = emit_call("walk", emit_pair("+", "i", "1"))
  }`;
  for (const vm of [runReality, runRealityNative]) {
    const result = await vm(script);
    assert.deepEqual(result.state['test.plans'], [[], [3], [5], [3, 5], [5], [5], [5, 3]]);
    assert.equal(result.state['test.call'], 'walk((i + 1))');
  }
});

test('planner compares independent candidates, emits claims and reproduces a serialized certificate', async () => {
  const result = await optimizeSequence(original);
  assert.equal(result.status, 'proposed');
  assert.equal(result.metric, 'replayed-instructions');
  assert.ok(result.trials.length >= 3);
  assert.ok(result.certificate.evidence.steps < result.baseline.steps);
  assert.equal(result.certificate.evidence.kind, 'native-replay');
  assert.equal(result.certificate.claims.length, 5);
  assert.equal(result.certificate.claims.at(-1).goal, 'same-next-argument-3');
  assert.deepEqual((await runRealityNative(result.source)).state['world.out'], [4, 13]);
  assert.equal(await verifySequenceOptimization(original, JSON.parse(JSON.stringify(result))), true);
  for (const change of [
    x => { x.source += ' '; },
    x => { x.status = 'unchanged'; },
    x => { x.certificate.entry = 'wrong'; },
    x => { x.certificate.claims.pop(); },
    x => { x.certificate.mode = 999; },
    x => { x.certificate.evidence.steps = 0; },
    x => { x.certificate.bytecode = 'wrong'; },
  ]) {
    const tampered = structuredClone(result);
    change(tampered);
    assert.equal(await verifySequenceOptimization(original, tampered), false);
  }
  assert.equal(await verifySequenceOptimization(original + ' ', result), false);
});

test('rules select the independent governed-session route instead of static initial state replay', async () => {
  const program = 'reality Governed {' + computation + `
    facet world.out : Sequence = empty_sequence()
    subject operator { warrant world.write on world }
    emergence record {
      cause operator
      when true
      needs world.write on world
      alter world.out <- ` + fold + `
      witness "record"
    }
  }`;
  const rejected = await optimizeSequence(program);
  assert.equal(rejected.status, 'unchanged');
  assert.equal(rejected.reason, 'no checked improvement');
  assert.ok(rejected.trials.some(t => t.status === 'checked'));
  const repeated = Array(5).fill('(sequence_get(xs, i) * sequence_get(xs, i))').join(' + ');
  const expanded = program.replaceAll('pmc_result0(u, sequence_get(xs, i))', '(u + ' + repeated + ')');
  const result = await optimizeSequence(expanded);
  assert.equal(result.status, 'proposed', JSON.stringify(result.trials));
  assert.equal(result.metric, 'static-instructions');
  assert.equal(result.certificate.evidence.kind, 'derived-sessions');
  assert.equal(result.certificate.evidence.session.statuses.projected, 1);
  assert.equal(result.certificate.evidence.session.statuses.realized, 1);
  assert.equal(await verifySequenceOptimization(expanded, result), true);
});

test('unknown input domains, unsafe reads, unsupported programs and no-op folds keep the source', async () => {
  for (const source of [
    original.replace('i + 1', 'i + 0'), original.replace('sequence_get(xs, i)', 'sequence_get(xs, i + 1)'),
    'reality Empty { facet x.v : Number = 3 }',
    original.replace('x * x', 'x * 0.5'),
    'reality NoUse {' + computation + '}',
    'reality Identity { reckon walk(xs : Sequence, i : Number) -> Sequence = choose(i >= length(xs), xs, walk(xs, i + 1)) facet x.v : Sequence = walk(empty_sequence(), 0) }',
  ]) {
    const result = await optimizeSequence(source);
    assert.equal(result.status, 'unchanged');
    assert.equal(result.source, source);
    assert.equal(result.certificate, undefined);
  }
});

test('a value used only inside lazy branches is never selected for eager sharing', async () => {
  const lazy = original.replaceAll('pmc_result0(u, sequence_get(xs, i))',
    'choose(u > 0, pmc_result0(u, sequence_get(xs, i)), u)').replace('u > 0', 'u > 1');
  const result = await optimizeSequence(lazy);
  assert.equal(result.metric, 'replayed-instructions');
  assert.equal(result.trials.length, 1);
  assert.deepEqual(result.trials[0].bindings, []);
});
