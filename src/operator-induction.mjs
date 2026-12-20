import fs from 'node:fs';
import { createRealitySession } from './runtime.mjs';
import { isDeepStrictEqual } from 'node:util';

const source = name => fs.readFileSync(new URL('./operator-' + name + '.rcl', import.meta.url), 'utf8').trim().slice(0, -1);
const induction = source('induction'), search = source('search');
const pack = a => Array.isArray(a)
  ? a.reduce((s, x) => 'sequence_append(' + s + ',' + pack(x) + ')', 'empty_sequence()') : String(a);
const run = (base, body) => createRealitySession(base + body + '\n}').snapshot().state;
const need = (ok, msg) => { if (!ok) throw new RangeError(msg); };
const symbols = ['s', 'x', 0, 1], ops = [null, '+', '-', '*'];

function samples(pairs) {
  need(Array.isArray(pairs) && pairs.length >= 2 && pairs.length <= 10, 'sample count');
  const seen = new Set(), rows = [];
  for (const pair of pairs) {
    need(Array.isArray(pair) && pair.length === 2, 'pair');
    const [x, y] = pair;
    need(Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.length > 0 && x.length <= 24
      && [...x, ...y].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 1000000), 'sample bounds');
    need(!seen.has(String(x)), 'repeated input');
    seen.add(String(x));
    for (let j = 0; j < x.length; j++) rows.push([j ? y[j - 1] : 0, x[j], 0, 1, y[j]]);
  }
  need(rows.length <= 64, 'observation budget');
  return rows;
}

function expression(terms, rule) {
  const term = i => {
    const [op, a, b] = terms[i];
    need(ops[op] !== undefined && symbols[a] !== undefined && symbols[b] !== undefined, 'bad arithmetic');
    return op === 0 ? symbols[a] : [ops[op], symbols[a], symbols[b]];
  };
  if (rule.length === 1) return term(rule[0]);
  need(rule.length === 4 && symbols[rule[0]] !== undefined && symbols[rule[1]] !== undefined, 'no consistent operator');
  return ['if', ['>', symbols[rule[0]], symbols[rule[1]]], term(rule[2]), term(rule[3])];
}

function evalTerm(t, s, x) {
  if (!Array.isArray(t)) return t === 's' ? s : t === 'x' ? x : t;
  const [op, a, b, c] = t;
  if (op === 'if') return evalTerm(evalTerm(a, s, x) ? b : c, s, x);
  const l = evalTerm(a, s, x), r = evalTerm(b, s, x);
  if (op === '>') return l > r;
  const y = op === '+' ? l + r : op === '-' ? l - r : l * r;
  need(Number.isSafeInteger(y), 'inexact candidate');
  return y === 0 ? 0 : y;
}

function scan(xs, expr, backward = false) {
  let state = 0;
  return xs.map(x => {
    const y = evalTerm(expr, state, x);
    // Inverting a transition consumes the previous observed OUTPUT as state.
    state = backward ? x : y;
    return y;
  });
}

// Exact affine composition over integer streams. A fit on the reversed
// observations alone does not establish an inverse.
function affine(expr) {
  if (Array.isArray(expr) && !['+', '-'].includes(expr[0])) return null;
  const c = evalTerm(expr, 0, 0);
  return [evalTerm(expr, 1, 0) - c, evalTerm(expr, 0, 1) - c, c];
}
function inverseOf(expr, reversed) {
  const f = affine(expr), g = affine(reversed);
  return f && g && g[0] + g[1] * f[0] === 0 && g[1] * f[1] === 1 && g[1] * f[2] + g[2] === 0;
}

function discover(probes) {
  need(Array.isArray(probes) && probes.length > 0 && probes.length <= 5, 'probe count');
  const state = run(induction, `
    facet out.terms : Sequence = grow(0,0,0,empty_sequence())
    facet out.fit : Sequence = learn(${pack(Array.from(probes, samples))},out.terms,0,empty_sequence())`);
  const terms = state['out.terms'], fits = state['out.fit'], seed = fits.map(r => r[0]);
  const rules = fits.map(([rule, id], i) => {
    const body = expression(terms, rule);
    for (const [x, y] of probes[i]) need(isDeepStrictEqual(scan(x, body), y), 'probe replay');
    const reverse = id >= 0 ? expression(terms, [id]) : null;
    return { body, inverse: reverse !== null && inverseOf(body, reverse) ? reverse : null };
  });
  return { rules, seed, terms };
}

function extend({ rules, seed, terms }) {
  const proposals = run(induction, `
    facet out.terms : Sequence = grow(0,0,0,empty_sequence())
    facet out.more : Sequence = expand(out.terms,${pack(seed)},0,empty_sequence())`)['out.more'];
  for (const proposal of proposals) {
    const body = expression(terms, proposal);
    if (!rules.some(r => isDeepStrictEqual(r.body, body))) rules.push({ body, inverse: null });
  }
  need(rules.length <= 12, 'operator budget');
}

function frontier(rules, backward, depth) {
  const ids = rules.flatMap((r, i) => !backward || r.inverse !== null ? [i] : []);
  let size = 1;
  for (let i = 0; i < depth; i++) size = size * ids.length + 1;
  need(size <= 160, 'frontier budget');
  const paths = run(search, ' facet out.paths : Sequence = paths_for(' + pack(ids) + ',' + depth + ')')['out.paths'];
  need(paths.length === size && new Set(paths.map(String)).size === size, 'incomplete frontier');
  for (const p of paths) need(p.length <= depth && p.every(i => ids.includes(i)), 'invalid path');
  return paths;
}

function solve(pairs, rules, left, right) {
  samples(pairs);
  const labels = new Map();
  function signature(path, side) {
    const values = pairs.map(pair => path.reduce((xs, id) =>
      scan(xs, side ? rules[id].inverse : rules[id].body, side === 1), pair[side]));
    const key = JSON.stringify(values);
    if (!labels.has(key)) labels.set(key, labels.size);
    return labels.get(key);
  }
  const xs = left.map(p => signature(p, 0)), ys = right.map(p => signature(p, 1));
  const match = run(search, ' facet out.hit : Sequence = meet(' +
    [left, right, xs, ys].map(pack).join(',') + ',0,0,empty_sequence())')['out.hit'];
  let minimum = Infinity;
  for (let a = 0; a < xs.length; a++) for (let b = 0; b < ys.length; b++)
    if (xs[a] === ys[b]) minimum = Math.min(minimum, left[a].length + right[b].length);
  if (minimum === Infinity) {
    need(match.length === 0, 'spurious meet');
    return null;
  }
  const [i, j] = match;
  need(match.length === 2 && xs[i] === ys[j], 'missing meet');
  const path = [...left[i], ...right[j].slice().reverse()];
  need(path.length === minimum, 'nonminimal composition');
  for (const [x, y] of pairs)
    need(isDeepStrictEqual(path.reduce((v, n) => scan(v, rules[n].body), x), y), 'goal replay');
  const layouts = path.length ? run(search, ' facet out.cuts : Sequence = layouts(' +
    path.length + ',1,empty_sequence(),empty_sequence())')['out.cuts'] : [[]];
  need(layouts.length === 2 ** Math.max(0, path.length - 1)
    && new Set(layouts.map(String)).size === layouts.length, 'incomplete layouts');
  for (const cuts of layouts) {
    need((cuts.at(-1) ?? 0) === path.length && cuts.every((n, k) =>
      Number.isInteger(n) && n > (cuts[k - 1] ?? 0)), 'invalid cut');
  }
  return { path, split: left[i].length, layouts };
}

// No rule names, target names, expected chains or validation inputs cross this interface.
export function induceOperatorSpace(probes, goals, { expand = true } = {}) {
  need(typeof expand === 'boolean' && Array.isArray(goals) && goals.length > 0 && goals.length <= 10, 'goal count');
  const inventory = discover(probes);
  const { rules } = inventory;
  function attempt() {
    const left = frontier(rules, false, 2), right = frontier(rules, true, 3);
    need(left.length * right.length <= 640, 'join budget');
    return { frontier: [left.length, right.length],
      solutions: Array.from(goals, pairs => solve(pairs, rules, left, right)) };
  }
  const fixed = attempt();
  const status = fixed.solutions.map(s => Number(s !== null));
  const requested = run(search, ' facet out.grow : Truth = missing(' + pack(status) + ',0)')['out.grow'];
  if (requested && expand) extend(inventory);
  const result = rules.length > probes.length ? attempt() : fixed;
  const used = result.solutions.flatMap(s => s?.path ?? []);
  const retained = run(search, ' facet out.live : Sequence = retain(' + pack(used) + ',' +
    rules.length + ',0,empty_sequence())')['out.live'];
  need(isDeepStrictEqual(retained, [...new Set(used)].sort((a,b) => a - b)), 'invalid vocabulary');
  return { seeds: probes.length, rules, requested, retained, ...result };
}
