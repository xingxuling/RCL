import { compileReality } from './compiler.mjs';
import { sessionError, validateSessionProgram } from './session-contract.mjs';

const pathOf = e => e?.kind === 'PathExpr' ? e.path : undefined;
function number(e) {
  if (e?.kind === 'LiteralExpr' && e.valueType === 'Number') return e.value;
  if (e?.kind === 'UnaryExpr' && e.operator === '-') return -number(e.expression);
  return NaN;
}
function paths(expr, out = new Set()) {
  if (pathOf(expr)) out.add(expr.path);
  if (expr?.kind === 'BinaryExpr') { paths(expr.left, out); paths(expr.right, out); }
  if (expr?.kind === 'UnaryExpr') paths(expr.expression, out);
  if (expr?.kind === 'CallExpr') for (const arg of expr.args) paths(arg, out);
  return out;
}

// Probe literal comparisons in either orientation, including a proposed
// value of the form initialFacet +/- numericInput. No symbolic evaluation of
// arbitrary user code. Unsupported relations remain in the obligation list.
function boundary(expr, facets, proposed, emit) {
  if (expr?.kind !== 'BinaryExpr') return;
  if (['and', 'or', '&&', '||'].includes(expr.operator)) {
    boundary(expr.left, facets, proposed, emit);
    boundary(expr.right, facets, proposed, emit);
    return;
  }
  if (!['<', '<=', '>', '>=', '==', '!='].includes(expr.operator)) return;
  for (const [lhs, rhs] of [[expr.left, expr.right], [expr.right, expr.left]]) {
    const bound = number(rhs);
    if (!Number.isSafeInteger(bound)) continue;
    const value = proposed.get(pathOf(lhs)) ?? lhs;
    let key = pathOf(value), pivot = bound;
    if (value.kind === 'BinaryExpr' && ['+', '-'].includes(value.operator)) {
      const initial = facets.get(pathOf(value.left));
      if (!initial || initial.input || !Number.isSafeInteger(number(initial.value))) continue;
      key = pathOf(value.right);
      pivot = (bound - number(initial.value)) * (value.operator === '-' ? -1 : 1);
    }
    const input = facets.get(key);
    if (!input?.input || input.valueType !== 'Number') continue;
    for (const v of [pivot - 1, pivot, pivot + 1]) if (Number.isSafeInteger(v)) emit(key, v);
  }
}

function describe(program, rule) {
  const actor = rule.cause ?? rule.from;
  const warrants = program.warrants.filter(w => w.subject === actor && rule.needs.some(need =>
    w.capability === need.capability && (w.target === '*' || w.target === need.target || need.target.startsWith(w.target + '.'))));
  return {
    rule: rule.name, actor, guard: rule.when, needs: rule.needs, warrants, writes: rule.alters,
    preserves: rule.preserves, witnesses: rule.witnesses,
  };
}

/** Derive a bounded set of independent probes from a trusted source. The
 * returned AST fragments and input values may be sensitive. */
export function deriveSessionObligations(source) {
  if (typeof source !== 'string') throw sessionError('RCL_REWRITE_SOURCE_REQUIRED');
  const program = validateSessionProgram(compileReality(source));
  const facets = new Map(program.facets.map(f => [f.path, f]));
  const rules = program.rules.map(r => describe(program, r));
  const probes = new Map();
  function add(reason, ...commands) {
    const key = JSON.stringify(commands);
    if (!probes.has(key)) probes.set(key, { reason, commands });
    if (probes.size > 64) throw sessionError('RCL_REWRITE_PROBE_LIMIT');
  }

  for (const r of rules) {
    const inputs = {};
    const dependencies = paths(r.guard);
    for (const w of r.warrants) paths(w.condition, dependencies);
    for (const write of r.writes) paths(write.expression, dependencies);
    for (const expr of r.preserves) paths(expr, dependencies);
    for (const key of dependencies) {
      const f = facets.get(key);
      if (f?.input) inputs[key] = f.valueType === 'Number' ? 1 : f.valueType === 'Truth' ? true : 'probe';
    }
    const active = Object.keys(inputs).length ? { rule: r.rule, inputs } : { rule: r.rule };
    add('default', { rule: r.rule });
    add('realize', active);
    add('foresee', { ...active, mode: 'foresee' });
    const sample = reason => (key, value) => add(reason, { rule: r.rule, inputs: { ...inputs, [key]: value } });
    for (const key of Object.keys(inputs)) {
      if (facets.get(key).valueType === 'Truth') sample('truth')(key, false);
    }
    boundary(r.guard, facets, new Map(), sample('guard'));
    const proposed = new Map(r.writes.map(w => [w.target, w.expression]));
    for (const expr of r.preserves) boundary(expr, facets, proposed, sample('preserve'));

    for (const warrant of r.warrants) {
      const condition = paths(warrant.condition);
      boundary(warrant.condition, facets, new Map(), sample('warrant'));
      const writers = rules.filter(other => other.writes.some(w => condition.has(w.target)));
      for (const first of writers) {
        add('warrant-change', { rule: first.rule }, active);
        for (const second of writers) {
          if (first !== second) add('warrant-sequence', { rule: first.rule }, { rule: second.rule }, active);
        }
      }
    }
  }
  if (!probes.size) throw sessionError('RCL_REWRITE_NO_RULES');
  return { format: 'rcl.session-obligations.v1', programRoot: program.programRoot, rules, probes: [...probes.values()] };
}
