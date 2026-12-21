import fs from 'node:fs';
import { createRealitySession } from './runtime.mjs';

const source = fs.readFileSync(new URL('./repair-rules.rcl', import.meta.url), 'utf8').trim().slice(0, -1);
const pack = a => Array.isArray(a)
  ? a.reduce((s, x) => 'sequence_append(' + s + ',' + pack(x) + ')', 'empty_sequence()') : String(a);
const need = (v, why) => { if (!v) throw new RangeError(why); };
const format = 'rcl.repair-rules.v1';

export function validateRepairRows(rows, limit = 64) {
  need(Array.isArray(rows) && rows.length > 0 && rows.length <= limit, 'row budget');
  for (const row of rows) {
    need(Array.isArray(row) && row.length === 8
      && Array.from(row).every(n => Number.isSafeInteger(n) && Math.abs(n) <= 1000000)
      && row[5] === 1 && row[4] !== 0 && row[1] >= 0 && row[0] >= row[1], 'invalid observation');
  }
}

function fits(rule, row, label) {
  const [op, a, b, d] = rule;
  const x = row[a], y = row[b];
  return row[d] !== 0 && [x, x + y, x - y, x * y][op] === row[label] * row[d];
}

// Replay a certificate independently, without running the search again.
// The component being challenged is the rule mapping a failure to a repair.
export function verifyRepairRules(bank) {
  need(bank?.format === format, 'unknown format');
  validateRepairRows(bank.seed);
  validateRepairRows(bank.pool);
  for (const [label, log] of [[6, bank.position], [7, bank.weight]]) {
    need(Array.isArray(log) && log.length >= 2 && log.length <= 26 && log.length % 2 === 0, 'no verified rule');
    const required = bank.seed.slice();
    for (let i = 0; i < log.length; i += 2) {
      const rule = log[i], id = log[i + 1];
      need(Array.isArray(rule) && rule.length === 4
        && Array.from(rule).every((n, j) => Number.isInteger(n) && n >= 0 && n <= [3,4,4,5][j]), 'invalid form');
      need(required.every(row => fits(rule, row, label)), 'invalid repair');
      const failed = bank.pool.findIndex(row => !fits(rule, row, label));
      need(id === failed && (failed === -1) === (i + 2 === log.length), 'invalid counterexample');
      if (failed >= 0) required.push(bank.pool[failed]);
    }
  }
  return true;
}

// The first five entries are observed features. Column 5 is a unit and the
// final two columns are demonstrated edit coordinates, never candidate inputs.
export function learnRepairRules(seed, pool) {
  validateRepairRows(seed);
  validateRepairRows(pool);
  const program = source + `
    facet data.rows : Sequence = ${pack(seed)}
    facet data.pool : Sequence = ${pack(pool)}
    facet out.position : Sequence = reconsider(data.rows,data.pool,6,empty_sequence(),12)
    facet out.weight : Sequence = reconsider(data.rows,data.pool,7,empty_sequence(),12)
  }`;
  const { state } = createRealitySession(program).snapshot();
  const bank = { format, seed: structuredClone(seed), pool: structuredClone(pool),
    position: state['out.position'], weight: state['out.weight'] };
  verifyRepairRules(bank);
  return bank;
}
