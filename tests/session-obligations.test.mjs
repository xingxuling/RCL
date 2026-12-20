import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deriveSessionObligations } from '../src/session-obligations.mjs';
import { checkSessionRewrite } from '../src/session-rewrite-check.mjs';

const source = fs.readFileSync(new URL('../examples/sessions/governed-counter.rcl', import.meta.url), 'utf8');
const derive = { derive: true };

test('compiled rules retain guard, warrant scope, proposed writes, bounds and witness', () => {
  const { rules, probes } = deriveSessionObligations(source);
  const inc = rules.find(r => r.rule === 'increment');
  assert.equal(inc.actor, 'operator');
  assert.equal(inc.guard.operator, '!=');
  assert.equal(inc.warrants[0].condition.path, 'access.enabled');
  assert.deepEqual(inc.writes.map(w => w.target), ['counter.value', 'counter.lastLabel']);
  assert.equal(inc.preserves.length, 2);
  assert.deepEqual(inc.witnesses, ['counter:governed-increment']);
  assert.ok(probes.some(p => p.commands.map(c => c.rule).join() === 'revoke,grant,increment'));
  const values = probes.map(p => p.commands[0].inputs?.['event.delta']);
  for (const n of [-1, 0, 1, 99, 100, 101]) assert.ok(values.includes(n));
});

test('inverted bounds, renamed inputs and subtraction from nonzero initial values derive new probes', () => {
  const other = source.replaceAll('event.delta', 'event.units')
    .replace('counter.value : Number = 0', 'counter.value : Number = 12')
    .replace('counter.value + event.units', 'counter.value - event.units')
    .replace('counter.value <= 100', '31 >= counter.value');
  const probes = deriveSessionObligations(other).probes;
  const values = probes.map(p => p.commands[0].inputs?.['event.units']);
  for (const n of [-20, -19, -18, 11, 12, 13]) assert.ok(values.includes(n));
});

test('inferred traces exercise committed, projected, denied, skipped and out-of-range outcomes', async () => {
  const r = await checkSessionRewrite(source, source, derive);
  assert.equal(r.matched, true);
  assert.equal(r.obligations, 3);
  assert.equal(r.scenarios, 16);
  assert.equal(r.checkedSteps, 22);
  assert.deepEqual(r.statuses, { realized: 10, projected: 2, 'not-triggered': 6,
    RCL_AUTHORITY_DENIED: 2, RCL_REALITY_BOUND_BROKEN: 2 });
  assert.ok(!JSON.stringify(r).includes('event.delta'));
});

test('deriving from the original catches changes without a hand-written trace', async () => {
  for (const [before, after, reason, field] of [
    ['<= 100', '<= 101', 'preserve', 'status'],
    [' while access.enabled', '', 'warrant-change', 'status'],
    ['counter:governed-increment', 'other', 'realize', 'transition.witnesses'],
  ]) {
    const result = await checkSessionRewrite(source, source.replace(before, after), derive);
    assert.equal(result.matched, false);
    assert.equal(result.firstDifference.probe, reason);
    assert.ok(result.firstDifference.fields.includes(field));
  }
});

test('empty, oversized and mixed plans fail closed', async () => {
  assert.throws(() => deriveSessionObligations('reality Empty { facet x.v : Number = 0 }'),
    { code: 'RCL_REWRITE_NO_RULES' });
  const expanded = source.replace('preserve counter.value <= 100',
    Array.from({ length: 25 }, (_, i) => 'preserve counter.value <= ' + (100 + 4 * i)).join('\n'));
  assert.throws(() => deriveSessionObligations(expanded), { code: 'RCL_REWRITE_PROBE_LIMIT' });
  await assert.rejects(checkSessionRewrite(source, source, { derive: true, depth: 2 }),
    { code: 'RCL_REWRITE_PLAN_INVALID' });
});
