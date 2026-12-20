import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRealitySession } from './runtime.mjs';

const check = (ok, message) => { if (!ok) throw new TypeError(message); };
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12;
const seq = values => values.reduce((v, n) => 'sequence_append(' + v + ',' + n + ')', 'empty_sequence()');
const digest = text => createHash('sha256').update(text).digest('hex');

// Twice the median keeps all comparisons exact for odd and even sample counts.
function median2(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const i = Math.floor(times.length / 2);
  return sorted[i] + sorted[times.length - i - 1];
}

/** Trusted measurements, with disjoint self times. No workload source is evaluated. */
export function planPipeline({ totalNs, regions, measurement }) {
  check(count(totalNs) && totalNs > 0 && Array.isArray(regions) && regions.length <= 12, 'invalid profile');
  const seen = new Set();
  const facts = [];
  let sum = 0;
  for (const { id, calls, selfNs } of regions) {
    check(typeof id === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(id) && !seen.has(id), 'invalid region');
    check(count(calls) && count(selfNs), 'invalid counters');
    seen.add(id);
    facts.push(calls, selfNs);
    sum += selfNs;
  }
  check(sum <= totalNs, 'overlapping times');
  const rules = fs.readFileSync(new URL('./pipeline-policy.rcl', import.meta.url), 'utf8');
  const evaluate = (type, expr) => createRealitySession(rules.trimEnd().slice(0, -1)
    + 'facet policy.answer : ' + type + ' = ' + expr + '\n}').snapshot().state['policy.answer'];
  const plans = evaluate('Sequence', 'shortlist(' + seq(facts) + ',' + totalNs + ')')
    .map(ids => ids.map(i => regions[i / 2].id));
  const profile = digest(JSON.stringify([digest(rules), totalNs, regions.map(r => r.id), facts]));
  const result = { format: 'rcl.pipeline-plan.v1', profile, plans };
  if (measurement === undefined) return result;

  const { trials, profile: binding } = measurement;
  check(binding === profile && Array.isArray(trials) && trials.length === plans.length, 'unbound trials');
  const baseline = trials[0];
  const n = baseline.timesNs?.length;
  check(n >= 6 && n <= 1000, 'expected 6 to 1000 paired rounds');
  const values = [];
  const summaries = trials.map(({ plan, timesNs, evidence }, i) => {
    check(JSON.stringify(plan) === JSON.stringify(plans[i]), 'trial order mismatch');
    check(Array.isArray(timesNs) && timesNs.length === n && timesNs.every(t => count(t) && t > 0), 'invalid times');
    check(typeof evidence === 'string' && /^[0-9a-f]{64}$/.test(evidence), 'missing evidence');
    const matched = evidence === baseline.evidence;
    const wins = timesNs.filter((t, j) => t < baseline.timesNs[j]).length;
    const cost = median2(timesNs);
    values.push(cost, matched ? wins : 0);
    return { matched, medianNs: cost / 2, wins };
  });
  const offset = evaluate('Number', 'select_plan(' + seq(values) + ',' + values[0] + ',' + n + ',2,0)');
  return { ...result, summaries, selected: plans[offset / 2], rounds: n };
}

/** Layout 0 is fully staged. Every timing row must come from a checked replay. */
export function selectOperatorLayout(trials) {
  check(Array.isArray(trials) && trials.length > 0 && trials.length <= 16, 'layout budget');
  const n = trials[0]?.length;
  check(n >= 6 && n <= 1000, 'round budget');
  const scores = [];
  for (const times of trials) {
    check(Array.isArray(times) && times.length === n && Array.from(times).every(t => count(t) && t > 0), 'invalid times');
    scores.push(median2(times), times.filter((v, i) => v < trials[0][i]).length);
  }
  const rules = fs.readFileSync(new URL('./pipeline-policy.rcl', import.meta.url), 'utf8');
  const expr = 'select_plan(' + seq(scores) + ',' + scores[0] + ',' + n + ',2,0)';
  const policy = rules.trimEnd().slice(0, -1) + 'facet policy.offset : Number = ' + expr + '\n}';
  return createRealitySession(policy).snapshot().state['policy.offset'] / 2;
}
