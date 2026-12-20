import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runRealityNative } from '../src/native-vm.mjs';
import { planPipeline } from '../src/pipeline-planner.mjs';

const region = (id, selfNs, calls = 3) => ({ id, selfNs, calls });
const input = { totalNs: 1000, regions: [
  region('once', 400, 1), region('tiny', 9), region('a', 100), region('b', 130),
  region('c', 50), region('d', 20),
] };

test('RCL generates combinations of at most three repeated hotspots', async () => {
  const { plans } = planPipeline(input);
  assert.deepEqual(plans, [[], ['b'], ['a'], ['b', 'a'], ['c'], ['b', 'c'], ['a', 'c'], ['b', 'a', 'c']]);
  assert.deepEqual(planPipeline({ totalNs: 1, regions: [] }).plans, [[]]);
  const rules = fs.readFileSync(new URL('../src/pipeline-policy.rcl', import.meta.url), 'utf8');
  const args = xs => xs.reduce((s, x) => 'sequence_append(' + s + ',' + x + ')', 'empty_sequence()');
  const rows = args(input.regions.flatMap(r => [r.calls, r.selfNs]));
  const script = rules.trimEnd().slice(0, -1) + `
    facet probe.plans : Sequence = shortlist(${rows}, 1000)
    facet probe.choice : Number = select_plan(${args([100, 0, 77, 3, 85, 5])}, 100, 6, 2, 0)
  }`;
  const { state } = await runRealityNative(script);
  assert.deepEqual(state['probe.plans'].map(ids => ids.map(i => input.regions[i / 2].id)), plans);
  assert.equal(state['probe.choice'], 4);
});

function fixture() {
  const { plans, profile } = planPipeline(input);
  return { ...input, measurement: { profile, trials: plans.map(plan => ({
    plan, evidence: 'a'.repeat(64), timesNs: Array(6).fill(100),
  })) } };
}

test('RCL chooses the measured combination and rejects fast but mismatched or noisy trials', () => {
  const data = fixture();
  const { trials } = data.measurement;
  assert.deepEqual(planPipeline(data).selected, []);
  trials[1].timesNs.fill(1);
  trials[1].evidence = 'b'.repeat(64);
  trials[2].timesNs = [1, 1, 1, 101, 101, 101];
  trials[3].timesNs.fill(99);
  assert.deepEqual(planPipeline(data).selected, []);
  trials[3].timesNs = [97, 97, 98, 98, 100, 102];
  assert.deepEqual(planPipeline(data).selected, ['b', 'a']);
  trials[5].timesNs.fill(90);
  assert.deepEqual(planPipeline(data).selected, ['b', 'c']);
});

test('profile, order and observations are mandatory and bounded', () => {
  for (const mutate of [
    d => { d.totalNs++; },
    d => { d.measurement.trials.reverse(); },
    d => { d.measurement.trials.pop(); },
    d => { d.measurement.trials[0].evidence = ''; },
    d => { d.measurement.trials[1].timesNs[1] = -1; },
    d => { d.measurement.trials[3].timesNs.length = 4; },
  ]) {
    const data = fixture();
    mutate(data);
    assert.throws(() => planPipeline(data), TypeError);
  }
  assert.throws(() => planPipeline({ totalNs: 8, regions: [region('a', 9)] }), /overlapping/);
  assert.throws(() => planPipeline({ totalNs: 42, regions: [region('a', 9), region('a', 7)] }), /region/);
});
