import { compileRealityToBytecode, decodeBytecode } from './bytecode.mjs';
import { getTokenSourceRange } from './lexer.mjs';
import { parseRealityWithLocations } from './parser.mjs';
import { compileReality } from './compiler.mjs';
import { isDeepStrictEqual } from 'node:util';

// Structural induction for one family of pure sequence folds. Intern terms in
// a shared table so identical expressions share an ID across both programs.
// IDs are local to this comparison. No algebraic identities or numeric
// reassociation are assumed.
class Unsupported extends Error {}
function requireShape(condition, reason) {
  if (!condition) throw new Unsupported(reason);
}
const pathIs = (e, name) => e?.kind === 'PathExpr' && e.path === name;
const callIs = (e, name) => e?.kind === 'CallExpr' && e.name === name;
const primitive = new Set(['choose', 'length', 'sequence_append', 'sequence_get', 'empty_sequence']);
const operators = new Set(['+', '-', '*', '<', '<=', '>', '>=', '==', '!=']);

function summarize(program, entry, intern, target = entry) {
  const functions = new Map(program.reckons.map(f => [f.name, f]));
  const root = functions.get(entry);
  requireShape(root && root.params[0]?.valueType === 'Sequence' && root.params[1]?.valueType === 'Number',
    'expected a sequence and an index as the first two parameters');
  requireShape(root.returnType === 'Sequence' && root.params.every(p => ['Number', 'Sequence'].includes(p.valueType)),
    'unsupported fold signature');
  requireShape(!program.accelerations.length, 'custom execution policies are outside this profile');
  const body = root.expression;
  requireShape(callIs(body, 'choose') && body.args.length === 3, 'missing lazy exit');
  const [guard, base, step] = body.args;
  requireShape(guard.kind === 'BinaryExpr' && guard.operator === '>=' && pathIs(guard.left, root.params[1].name)
    && callIs(guard.right, 'length') && guard.right.args.length === 1 && pathIs(guard.right.args[0], root.params[0].name),
    'exit must test index >= length(input)');

  const slots = root.params.map((_, i) => intern('slot', i));
  const successor = intern('binary', '+', slots[1], intern('number', 1));
  const active = new Set();
  const helpers = new Set();
  let budget = 50000, reads = 0;
  function bind(fn, values) {
    const env = new Map(fn.params.map((p, i) => [p.name, values[i]]));
    requireShape(env.size === fn.params.length && values.length === fn.params.length, 'ambiguous call');
    return env;
  }
  function expand(expr, env, guarded, tail, depth = 0) {
    requireShape(--budget >= 0 && depth < 160, 'symbolic expansion budget');
    const sub = child => expand(child, env, guarded, false, depth + 1);
    if (expr.kind === 'LiteralExpr' && expr.valueType === 'Number' && Number.isFinite(expr.value)) {
      return intern('number', Object.is(expr.value, -0) ? '-0' : expr.value);
    }
    if (expr.kind === 'PathExpr') {
      requireShape(env.has(expr.path), 'external state read');
      return env.get(expr.path);
    }
    if (expr.kind === 'UnaryExpr' && expr.operator === '-') return intern('negate', sub(expr.expression));
    if (expr.kind === 'BinaryExpr' && operators.has(expr.operator)) {
      return intern('binary', expr.operator, sub(expr.left), sub(expr.right));
    }
    requireShape(expr.kind === 'CallExpr', 'unsupported expression');
    const values = expr.args.map(sub);
    if (primitive.has(expr.name)) {
      if (expr.name === 'sequence_get') {
        requireShape(guarded && values[0] === slots[0] && values[1] === slots[1], 'unjustified sequence read');
        reads++;
      }
      return intern('primitive', expr.name, ...values);
    }
    if (expr.name === target) {
      requireShape(guarded && tail && values.length === slots.length, 'non-tail or unguarded recursion');
      requireShape(values[0] === slots[0], 'input sequence changes');
      requireShape(values[1] === successor, 'index does not advance by one');
      return values;
    }
    const fn = functions.get(expr.name);
    requireShape(fn && !active.has(fn.name), 'unsupported call or helper cycle');
    // Do not accidentally inline a declaration shadowed by a runtime builtin.
    requireShape(/^(?:stage[0-9]+|pmc_result[0-9]+|fold_[A-Za-z0-9_]+)$/.test(fn.name), 'unrecognized helper');
    active.add(fn.name);
    helpers.add(fn.name);
    const result = expand(fn.expression, bind(fn, values), guarded, tail, depth + 1);
    active.delete(fn.name);
    return result;
  }

  const env = bind(root, slots);
  const exit = expand(base, env, false, false);
  const next = expand(step, env, true, true);
  requireShape(Array.isArray(next), 'missing recursive step');
  return { signature: root.params.map(p => p.valueType), exit, next, reads, helpers: [...helpers] };
}

// Expose only the supported fold's ordered symbolic terms to the planner.
// The checker still reconstructs both graphs independently after rewriting.
export function sequenceStepGraph(program, entry, target = entry) {
  const terms = [], ids = new Map();
  const summary = summarize(program, entry, (...term) => {
    const key = JSON.stringify(term);
    if (!ids.has(key)) {
      ids.set(key, terms.length);
      terms.push(term);
    }
    return ids.get(key);
  }, target);
  return { ...summary, terms };
}

/**
 * Conditional agreement for the named fold only, never a whole-program claim.
 * A structural mismatch leaves the equivalence question open.
 */
export function checkSequenceRewrite(original, candidate, entry = 'walk') {
  const programs = [original, candidate].map(s => compileReality(s));
  const terms = new Map();
  function intern(...term) {
    const key = JSON.stringify(term);
    if (!terms.has(key)) terms.set(key, terms.size);
    return terms.get(key);
  }
  const report = {
    format: 'rcl.sequence-rewrite.v1', entry, programRoots: programs.map(p => p.programRoot),
    assumptions: [
      'Pure well-typed arguments and total finite primitive operations on both sides',
      'Zero-based safe integer index from zero through the input length',
      'Finite immutable numeric input sequence with safe integer length',
      'Sufficient runtime resources, ignoring stack, depth and allocation limits',
    ],
  };
  let side = 'entry';
  try {
    requireShape(/^(?:walk|fold_[A-Za-z0-9_]+)$/.test(entry), 'unrecognized entry name');
    side = 'original';
    const a = summarize(programs[0], entry, intern);
    side = 'candidate';
    const b = summarize(programs[1], entry, intern);
    side = 'comparison';
    requireShape(isDeepStrictEqual(a.signature, b.signature), 'parameter types differ');
    requireShape(a.exit === b.exit, 'base expressions differ');
    for (let i = 0; i < a.next.length; i++) requireShape(a.next[i] === b.next[i], 'different next argument ' + i);
    return {
      ...report, status: 'conditional-match', rank: 'length(input) - index', decrease: 1,
      equalNextArguments: a.next.length, reads: [a.reads, b.reads], helpers: [a.helpers, b.helpers],
    };
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error;
    return { ...report, status: 'unknown', side, reason: error.message };
  }
}

/**
 * Generate a candidate for direct folds with repeated reads of xs[i].
 * The additional call can cost more than the saved reads. No automatic
 * installation, performance claim or change to default compilation.
 */
export function proposeSequenceRewrite(source, entry = 'walk') {
  const original = checkSequenceRewrite(source, source, entry);
  if (original.status !== 'conditional-match') return { status: 'unknown', reason: original.reason };
  const { ast, locations, tokens } = parseRealityWithLocations(source);
  const root = ast.body.find(n => n.kind === 'ReckonDecl' && n.name === entry);
  const step = root.expression.args[2];
  if (!callIs(step, entry)) return { status: 'unchanged', reason: 'indirect step' };
  const [xs, i] = root.params.map(p => p.name);
  const reads = [];
  function collect(expr) {
    if (callIs(expr, 'sequence_get') && pathIs(expr.args[0], xs) && pathIs(expr.args[1], i)) {
      reads.push(expr);
    } else if (expr.kind === 'CallExpr') expr.args.forEach(collect);
    else if (expr.kind === 'BinaryExpr') { collect(expr.left); collect(expr.right); }
    else if (expr.kind === 'UnaryExpr') collect(expr.expression);
  }
  collect(step);
  if (reads.length < 2) return { status: 'unchanged', reason: 'no repeated direct read' };
  const identifiers = new Set(tokens.map(t => t.value));
  function fresh(prefix) {
    let n = 0;
    while (identifiers.has(prefix + n)) n++;
    return prefix + n;
  }
  const helper = fresh('fold_cached'), value = fresh('fold_item');
  const starts = [0];
  for (let n = 0; n < source.length; n++) if (source[n] === '\n') starts.push(n + 1);
  const offset = pos => starts[pos.line] + pos.character;
  if (!locations.has(step) || reads.some(r => !locations.has(r))) {
    return { status: 'unknown', reason: 'missing source ranges' };
  }
  const { start, end } = locations.get(step);
  const left = offset(start), right = offset(end);
  let body = source.slice(left, right);
  for (const read of reads.reverse()) {
    const range = locations.get(read);
    body = body.slice(0, offset(range.start) - left) + value + body.slice(offset(range.end) - left);
  }
  const params = root.params.map(p => p.name + ' : ' + p.valueType);
  const args = root.params.map(p => p.name);
  const call = helper + '(' + [...args, 'sequence_get(' + xs + ', ' + i + ')'].join(', ') + ')';
  const declaration = 'reckon ' + helper + '(' + [...params, value + ' : Number'].join(', ') + ') -> Sequence = ';
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  const closing = tokens.at(-2);
  const bodyEnd = getTokenSourceRange(closing)?.start;
  if (closing.value !== '}' || !bodyEnd || offset(bodyEnd) < right) return { status: 'unknown', reason: 'missing body range' };
  const candidate = source.slice(0, left) + call + source.slice(right, offset(bodyEnd))
    + nl + declaration + body + nl + source.slice(offset(bodyEnd));
  const check = checkSequenceRewrite(source, candidate, entry);
  if (check.status !== 'conditional-match') return { status: 'unknown', reason: check.reason };
  // Static size is only a selection heuristic. Keep ties and increases out
  // of the review queue even when the induction step matches.
  const size = text => decodeBytecode(compileRealityToBytecode(text)).instructions.length;
  const instructions = { original: size(source), candidate: size(candidate) };
  const recommendation = instructions.candidate < instructions.original ? 'review-candidate' : 'keep-original';
  return { status: 'candidate', source: candidate, replacedReads: reads.length, check, instructions, recommendation };
}

// A delayed fold D carries an outstanding append E = D.exit. At any call
// with arguments A, D(A) must equal the old fold F(commit(A)), where
// commit(A) replaces the last slot with E(A). Compare exact terms in one
// interner, substituting simultaneously (never rewrite inside a replacement).
export function checkDelayedFold(original, candidate, entry, delayed) {
  const before = sequenceStepGraph(compileReality(original), entry);
  const program = compileReality(candidate);
  requireShape(entry !== delayed, 'missing delayed entry');
  const first = sequenceStepGraph(program, entry, delayed);
  const loop = sequenceStepGraph(program, delayed);
  const n = before.signature.length;
  const last = n - 1;
  const table = new Map();
  function intern(term) {
    const key = JSON.stringify(term);
    if (!table.has(key)) table.set(key, table.size);
    return table.get(key);
  }
  const slots = before.signature.map((_, i) => intern(['slot', i]));
  for (const graph of [before, first, loop]) {
    requireShape(isDeepStrictEqual(before.signature, graph.signature), 'delayed signature');
    requireShape(graph.terms.length <= 512, 'delayed graph budget');
  }
  function apply(graph, args) {
    const ids = [];
    for (const term of graph.terms) {
      const cut = term[0] === 'negate' ? 1 : 2;
      ids.push(term[0] === 'slot' ? args[term[1]] :
        intern([...term.slice(0, cut), ...term.slice(cut).map(id => ids[id])]));
    }
    return { exit: ids[graph.exit], next: graph.next.map(id => ids[id]) };
  }
  const commit = args => [...args.slice(0, last), apply(loop, args).exit];
  const claims = [];
  for (const [phase, graph, input] of [['prime', first, slots], ['resume', loop, commit(slots)]]) {
    const expected = apply(before, input);
    const actual = apply(graph, slots);
    requireShape(expected.exit === actual.exit, phase + ' exit');
    claims.push(phase + '-exit');
    const next = commit(actual.next);
    for (let i = 0; i < n; i++) {
      requireShape(expected.next[i] === next[i], phase + ' next ' + i);
      claims.push(phase + '-next-' + i);
    }
  }
  return claims;
}
