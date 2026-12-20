import fs from 'node:fs';
import { createRealitySession } from './runtime.mjs';

const rules = fs.readFileSync(new URL('./trace-layout.rcl', import.meta.url), 'utf8');
const valid = (ok, reason) => { if (!ok) throw new RangeError(reason); };
const seq = xs => xs.reduce((s, x) => 'sequence_append(' + s + ',' + x + ')', 'empty_sequence()');

// Value 0 is the external input. Operation i produces value i+1, after
// reading its operands. The final row contains the ordered return values.
export function compileTraceLayout(rows, calls = 0, distinct = 0) {
  valid(Array.isArray(rows) && rows.length >= 2 && rows.length <= 13, 'expected 1 to 12 steps and returns');
  for (const [i, row] of rows.entries()) {
    valid(Array.isArray(row) && row.length >= 1 && row.length <= 4, 'invalid arity');
    for (const id of row) valid(Number.isInteger(id) && id >= 0 && id <= i, 'invalid dependency');
  }
  valid(Number.isSafeInteger(calls) && Number.isSafeInteger(distinct) && distinct >= 0
    && distinct <= calls && calls <= 1e9, 'invalid reuse counts');
  const script = rules.trimEnd().slice(0, -1) + `
    facet trace.capacity : Number = capacity(${calls}, ${distinct})
    facet trace.rows : Sequence = ${seq(rows.map(seq))}
    facet trace.ends : Sequence = lifetimes(trace.rows, 0, empty_sequence())
    facet trace.slots : Sequence = assign(trace.ends, empty_sequence())
    facet trace.reads : Sequence = emit(trace.rows, trace.slots, 0, empty_sequence())
  }`;
  const { state } = createRealitySession(script).snapshot();
  const layout = { capacity: state['trace.capacity'], slots: state['trace.slots'], reads: state['trace.reads'] };
  // Simulate with distinct symbolic values even when observed data coincide.
  const cells = [0];
  valid(layout.slots.length === rows.length && layout.slots[0] === 0, 'invalid writes');
  valid(layout.reads.length === rows.length, 'invalid program');
  for (const [i, row] of rows.entries()) {
    const args = layout.reads[i];
    valid(args.length === row.length, 'invalid arguments');
    for (const [j, id] of row.entries()) valid(cells[args[j]] === id, 'overwritten input');
    if (i + 1 < rows.length) {
      const dst = layout.slots[i + 1];
      valid(Number.isInteger(dst) && dst >= 0 && dst <= cells.length, 'invalid cell');
      cells[dst] = i + 1;
    }
  }
  return layout;
}
