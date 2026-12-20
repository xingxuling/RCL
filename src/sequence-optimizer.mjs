import fs from 'node:fs';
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
import { checkSequenceRewrite, sequenceStepGraph } from './sequence-rewrite.mjs';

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
  return { route: decisions['policy.route'], plans: [...plans.values()],
    goals: decisions['claim.goals'] };
}

// Group independent bindings into a single function. Pass only live values
// across each cut. The RCL policy emits calls, expressions and declarations.
function synthesize(rules, source, entry, graph, nodes, ids) {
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
    function render(id) {
      requireCheck(--remaining >= 0, 'render budget');
      const n = nodes[id];
      if (n.kind === 'slot' || (selected.has(id) && level[id] <= layer)) {
        live.add(id);
        return layer ? name(id) : quote(root.params[n.op].name);
      }
      if (n.kind === 'number') return quote(String(n.op));
      const args = n.children.map(render);
      if (n.kind === 'binary') return 'emit_pair(' + quote(n.op) + ',' + args.join(',') + ')';
      if (n.kind === 'negate') return '("(-" + ' + args[0] + ' + ")")';
      return invoke(n.op, args);
    }
    body = layer === layers ? invoke(entry, graph.next.map(render)) : invoke(prefix + layer, pass.map(render));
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
  const result = source.slice(0, offset(span.start)) + emitted['code.body'] + source.slice(offset(span.end), offset(end))
    + (layers ? nl + declarations.join(nl) + nl : '') + source.slice(offset(end));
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

async function certify(source, entry, ctx, plan, originalReplay) {
  const candidate = synthesize(ctx.rules, source, entry, ctx.graph, ctx.nodes, plan.ids);
  const induction = checkSequenceRewrite(source, candidate, entry);
  requireCheck(induction.status === 'conditional-match', induction.reason);
  requireCheck(induction.equalNextArguments === ctx.goals.length, 'incomplete induction');
  const claims = obligations(ctx, candidate, entry);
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
    induction, ...compiled, evidence,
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
  const plan = ctx.plans.find(p => p.mode === cert.mode);
  if (!plan) return false;
  const rebuilt = await certify(original, cert.entry, ctx, plan);
  return rebuilt.source === artifact.source && same(rebuilt.certificate, cert);
}

/** Trusted, opt-in, bounded search. Default compilation never calls this. */
export async function optimizeSequence(source, entry = 'walk') {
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
    } catch (error) {
      trials.push({ mode: plan.mode, status: 'skipped', reason: error.message });
    }
  }
  const stats = { metric: execution ? 'replayed-instructions' : 'static-instructions', baseline, trials };
  if (!winner) return { ...fallback, ...stats, reason: 'no checked improvement' };
  return { status: 'proposed', ...winner, ...stats };
}
