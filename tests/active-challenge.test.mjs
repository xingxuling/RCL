import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { runRealityNative } from '../src/native-vm.mjs';
import { learnRepairRules, verifyRepairRules } from '../src/repair-rules.mjs';
import { assessRelearning, challengeGrid, challengeRepairs, identifyTable } from '../src/active-challenge.mjs';

const seed = [[0,0,1,0,1,1,0,1], [1,0,1,0,1,1,1,1], [2,0,-2,0,1,1,2,-2], [4,0,3,0,1,1,4,3]];
const pool = [[2,1,1,0,1,1,1,1], [2,1,2,0,2,1,1,1], [2,1,-4,-2,-2,1,1,1],
  [3,0,3,-1,2,1,3,2], [3,0,1,0,1,1,3,1]];
const features = pool.map(row => row.slice(0,6));
const answer = i => pool[i].slice(6);

test('ranking is label blind and bank acceptance checks the remaining labels', () => {
  const calls = [];
  const r = challengeRepairs(seed, features, i => {calls.push(i); return answer(i);});
  assert.equal(r.action, 'learn');
  assert.equal(r.checked, pool.length);
  assert.equal(calls.length, pool.length);
  assert.equal(calls[0], r.log[0].id);
  assert.equal(verifyRepairRules(r.bank), true);
  const alternate = [];
  const failed = challengeRepairs(seed, features, i => {
    alternate.push(i);
    return i === calls.at(-1) ? [99,99] : answer(i);
  });
  assert.equal(alternate[0], calls[0]);
  assert.equal(failed.action, 'abstain');
  assert.ok(!failed.bank);
  assert.deepEqual(r.boundaries[0].equal, [[1,0]]);
});

test('reuse, defer and budget exhaustion never promote a contradicted prior', () => {
  const previous = learnRepairRules(seed,seed);
  const opts = {previous,benefit:2,cost:3};
  assert.equal(challengeRepairs(seed,features,answer,opts).action, 'defer');
  assert.equal(challengeRepairs(seed,features,answer,{previous,budget:0}).action, 'abstain');
  const learned = challengeRepairs(seed,features,answer,{previous,benefit:3,cost:3});
  assert.equal(learned.action, 'learn');
  const reuse = challengeRepairs(seed,features,answer,{...opts,previous:learned.bank,budget:0});
  assert.equal(reuse.action, 'reuse');
  assert.equal(reuse.checked, pool.length);
});

test('finite identification chooses a balanced split and abstains on insufficient evidence', () => {
  const tables = [[0,0,0],[0,0,1],[0,1,0],[1,1,1]];
  const res = identifyTable(tables, i => tables[1][i], 3);
  assert.equal(res.log[0].id, 1);
  assert.deepEqual(res.prediction, tables[1]);
  assert.equal(identifyTable(tables, i => tables[1][i], 1).prediction, null);
  assert.throws(() => identifyTable(tables, () => 3, 3));
  assert.throws(() => challengeGrid([0,0], 2));
  assert.throws(() => challengeGrid([-2,-1,0,1,2], 4));
  assert.throws(() => challengeRepairs(seed, pool, answer));
  assert.equal(challengeGrid([0,1],5).length,32);
});

test('native RCL builds the same grid and selects probe by worst surviving bucket', async () => {
  const pack = a => Array.isArray(a)
    ? a.reduce((s,x) => 'sequence_append(' + s + ',' + pack(x) + ')','empty_sequence()') : String(a);
  const src = fs.readFileSync(new URL('../src/active-challenge.rcl', import.meta.url), 'utf8').trim().slice(0,-1);
  const {state} = await runRealityNative(src +
    ' facet a.grid : Sequence = grid(' + pack([-1,0,1]) + ',2,' + pack([[]]) + ',0,0,empty_sequence())\n' +
    ' facet a.best : Number = pick(' + pack([[[4,1],[2]],[[2,3],[1,1]]]) + ',0,-1,7)\n' +
    ' facet a.action : Text = action(0 == 1,2,1,5) }');
  assert.deepEqual(state['a.grid'], challengeGrid([-1,0,1],2));
  assert.equal(state['a.best'], 1);
  assert.equal(state['a.action'], 'defer');
});

test('historical latency and reuse horizon can defer a new search', () => {
  const forecast = { pairs:[[100,81],[120,99],[200,51],[110,90],[90,92],[150,120]], setup:100, horizon:4 };
  assert.deepEqual(assessRelearning(forecast), {choice:'defer', wins:5, saving:20});
  assert.equal(challengeRepairs(seed, features, answer, {forecast}).action,'defer');
  assert.equal(assessRelearning({...forecast,horizon:5}).choice,'learn');
  assert.equal(assessRelearning({...forecast,horizon:100,pairs:Array(6).fill([100,101])}).choice,'defer');
  assert.throws(() => assessRelearning({...forecast,pairs:[[10,1]]}));
});
