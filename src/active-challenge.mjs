import fs from 'node:fs';
import { createRealitySession } from './runtime.mjs';
import { learnRepairRules, verifyRepairRules, validateRepairRows } from './repair-rules.mjs';

const read = name => fs.readFileSync(new URL('./' + name + '.rcl', import.meta.url), 'utf8').trim().slice(0,-1);
const policy = read('active-challenge');
const committee = read('repair-rules');
const pack = a => Array.isArray(a)
  ? a.reduce((s,x) => 'sequence_append(' + s + ',' + pack(x) + ')', 'empty_sequence()') : String(a);
const need = (ok, why) => { if (!ok) throw new RangeError(why); };
function evaluate(code, type, expr) {
  return createRealitySession(code + ' facet trial.value : ' + type + ' = ' + expr + '\n}')
    .snapshot().state['trial.value'];
}
const ask = (type, expr) => evaluate(policy, type, expr);
const search = expr => evaluate(committee, 'Sequence', expr);

export function challengeGrid(alphabet, width) {
  need(Array.isArray(alphabet) && alphabet.length >= 2 && alphabet.length <= 8
    && Array.from(alphabet).every(x => Number.isSafeInteger(x) && Math.abs(x) <= 100)
    && new Set(alphabet).size === alphabet.length && Number.isInteger(width) && width > 0
    && alphabet.length ** width <= 128, 'grid budget');
  const rows = ask('Sequence', 'grid(' + pack(alphabet) + ',' + width +
    ',sequence_append(empty_sequence(),empty_sequence()),0,0,empty_sequence())');
  need(rows.length === alphabet.length ** width && new Set(rows.map(String)).size === rows.length
    && rows.every(r => r.length === width && r.every(x => alphabet.includes(x))), 'incomplete grid');
  return rows;
}

function decide(consistent, budget, benefit, cost) {
  need(Number.isInteger(budget) && budget >= 0 && budget <= 64 &&
    [benefit,cost].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12), 'policy budget');
  return ask('Text', 'action(' + (consistent ? '1 == 1' : '0 == 1') + ',' + [budget,benefit,cost].join(',') + ')');
}

// Paired timings in integer microseconds from earlier comparable runs.
// This policy can only defer learning. It cannot bypass replay or proof.
export function assessRelearning({ pairs, setup, horizon }) {
  const timing = n => Number.isSafeInteger(n) && n > 0 && n <= 1000000000;
  need(Array.isArray(pairs) && pairs.length >= 6 && pairs.length <= 1000 &&
    Number.isSafeInteger(horizon) && horizon >= 0 && horizon <= 1000000 &&
    timing(setup), 'invalid forecast');
  const deltas = [];
  for (const pair of pairs) {
    need(Array.isArray(pair) && pair.length === 2 && timing(pair[0]) && timing(pair[1]), 'invalid timing');
    deltas.push(pair[0] - pair[1]);
  }
  deltas.sort((a,b) => a-b);
  const wins = deltas.filter(x => x > 0).length;
  const saving = deltas[Math.floor((deltas.length - 1) / 2)];
  const choice = ask('Text', 'payback(' + [wins,deltas.length,saving,horizon,setup].join(',') + ')');
  return { choice, wins, saving };
}

// The host can group equal predictions without seeing the true answer.
// Identical bucket profiles have identical risk, retain their first row.
function pick(profiles, size) {
  const unique = new Map();
  for (let i = 0; i < profiles.length; i++) {
    const key = JSON.stringify(profiles[i]);
    if (!unique.has(key)) unique.set(key, i);
  }
  let best = -1, risk = size;
  const ids = [...unique.values()];
  for (let i = 0; i < ids.length; i += 32) {
    const batch = ids.slice(i, i + 32);
    const chosen = ask('Number', 'pick(' + pack(batch.map(k => profiles[k])) + ',0,-1,' + risk + ')');
    if (chosen >= 0) {
      best = batch[chosen];
      risk = profiles[best].reduce((sum, counts) => sum + Math.max(0,...counts), 0);
    }
  }
  return best;
}

function predict([op,a,b,d], row) {
  const x = row[a], y = row[b], denom = row[d];
  const n = [x, x+y, x-y, x*y][op];
  return denom && n % denom === 0 ? n / denom : null;
}

function partition(rules, features) {
  const counts = new Map();
  for (const rule of rules) {
    const answer = predict(rule, features);
    if (answer !== null) counts.set(answer, (counts.get(answer) ?? 0) + 1);
  }
  return [...counts.values()].sort((a,b) => b-a);
}

function boundary(seed, pool, rule, label) {
  const guards = ask('Sequence', 'guards(' + pack(seed) + ',0,0,empty_sequence())');
  const scores = guards.map(cols => {
    const rows = pool.filter(row => cols.every(j => row[j] === seed[0][j]));
    return rows.every(row => predict(rule,row) === row[label]) ? rows.length : 0;
  });
  const id = ask('Number', 'broadest(' + pack(scores) + ',0,-1,0)');
  if (id === -1) return null;
  return { equal: [...new Set(guards[id])].map(j => [j, seed[0][j]]), covered: scores[id] };
}

// Oracle returns the two demonstrated edits only after the blind ranking.
// A separate exhaustive audit is mandatory before returning a reusable bank.
export function challengeRepairs(seed, features, oracle, options = {}) {
  validateRepairRows(seed);
  need(Array.isArray(features) && features.length > 0 && features.length <= 4096 &&
    features.every(row => Array.isArray(row) && row.length === 6), 'feature budget');
  validateRepairRows(features.map(row => [...row,0,0]), 4096);
  const { previous, budget = 12, benefit = 1, cost = 1 } = options;
  const seen = new Map();
  function observe(i) {
    if (!seen.has(i)) {
      const answer = oracle(i);
      need(Array.isArray(answer) && answer.length === 2, 'missing label');
      const row = [...features[i], ...answer];
      validateRepairRows([row]);
      seen.set(i, row);
    }
    return seen.get(i);
  }
  function holds(bank) {
    const rules = [bank.position.at(-2), bank.weight.at(-2)];
    const valid = row => rules.every((r,j) => predict(r, row) === row[6+j]);
    return seed.every(valid) && features.every((_,i) => valid(observe(i)));
  }
  if (previous) verifyRepairRules(previous);
  const action = decide(previous && holds(previous), budget, benefit, cost);
  if (action === 'reuse') return { action, bank:previous, checked:seen.size };
  if (action !== 'learn') return { action };
  if (options.forecast && assessRelearning(options.forecast).choice === 'defer') return { action:'defer' };
  let groups = [6,7].map(j => search('enumerate(' + pack(seed) + ',' + j + ',5,0,0,0,empty_sequence())'));
  const initial = groups.map(g => g[0]);
  const selected = [], log = [];
  function reject(reason) { return { action:'abstain', reason, log }; }
  for (;;) {
    if (groups.some(g => !g.length)) return reject('no consistent candidate');
    if (groups.some(g => g.length > 64)) return reject('committee budget');
    const before = groups.map(g => g.length);
    const id = pick(features.map(row => groups.map(g => partition(g, row))), before[0] + before[1]);
    if (id < 0) break;
    if (selected.length >= budget) return reject('probe budget');
    const row = observe(id);
    selected.push(row);
    groups = groups.map((g,j) => search('narrow(' + pack(g) + ',' + pack(row) + ',' +
      (6+j) + ',0,empty_sequence())'));
    const after = groups.map(g => g.length);
    need(after[0] + after[1] < before[0] + before[1], 'no progress');
    log.push({ id, before, after });
  }
  const bank = learnRepairRules(seed, selected.length ? selected : [observe(0)]);
  if (!holds(bank)) return reject('audit disagreement');
  const all = Array.from(seen.values());
  return { action, bank, checked:seen.size, log, initial,
    boundaries: initial.map((r,j) => boundary(seed, all, r, 6+j)) };
}

// Finite Boolean instruments, with hypotheses tabulated in grid order.
export function identifyTable(tables, query, budget) {
  need(Array.isArray(tables) && tables.length > 0 && tables.length <= 256 &&
    Array.isArray(tables[0]) && tables[0].length > 0 && tables[0].length <= 128 &&
    Array.from(tables).every(row => Array.isArray(row) && row.length === tables[0].length &&
      Array.from(row).every(x => x === 0 || x === 1)), 'invalid tables');
  need(Number.isInteger(budget) && budget >= 0 && budget <= 128, 'probe budget');
  let active = [...new Map(tables.map(t => [String(t), t.slice()])).values()];
  const log = [];
  while (active.length > 1 && log.length < budget) {
    const id = pick(active[0].map((_,i) => {
      const ones = active.reduce((n,t) => n + t[i], 0);
      return [[ones,active.length-ones],[]];
    }), active.length);
    if (id < 0) break;
    const answer = query(id);
    need(answer === 0 || answer === 1, 'invalid observation');
    active = active.filter(t => t[id] === answer);
    log.push({id, answer, remaining:active.length});
  }
  return { log, prediction:active.length === 1 ? active[0].slice() : null };
}
