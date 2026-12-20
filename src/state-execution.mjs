import fs from 'node:fs';
import { createRealitySession } from './runtime.mjs';

const rules = fs.readFileSync(new URL('./state-execution.rcl', import.meta.url), 'utf8');
const seq = items => items.reduce((s, x) => 'sequence_append(' + s + ',' + x + ')', 'empty_sequence()');
const check = (ok, msg) => { if (!ok) throw new RangeError(msg); };

// Each normalized row is [column ordinal, predicate ID, increment kind, carry flag].
// Operations outside the grammar are absent from rows and remain scalar.
export function planStateExecution({ columns, rows, independent = 1, available = 1 }) {
  check(Number.isInteger(columns) && columns >= 1 && columns <= 512, 'invalid column count');
  check([independent, available].every(n => Number.isInteger(n) && n > 0 && n <= 64), 'invalid worker budget');
  check(Array.isArray(rows) && rows.length <= columns, 'invalid rows');
  const groups = new Map(), byId = new Map();
  for (const row of rows) {
    check(Array.isArray(row) && row.length === 4 && row.every(Number.isInteger), 'invalid row');
    const [id, predicate, term, carry] = row;
    check(id >= 0 && id < columns && !byId.has(id) && predicate >= 0 && predicate < 512
      && [0, 1, 2].includes(term) && [0, 1].includes(carry), 'invalid column');
    byId.set(id, row);
    if (!groups.has(predicate)) groups.set(predicate, []);
    groups.get(predicate).push(id, term, carry);
  }
  const eligible = [...groups.values()].filter(g => g.length === 18);
  check(eligible.length <= 32, 'group budget');
  const script = rules.trimEnd().slice(0, -1) + `
    facet state.groups : Sequence = generate(${seq(eligible.map(seq))}, 0, empty_sequence())
    facet state.indexed : Truth = use_index(${columns}, length(state.groups))
    facet state.workers : Number = fanout(${independent}, ${available})
  }`;
  const { state } = createRealitySession(script).snapshot();
  const batches = state['state.groups'];
  const moved = new Set();
  for (const batch of batches) {
    check(batch.length === 6, 'incomplete batch');
    const predicate = byId.get(batch[0])?.[1];
    for (const [lane, id] of batch.entries()) {
      const row = byId.get(id);
      check(row && row[1] === predicate && row[2] * 2 + row[3] === lane && !moved.has(id), 'invalid schedule');
      moved.add(id);
    }
  }
  return { batches, indexed: state['state.indexed'], workers: state['state.workers'] };
}
