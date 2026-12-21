import test from 'node:test';
import assert from 'node:assert/strict';
import { identifyTable, tuneTableSelector } from '../src/active-challenge.mjs';

test('every answer history preserves the live query order, including out-of-class answers', () => {
  const rows = [[0,0,0],[0,1,1],[1,0,1],[1,1,0]];
  for (const limit of [0,1,8]) {
    const plan = tuneTableSelector(rows,3,limit);
    assert.ok(plan.widths.slice(0,plan.depth).reduce((a,b)=>a+b,0) <= limit);
    for (let mask = 0; mask < 8; mask++) {
      const expected = identifyTable(rows, i => mask >> i & 1, 3);
      const calls = [];
      const actual = plan.identify(i => { calls.push(i); return mask >> i & 1; });
      assert.deepEqual(actual, expected);
      assert.deepEqual(calls, expected.log.map(x => x.id));
    }
    assert.throws(() => plan.identify(() => 9));
  }
});

test('caller mutation and zero budgets cannot change learned behavior', () => {
  const rows = [[0],[1]];
  const plan = tuneTableSelector(rows, 1);
  rows[1][0] = 0;
  const a = plan.identify(() => 1);
  a.prediction[0] = 0;
  assert.deepEqual(plan.identify(() => 1).prediction,[1]);
  assert.equal(tuneTableSelector(rows.concat([[1]]),0).identify(() => assert.fail()).prediction,null);
  assert.throws(() => tuneTableSelector(rows,1,-1));
});
