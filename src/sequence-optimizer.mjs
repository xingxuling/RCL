import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { compileReality } from './compiler.mjs';
import { compileRealityToBytecode, decodeBytecode } from './bytecode.mjs';
import { parseRealityWithLocations } from './parser.mjs';
import { getTokenSourceRange } from './lexer.mjs';
import { createRealitySession, runReality } from './runtime.mjs';
import { runRealityNative } from './native-vm.mjs';
import { validateSessionProgram } from './session-contract.mjs';
import { checkSessionRewrite } from './session-rewrite-check.mjs';
import { checkSequenceRewrite, sequenceStepGraph, checkDelayedFold } from './sequence-rewrite.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const quote = JSON.stringify;
const policy = () => fs.readFileSync(new URL('./sequence-policy.rcl', import.meta.url), 'utf8');
const requireCheck = (condition, message) => { if (!condition) throw new Error(message); };

// All interpolated values are integer facts or quoted, compiler-derived tokens.
// The target program is never installed in the planning session.
function evaluate(rules, fields) {
  const source = rules.trimEnd().slice(0, -1) + '\n' + fields.join('\n') + '\n}';
  return createRealitySession(source).snapshot().state;
}

function analyze(graph) {
  const { terms, next, signature } = graph;
  requireCheck(terms.length <= 256 && signature.length <= 24, 'graph budget');
  const nodes = [];
  for (const [id, term] of terms.entries()) {
    const [kind, op] = term;
    const children = kind === 'slot' || kind === 'number' ? [] : term.slice(kind === 'negate' ? 1 : 2);
    const read = kind === 'primitive' && op === 'sequence_get';
    let type = 'Number';
    if (kind === 'slot') type = signature[op];
    if (kind === 'number') requireCheck(Number.isSafeInteger(op), 'unsupported literal');
    if (kind === 'binary' && !['+', '-', '*'].includes(op)) type = 'Truth';
    if (op === 'choose') type = nodes[children[1]].type;
    if (op === 'sequence_append' || op === 'empty_sequence') type = 'Sequence';
    const work = children.reduce((n, child) => n + nodes[child].work, 1);
    requireCheck(work <= 4096, 'expansion budget');
    nodes.push({ id, kind, op, children, work, read, type, refs: 0, strict: false });
  }
  // Count edges in the reachable DAG. A branch-only expression must never
  // move out of a lazy choose. A strict occurrence dominates all other uses.
  for (const id of next) { nodes[id].refs++; nodes[id].strict = true; }
  for (let id = nodes.length - 1; id >= 0; id--) {
    const node = nodes[id];
    if (!node.refs) continue;
    node.children.forEach((child, index) => {
      nodes[child].refs++;
      if (node.strict && (node.op !== 'choose' || index === 0)) nodes[child].strict = true;
    });
  }
  return nodes;
}

function discover(rules, program, graph, nodes) {
  const fields = ['facet policy.route : Number = route(' + program.rules.length + ',' + program.facets.length + ')'];
  const eligible = nodes.filter(n => n.strict && n.type === 'Number' && n.children.length);
  requireCheck(eligible.length <= 64, 'search budget');
  let rows = 'empty_sequence()';
  for (const n of eligible) {
    const facts = [n.id, n.refs, n.work, Number(n.read), Number(graph.next.includes(n.id))];
    rows = 'fact(' + rows + ',' + facts.join(',') + ')';
  }
  fields.push('facet policy.plans : Sequence = plans(' + rows + ',0,empty_sequence())');
  fields.push('facet claim.goals : Sequence = goals(' + graph.next.length + ',0,empty_sequence())');
  const decisions = evaluate(rules, fields);
  const plans = new Map();
  for (const [mode, ids] of decisions['policy.plans'].entries()) {
    if (!plans.has(quote(ids))) plans.set(quote(ids), { mode, ids });
  }
  return { route: decisions['policy.route'], outputs: decisions['policy.plans'][2], plans: [...plans.values()],
    goals: decisions['claim.goals'] };
}

// Group independent bindings into a single function. Pass only live values
// across each cut. The RCL policy emits calls, expressions and declarations.
function synthesize(rules, source, entry, graph, nodes, ids, shift) {
  const { ast, locations, tokens } = parseRealityWithLocations(source);
  const root = ast.body.find(n => n.kind === 'ReckonDecl' && n.name === entry);
  const reserved = new Set(tokens.map(t => t.value));
  let prefix = 'fold_stage';
  while (ids.some((_, i) => reserved.has(prefix + i))) prefix += '_';
  const level = [], selected = new Set(ids);
  for (const n of nodes) level[n.id] = Math.max(0, ...n.children.map(id => level[id])) + Number(selected.has(n.id));
  const layers = Math.max(...level);
  requireCheck(layers <= 12, 'stage budget');
  const fields = [];
  const name = id => 'emit_ref(' + id + ')';
  const join = args => args.length ? args.join(' + ", " + ') : '""';
  const invoke = (fn, args) => 'emit_call(' + quote(fn) + ', ' + join(args) + ')';
  const helpers = [];
  let body;
  let pass;
  let remaining = 4096;
  for (let layer = layers; layer >= 0; layer--) {
    const live = new Set();
    function render(id, resume = false) {
      requireCheck(--remaining >= 0, 'render budget');
      const n = nodes[id];
      if (n.kind === 'slot' || (selected.has(id) && level[id] <= layer)) {
        if (resume && n.kind === 'slot' && n.op === graph.signature.length - 1) return quote(shift.pending);
        live.add(id);
        return layer ? name(id) : quote(root.params[n.op].name);
      }
      if (n.kind === 'number') return quote(String(n.op));
      const args = n.children.map(child => render(child, resume));
      if (n.kind === 'binary') return 'emit_pair(' + quote(n.op) + ',' + args.join(',') + ')';
      if (n.kind === 'negate') return '("(-" + ' + args[0] + ' + ")")';
      return invoke(n.op, args);
    }
    const call = resume => invoke(layer === layers ? (shift?.name ?? entry) : prefix + layer,
      (layer === layers ? graph.next : pass).map(id => render(id, resume)));
    body = call(false);
    if (!layer && shift) fields.push('facet code.resume : Text = ' + call(true));
    if (layer) {
      pass = [...live];
      const params = pass.map(id => name(id) + ' + " : ' + nodes[id].type + '"');
      helpers.push('facet code.stage' + layer + ' : Text = emit_stage(' + quote(prefix + (layer - 1))
        + ',' + join(params) + ',' + body + ')');
    }
  }
  fields.push('facet code.body : Text = ' + body, ...helpers);
  const emitted = evaluate(rules, fields);
  const span = locations.get(root.expression.args[2]);
  const end = getTokenSourceRange(tokens.at(-2))?.start;
  requireCheck(span && end && tokens.at(-2).value === '}', 'missing ranges');
  const lines = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lines.push(i + 1);
  const offset = pos => lines[pos.line] + pos.character;
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  const declarations = Array.from({ length: layers }, (_, i) => emitted['code.stage' + (i + 1)]);
  if (shift) {
    const params = root.params.map(p => p.name + ' : ' + p.valueType).join(', ');
    const guard = root.params[1].name + ' >= length(' + root.params[0].name + ')';
    const args = [shift.name, params, guard, shift.pending, emitted['code.resume']];
    declarations.push(evaluate(shift.rules, ['facet code.loop : Text = delayed_loop('
      + args.map(x => quote(x)).join(',') + ')'])['code.loop']);
  }
  const result = source.slice(0, offset(span.start)) + emitted['code.body'] + source.slice(offset(span.end), offset(end))
    + (declarations.length ? nl + declarations.join(nl) + nl : '') + source.slice(offset(end));
  requireCheck(result.length <= source.length + 65536, 'output budget');
  return result;
}

function compileCost(source) {
  const bytes = compileRealityToBytecode(source);
  return { bytecode: digest(bytes), size: decodeBytecode(bytes).instructions.length };
}

async function replay(source) {
  const expected = await runReality(source, { stateRootAlgorithm: 'rcl.semantic-state-root.v2' });
  const actual = await runRealityNative(source, { stateRootAlgorithm: 'rcl.semantic-state-root.v2' });
  requireCheck(same(structuredClone(expected.state), structuredClone(actual.state)), 'VM disagreement');
  requireCheck(Number.isSafeInteger(actual.metrics.instructions), 'missing instruction count');
  return { state: actual.state, steps: actual.metrics.instructions, stateRoot: actual.stateRoot };
}

function context(source, entry) {
  const program = validateSessionProgram(compileReality(source));
  requireCheck(!program.directives.length && !program.hosts.length, 'unsupported effects or directives');
  const induction = checkSequenceRewrite(source, source, entry);
  requireCheck(induction.status === 'conditional-match', induction.reason);
  const graph = sequenceStepGraph(program, entry);
  const nodes = analyze(graph);
  const rules = policy();
  const decision = discover(rules, program, graph, nodes);
  requireCheck(decision.route === 1 || decision.route === 2, 'no execution evidence');
  requireCheck(decision.route === (program.rules.length ? 2 : 1), 'invalid verification route');
  return { graph, nodes, rules, ...decision };
}

// A compact, replayable witness for each induction hypothesis. Hashes bind
// the normalized ordered terms. They supplement the exact structural check.
function witnesses(graph) {
  const roots = [];
  for (const term of graph.terms) {
    const first = term[0] === 'negate' ? 1 : 2;
    roots.push(digest(quote([...term.slice(0, first), ...term.slice(first).map(id => roots[id])])));
  }
  return [graph.exit, ...graph.next].map(id => roots[id]);
}

function obligations(ctx, candidate, entry) {
  const before = witnesses(ctx.graph);
  const after = witnesses(sequenceStepGraph(compileReality(candidate), entry));
  const names = ['same-exit', ...ctx.goals];
  const checks = evaluate(ctx.rules, names.map((_, i) =>
    'facet proof.test' + i + ' : Truth = obligation(' + quote(before[i]) + ',' + quote(after[i]) + ')'));
  return names.map((goal, i) => {
    requireCheck(checks['proof.test' + i] === true, 'undischarged ' + goal);
    return { goal, term: before[i] };
  });
}

const rotationPolicy = () => fs.readFileSync(new URL('./sequence-rotation.rcl', import.meta.url), 'utf8');

// Find a formula for the pending output using only the next numeric state
// and the untouched accumulator. An empty expression means no such cover.
function inferRotation(source, entry, ctx) {
  const { graph, nodes } = ctx;
  const last = graph.signature.length - 1;
  requireCheck(last >= 3 && graph.exit === last && graph.signature[last] === 'Sequence'
    && graph.signature.slice(2, last).every(t => t === 'Number'), 'expected numeric recurrence');
  const { ast, tokens } = parseRealityWithLocations(source);
  const params = ast.body.find(d => d.kind === 'ReckonDecl' && d.name === entry).params;
  const rules = rotationPolicy();
  const seq = xs => xs.reduce((s, x) => 'sequence_append(' + s + ',' + quote(x) + ')', 'empty_sequence()');
  const keys = graph.next.slice(2, last);
  const names = params.slice(2, last).map(p => p.name);
  const fields = ['facet rot.keys : Sequence = ' + seq(keys), 'facet rot.names : Sequence = ' + seq(names),
    'facet rot.claims : Sequence = claims(' + params.length + ')'];
  const ref = i => 'rot.n' + i;
  for (const n of nodes) {
    let expression = '""';
    if (n.kind === 'slot' && n.op === last) expression = quote(params[last].name);
    if (n.kind === 'number') expression = quote(String(n.op));
    const args = 'rot.keys,rot.names,' + n.id + ',';
    if (n.kind === 'binary' || n.op === 'sequence_append') {
      expression = 'rotate(' + args + quote(n.op) + ',' + n.children.map(ref).join(',') + ')';
    } else if (keys.includes(n.id)) {
      expression = 'lookup(rot.keys,rot.names,0,' + n.id + ',' + expression + ')';
    }
    fields.push('facet ' + ref(n.id) + ' : Text = ' + expression);
  }
  const result = evaluate(rules, fields);
  const pending = result[ref(graph.next[last])];
  requireCheck(pending && pending !== params[last].name && pending.length <= 8192, 'uncovered output');
  let name = 'fold_pending';
  const reserved = new Set(tokens.map(t => t.value));
  while (reserved.has(name)) name += '_';
  const reduced = { ...graph, next: [...graph.next.slice(0, last), last] };
  const reducedNodes = analyze(reduced);
  const plans = discover(ctx.rules, compileReality(source), reduced, reducedNodes);
  const ids = plans.outputs;
  return { mode: 'rotate', ids, shift: { name, pending, rules, claims: result['rot.claims'] },
    graph: reduced, nodes: reducedNodes };
}

async function certify(source, entry, ctx, plan, originalReplay) {
  const { shift } = plan;
  const candidate = synthesize(ctx.rules, source, entry, plan.graph ?? ctx.graph, plan.nodes ?? ctx.nodes, plan.ids, shift);
  const induction = checkSequenceRewrite(source, shift ? source : candidate, entry);
  requireCheck(induction.status === 'conditional-match', induction.reason);
  requireCheck(induction.equalNextArguments === ctx.goals.length, 'incomplete induction');
  const claims = shift ? checkDelayedFold(source, candidate, entry, shift.name) : obligations(ctx, candidate, entry);
  if (shift) requireCheck(same(claims, shift.claims), 'delayed obligations differ');
  const compiled = compileCost(candidate);
  let evidence;
  if (ctx.route === 2) {
    const session = await checkSessionRewrite(source, candidate, { derive: true });
    requireCheck(session.matched, 'session mismatch');
    evidence = { kind: 'derived-sessions', session, steps: compiled.size };
  } else {
    const baseline = originalReplay ?? await replay(source);
    const result = await replay(candidate);
    requireCheck(same(baseline.state, result.state) && baseline.stateRoot === result.stateRoot, 'result mismatch');
    evidence = { kind: 'native-replay', steps: result.steps, stateRoot: result.stateRoot };
  }
  const certificate = {
    format: 'rcl.sequence-certificate.v1', entry, mode: plan.mode, bindings: plan.ids,
    original: digest(source), candidate: digest(candidate), policy: digest(ctx.rules),
    claims,
    ...(shift ? { rotation: { pending: shift.pending, name: shift.name, policy: digest(shift.rules) },
      assumptions: induction.assumptions, rank: induction.rank } : { induction }),
    ...compiled, evidence,
  };
  return { source: candidate, certificate };
}

// Reconstruct the proposed source and all evidence. A submitted status,
// binding list or cost is never sufficient on its own.
export async function verifySequenceOptimization(original, artifact) {
  const cert = artifact?.certificate;
  if (!cert || artifact.status !== 'proposed' || typeof artifact.source !== 'string' || typeof cert.entry !== 'string'
    || cert.original !== digest(original) || cert.candidate !== digest(artifact.source)) return false;
  let ctx;
  try { ctx = context(original, cert.entry); }
  catch { return false; }
  let plan = ctx.plans.find(p => p.mode === cert.mode);
  if (cert.mode === 'rotate') {
    try { plan = inferRotation(original, cert.entry, ctx); }
    catch { return false; }
  }
  if (!plan) return false;
  const rebuilt = await certify(original, cert.entry, ctx, plan);
  return rebuilt.source === artifact.source && same(rebuilt.certificate, cert);
}

/** Trusted, opt-in, bounded search. Default compilation never calls this. */
export async function optimizeSequence(source, entry = 'walk', { rotate = false } = {}) {
  if (typeof source !== 'string' || typeof entry !== 'string') throw new TypeError('Expected source and entry strings');
  const fallback = { status: 'unchanged', source, trials: [] };
  let ctx;
  try { ctx = context(source, entry); }
  catch (error) { return { ...fallback, reason: error.message }; }
  const baseline = compileCost(source);
  const execution = ctx.route === 1 ? await replay(source) : null;
  baseline.steps = execution?.steps ?? baseline.size;
  const trials = [], seen = new Set([digest(source)]);
  let best = baseline, winner;
  if (rotate) {
    try { ctx.plans.unshift(inferRotation(source, entry, ctx)); }
    catch (error) { trials.push({ mode: 'rotate', status: 'skipped', reason: error.message }); }
  }
  for (const plan of ctx.plans) {
    try {
      const artifact = await certify(source, entry, ctx, plan, execution);
      const { candidate, evidence, size } = artifact.certificate;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const steps = evidence.steps;
      const decision = evaluate(ctx.rules, ['facet policy.keep : Number = prefer('
        + [best.steps, best.size, steps, size].join(',') + ')']);
      if (decision['policy.keep'] === 1) {
        best = { steps, size };
        winner = artifact;
      }
      trials.push({ mode: plan.mode, bindings: plan.ids, steps, size, status: 'checked' });
      if (rotate === 'first' && plan.shift && winner) break;
    } catch (error) {
      trials.push({ mode: plan.mode, status: 'skipped', reason: error.message });
    }
  }
  const stats = { metric: execution ? 'replayed-instructions' : 'static-instructions', baseline, trials };
  if (!winner) return { ...fallback, ...stats, reason: 'no checked improvement' };
  return { status: 'proposed', ...winner, ...stats };
}

// Calibration reports are local performance hints. Only a reconstructed,
// verified candidate may cross the cache boundary.
export async function planSequenceRun(source, { profiles, runs, fresh = false }) {
  if (typeof source !== 'string' || typeof profiles !== 'string' || !Number.isSafeInteger(runs) || runs < 1
    || typeof fresh !== 'boolean') throw new TypeError('Expected source, profile directory and positive run count');
  const unchanged = reason => ({ status: 'unchanged', source, reason });
  const key = digest(source);
  try {
    const data = JSON.parse(fs.readFileSync(path.join(profiles, key + '.json'), 'utf8'));
    if (data.format !== 'rcl.sequence-profile.v1' || data.original !== key
      || data.artifact?.certificate?.original !== key || data.artifact.certificate.entry !== 'walk'
      || data.artifact.certificate.evidence.kind !== 'native-replay') return unchanged('profile mismatch');
    const vm = fs.readFileSync(new URL('../native/rclvm.dll', import.meta.url));
    if (data.vm !== digest(vm)) return unchanged('VM changed');
    const { baselineNs, selectedNs, verifyNs, searchNs, wins, rounds } = data;
    const cost = verifyNs + (fresh ? searchNs : 0);
    if (![baselineNs, selectedNs, verifyNs, searchNs, rounds, cost, runs * Math.abs(baselineNs - selectedNs)]
      .every(x => Number.isSafeInteger(x) && x > 0) || !Number.isSafeInteger(wins)
      || rounds < 6 || wins > rounds || wins < 0) return unchanged('invalid timings');
    if (wins * 3 < rounds * 2) return unchanged('inconsistent samples');
    const decision = evaluate(rotationPolicy(), ['facet budget.keep : Number = repay('
      + [runs, baselineNs, selectedNs, cost].join(',') + ')']);
    if (decision['budget.keep'] !== 1) return unchanged('insufficient reuse');
    const artifact = fresh ? await optimizeSequence(source, 'walk', { rotate: 'first' }) : data.artifact;
    if (artifact.source !== data.artifact.source || !await verifySequenceOptimization(source, artifact)) {
      return unchanged('profile failed replay');
    }
    return { ...artifact, reuse: { runs, fresh, costNs: cost, estimatedSavingsNs: runs * (baselineNs - selectedNs) } };
  } catch (error) {
    return unchanged(error.code === 'ENOENT' ? 'missing profile or VM' : 'unavailable profile or replay');
  }
}
