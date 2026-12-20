import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createRealitySession } from './runtime.mjs';

const rules = fs.readFileSync(new URL('./goal-synthesis.rcl', import.meta.url), 'utf8').trim().slice(0, -1);
const seq = items => items.reduce((s, x) => 'sequence_append(' + s + ',' + x + ')', 'empty_sequence()');
const solve = (name, type, expr) => createRealitySession(rules +
  ' facet state.' + name + ' : ' + type + ' = ' + expr + ' }').snapshot().state['state.' + name];
const need = (ok, why) => { if (!ok) throw new RangeError(why); };

// Terms [sign, observable, order] denote sign * inclusive_sum^order(observable).
// H/L include zero. X with no envelope has a unique representation: x with an outer order.
function bounds(goals) {
  need(Array.isArray(goals) && goals.length > 0 && goals.length <= 8, 'output budget');
  let size = 1;
  for (const terms of goals) {
    need(Array.isArray(terms) && terms.length > 0 && terms.length <= 4 && terms[0]?.[0] === 1, 'ordered goal');
    const seen = new Set();
    for (const term of terms) {
      need(Array.isArray(term) && term.length === 3, 'term');
      const [sign, atom, d] = term;
      need((sign === 1 || sign === -1) && typeof atom === 'string' && /^(?:x|[HL]S{0,3}x)$/.test(atom)
        && Number.isInteger(d) && d >= 0 && d <= 3 && !seen.has(atom + d), 'invalid or repeated moment');
      seen.add(atom + d);
    }
    // Count derivations without constructing any programs. Distinct leaves make
    // every split identifiable from the number of leaves in the left operand.
    function count(lo, hi, d) {
      let n = terms.slice(lo, hi).every(t => t[2] > d) ? count(lo, hi, d + 1) : Number(hi === lo + 1);
      for (let k = lo + 1; k < hi; k++) n += count(lo, k, d) * count(k, hi, d);
      return n;
    }
    size *= count(0, terms.length, 0);
    need(size <= 64, 'candidate budget');
  }
  return size;
}

// Independent inverse parser. Push outer sums and signs down to every leaf,
// checking the exact ordered goal and the normalized sign at each split.
function lower(goals, encoding, visits) {
  need(typeof encoding === 'string' && encoding.length <= 300, 'encoding');
  const programs = encoding.split('|'), ids = new Map([['x', 0]]), nodes = [];
  need(programs.length === goals.length, 'arity');
  function intern(key, op, args) {
    if (!ids.has(key)) {
      ids.set(key, ids.size);
      nodes.push([op, ...args]);
    }
    visits?.push(ids.get(key));
    return ids.get(key);
  }
  const outputs = programs.map((p, i) => {
    let pos = 0, leaf = 0;
    function read(d, sign) {
      const at = pos, op = p[pos++], term = goals[i][leaf];
      need(term && term[0] === sign && term[2] >= d, 'goal mismatch');
      if (op === 'S') return internAfter(op, [read(d + 1, sign)]);
      if (op === '+' || op === '-') return internAfter(op, [read(d, sign), read(d, op === '+' ? sign : -sign)]);
      const atom = term[1];
      need(d === term[2] && p.startsWith(atom, at), 'observable mismatch');
      pos = at + atom.length;
      leaf++;
      let id = 0;
      for (let j = atom.length - 2; j >= 0; j--) id = intern(atom.slice(j), atom[j], [id]);
      return id;
      function internAfter(kind, args) { return intern(p.slice(at, pos), kind, args); }
    }
    const root = read(0, 1);
    need(pos === p.length && leaf === goals[i].length, 'incomplete goal');
    return root;
  });
  return { nodes, outputs };
}

function inspect(goals, candidates, count, paths) {
  need(Array.isArray(candidates) && candidates.length === count && new Set(candidates).size === count, 'incomplete family');
  return candidates.map(code => {
    const visits = [];
    paths?.push(visits);
    return lower(goals, code, visits);
  });
}

export function synthesizeGoals(goals) {
  const count = bounds(goals);
  const data = seq(goals.map(g => seq(g.map(([s, a, d]) => seq([s, JSON.stringify(a), d])))));
  const candidates = solve('family', 'Sequence', 'joint(' + data + ',0,sequence_append(empty_sequence(),""))');
  const paths = [], dags = inspect(goals, candidates, count, paths);
  // Upper bound: 32 leaves * (4 observable ops + 3 sums) + 24 joins.
  const script = rules + ' facet state.scores : Sequence = score_all(' + seq(paths.map(seq)) +
    ',0,empty_sequence()) facet state.winner : Number = best(state.scores,1,0) }';
  const { state } = createRealitySession(script).snapshot();
  const winner = state['state.winner'], costs = state['state.scores'].map(n => 248 - n);
  need(isDeepStrictEqual(costs, dags.map(dag => dag.nodes.length))
    && winner === costs.indexOf(Math.min(...costs)), 'nonminimal winner');
  return { candidates, costs, winner, ...dags[winner] };
}

export function verifyGoalPlan(goals, plan) {
  const dags = inspect(goals, plan.candidates, bounds(goals));
  const costs = dags.map(dag => dag.nodes.length);
  const winner = costs.indexOf(Math.min(...costs));
  need(isDeepStrictEqual(plan, { candidates: plan.candidates, costs, winner, ...dags[winner] }), 'certificate mismatch');
  return true;
}
