import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { createRealitySession } from './runtime.mjs';
import { createNativeRealitySession } from './native-session.mjs';
import { deriveSessionObligations } from './session-obligations.mjs';
import { sessionError } from './session-contract.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const rejections = new Set(['RCL_AUTHORITY_DENIED', 'RCL_REALITY_BOUND_BROKEN']);

// A word is one independent session. Every shorter nonempty prefix is
// observed along the way. Never silently truncate a requested search.
function scenarios(plan) {
  if (Array.isArray(plan) && plan.length > 0 && plan.length <= 1000) return [plan];
  const { alphabet, depth } = plan ?? {};
  if (!Array.isArray(plan) && Array.isArray(alphabet) && alphabet.length > 0
    && Object.keys(plan).every(k => k === 'alphabet' || k === 'depth')
    && Number.isInteger(depth) && depth >= 1 && depth <= 8 && alphabet.length ** depth <= 64) {
    let words = [[]];
    for (let i = 0; i < depth; i++) words = words.flatMap(prefix => alphabet.map(c => [...prefix, c]));
    return words;
  }
  throw sessionError('RCL_REWRITE_PLAN_INVALID');
}

function observation(snapshot) {
  const { stateRoot, stateRootAlgorithm, state } = snapshot;
  return { stateRoot, stateRootAlgorithm, state: structuredClone(state) };
}

async function step(session, command) {
  const before = observation(session.snapshot());
  let result, rejected;
  try {
    result = await session.invoke(command);
  } catch (error) {
    // Runtime, compiler, protocol and input failures cannot count as agreement.
    if (!rejections.has(error.code)) throw error;
    rejected = error.code;
  }
  const after = observation(session.snapshot());
  if (result && (result.beforeRoot !== before.stateRoot || result.afterRoot !== after.stateRoot
    || result.stateRootAlgorithm !== after.stateRootAlgorithm || !same(result.state, after.state))) {
    throw sessionError('RCL_REWRITE_SNAPSHOT_MISMATCH');
  }
  if ((rejected || command.mode === 'foresee' || result.status !== 'realized') && !same(before, after)) {
    throw sessionError('RCL_REWRITE_UNEXPECTED_COMMIT');
  }
  return {
    ...after, beforeRoot: before.stateRoot, status: rejected ?? result.status,
    transition: result?.transition ?? null,
  };
}

function differences(a, b) {
  const fields = Object.keys(a).filter(k => k !== 'transition' && !same(a[k], b[k]));
  if (a.transition && b.transition) {
    for (const k of new Set([...Object.keys(a.transition), ...Object.keys(b.transition)])) {
      if (!same(a.transition[k], b.transition[k])) fields.push('transition.' + k);
    }
  } else if (!same(a.transition, b.transition)) fields.push('transition');
  return fields;
}

function checkBackend(reference, native) {
  if (!same(reference, native)) throw sessionError('RCL_REWRITE_BACKEND_DISAGREEMENT');
}

/**
 * Compare trusted sources on a replay, bounded command tree or derived probes.
 * Program identities are recorded separately so a source rewrite can pass.
 * The optional observer receives detached evidence, including private state.
 */
export async function checkSessionRewrite(original, candidate, plan, { observe } = {}) {
  if (typeof original !== 'string' || typeof candidate !== 'string') throw sessionError('RCL_REWRITE_SOURCE_REQUIRED');
  const input = structuredClone(plan);
  const derived = input?.derive === true && Object.keys(input).length === 1
    ? deriveSessionObligations(original) : null;
  const words = derived ? derived.probes.map(p => p.commands) : scenarios(input);
  // Guard against misspelled keys silently turning intended observations into defaults.
  for (const command of new Set(words.flat())) {
    if (!command || typeof command.rule !== 'string'
      || Object.keys(command).some(k => !['rule', 'inputs', 'mode'].includes(k))) {
      throw sessionError('RCL_REWRITE_PLAN_INVALID');
    }
  }
  const report = {
    format: 'rcl.session-rewrite.v1', scope: 'bounded', originalSha256: digest(original),
    candidateSha256: digest(candidate), planSha256: digest(JSON.stringify(input)),
    scenarios: words.length, checkedSteps: 0, statuses: {}, firstDifference: null,
    ...(derived && { probeSha256: digest(JSON.stringify(derived.probes)), obligations: derived.rules.length }),
  };
  for (const [index, commands] of words.entries()) {
    const left = createRealitySession(original);
    const right = createRealitySession(candidate);
    const a = await createNativeRealitySession(original);
    let b;
    try {
      b = await createNativeRealitySession(candidate);
      for (let i = 0; i <= commands.length; i++) {
        const read = session => i === 0 ? observation(session.snapshot()) : step(session, commands[i - 1]);
        const expected = await read(left);
        const actual = await read(right);
        checkBackend(expected, await read(a));
        checkBackend(actual, await read(b));
        const fields = differences(expected, actual);
        if (observe) await observe(structuredClone({ scenario: index + 1, step: i, expected, actual }));
        if (i > 0) {
          report.checkedSteps++;
          report.statuses[expected.status] = (report.statuses[expected.status] ?? 0) + 1;
        }
        if (fields.length) {
          report.firstDifference = { scenario: index + 1, step: i, fields,
            ...(derived && { probe: derived.probes[index].reason }),
            originalStatus: expected.status ?? 'initial', candidateStatus: actual.status ?? 'initial' };
          return { ...report, matched: false };
        }
      }
    } finally {
      await Promise.all([a.close(), b?.close()]);
    }
  }
  return { ...report, matched: true };
}
