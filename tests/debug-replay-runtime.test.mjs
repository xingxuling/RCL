import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  RCL_DEBUG_REPLAY_VERSION,
  RCL_SOURCE_MAP_RUNTIME_FORMAT,
  RCL_EXECUTION_TRACE_FORMAT,
  RCL_TRACE_REPLAY_FORMAT,
  DEFAULT_DEBUG_REPLAY_SOURCE,
  DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
  buildSourceMapRuntime,
  querySourceMapRuntime,
  runExecutionTrace,
  runDebugSession,
  createDebugReplayCursor,
  buildProfilerReportFromTrace,
  buildTypedGcSnapshotReport,
  replayTrace,
  writeTraceRunReports,
  runDebugMapDemo,
} from '../src/index.mjs';

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rcl-${name}-`));
}

test('P4 Source Map Runtime links source, semantic facets and RBC instructions', () => {
  const result = buildSourceMapRuntime({
    source: DEFAULT_DEBUG_REPLAY_SOURCE,
    typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
    sourceFile: 'examples/debug-replay/src/app.rcl',
  });
  assert.equal(result.ok, true);
  assert.equal(result.sourceMapRuntime.format, RCL_SOURCE_MAP_RUNTIME_FORMAT);
  assert.equal(result.sourceMapRuntime.version, RCL_DEBUG_REPLAY_VERSION);
  assert.ok(result.sourceMapRuntime.programRoot);
  assert.ok(result.sourceMapRuntime.lockRoot);
  assert.ok(result.sourceMapRuntime.unifiedMapRoot);
  assert.equal(result.sourceMapRuntime.facets['app.session'].canonicalType, 'core::Session');
  assert.ok(result.sourceMapRuntime.instructions.some(item => item.opcode === 'MAKE_TYPED_RECORD'));
  assert.ok(result.sourceMapRuntime.instructions.some(item => item.opcode === 'MAKE_TYPED_REF'));
});

test('P4 Source Map Runtime can be queried by state path, facet, semantic node, instruction and location', () => {
  const { sourceMapRuntime } = buildSourceMapRuntime({
    source: DEFAULT_DEBUG_REPLAY_SOURCE,
    typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
    sourceFile: 'examples/debug-replay/src/app.rcl',
  });
  const state = querySourceMapRuntime(sourceMapRuntime, { statePath: 'app.session' });
  assert.equal(state.ok, true);
  assert.equal(state.result.semanticNodeId, 'facet:app.session');
  const facet = querySourceMapRuntime(sourceMapRuntime, { facet: 'app.payloadViaRef' });
  assert.equal(facet.ok, true);
  assert.equal(facet.result.expressionKind, 'FieldAccessExpr');
  const semantic = querySourceMapRuntime(sourceMapRuntime, { semanticNodeId: 'facet:app.loginRef' });
  assert.equal(semantic.ok, true);
  const firstStore = sourceMapRuntime.instructions.find(item => item.opcode === 'STORE_STATE' && item.facet === 'app.session');
  const instruction = querySourceMapRuntime(sourceMapRuntime, { instructionIndex: firstStore.instructionIndex });
  assert.equal(instruction.ok, true);
  assert.equal(instruction.result.facet, 'app.session');
  const { instructionRanges, instructions, stateIndex } = sourceMapRuntime;
  for (const range of instructionRanges) {
    assert.deepEqual(stateIndex[range.facetPath].instructionRange, range);
    assert.ok(instructions.slice(range.start, range.end + 1).every(item => item.facet === range.facetPath));
  }
  assert.ok(instructions.slice(instructionRanges.at(-1).end + 1).every(item => item.facet === null));
  const source = sourceMapRuntime.facets['app.session'].source;
  const location = querySourceMapRuntime(sourceMapRuntime, { location: source });
  assert.equal(location.ok, true);
  assert.equal(querySourceMapRuntime(sourceMapRuntime, { location: { ...source, file: 'other/app.rcl' } }).ok, false);
  assert.equal(querySourceMapRuntime(sourceMapRuntime, { location: { ...source, file: 'app.rcl' } }).ok, true);
});

test('source-map queries return only entries declared in the recorded indexes', () => {
  const source = 'reality SourceIndex { facet __proto__ : Number = 1 facet constructor : Number = 2 }';
  const built = buildSourceMapRuntime({ source, typeModuleSources: {} });
  assert.equal(built.ok, true);
  for (const index of [built.sourceMapRuntime, JSON.parse(JSON.stringify(built.sourceMapRuntime))]) {
    for (const key of ['toString', 'hasOwnProperty']) {
      for (const kind of ['statePath', 'facet', 'semanticNodeId']) {
        assert.deepEqual(querySourceMapRuntime(index, { [kind]: key }), {
          ok: false, queryKind: kind, query: { [kind]: key }, result: null,
        });
      }
    }
    for (const name of ['__proto__', 'constructor']) {
      assert.equal(querySourceMapRuntime(index, { facet: name }).result?.path, name);
      assert.equal(querySourceMapRuntime(index, { statePath: name }).result?.statePath, name);
      assert.equal(querySourceMapRuntime(index, { semanticNodeId: `facet:${name}` }).result?.facet, name);
      assert.equal(querySourceMapRuntime(index, { semanticNodeId: name }).ok, false);
    }
  }
});

test('P4 Execution Trace Runtime records typed execution, field access, refs and GC roots', () => {
  const result = runExecutionTrace({
    source: DEFAULT_DEBUG_REPLAY_SOURCE,
    typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
    watchpoints: [{ id: 'wp-session', facet: 'app.session' }],
  });
  assert.equal(result.ok, true);
  assert.equal(result.trace.format, RCL_EXECUTION_TRACE_FORMAT);
  for (const kind of [
    'facet.evaluation',
    'rbc.instruction',
    'typed.constructor',
    'typed.field.access',
    'typed.object.creation',
    'typed.ref.creation',
    'gc.snapshot.root',
    'gc.mark_sweep.root',
    'resource.operation',
    'watchpoint.hit',
  ]) {
    assert.ok(result.trace.eventKindCounts[kind] > 0, `missing ${kind}`);
  }
  assert.equal(result.replay.deterministicReplay, true);
  assert.equal(result.debugReport.typedHeap.gcSnapshotRoot, result.trace.gcSnapshotRoot);
  assert.equal(result.debugReport.typedHeap.markSweepPlanRoot, result.trace.markSweepPlanRoot);
});

test('trace and heap evidence are derived from one native execution', (t) => {
  const mkdtemp = fs.mkdtempSync;
  const nativePrefix = path.join(os.tmpdir(), 'rcl-native-');
  let nativeStages = 0;
  const staging = t.mock.method(fs, 'mkdtempSync', (prefix, ...args) => {
    if (prefix === nativePrefix) nativeStages += 1;
    return mkdtemp(prefix, ...args);
  });
  let result;
  try {
    result = runExecutionTrace();
  } finally {
    staging.mock.restore();
  }
  assert.equal(result.ok, true);
  assert.equal(nativeStages, 1);
  const snapshot = buildTypedGcSnapshotReport({ ...result.compiled, native: result.native });
  assert.deepEqual(result.typedGc, snapshot);
  assert.equal(result.trace.heapSnapshotRoot, snapshot.heapSnapshot.snapshotRoot);
  assert.equal(result.replay.deterministicReplay, true);
});

test('invalid native VM output cannot produce trace or heap evidence', { skip: process.platform === 'win32' }, (t) => {
  const root = tmpdir('trace-invalid-native-output');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vmPath = path.join(root, 'fake-vm');
  fs.writeFileSync(vmPath, "#!/bin/sh\nprintf 'not-json'\n", { mode: 0o700 });
  const result = runExecutionTrace({ source: 'reality InvalidNative { facet value : Number = 1 }', typeModuleSources: {}, nativeRuntime: { vmPath } });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics[0].code, 'RCL_NATIVE_OUTPUT');
  assert.equal(result.trace, undefined);
  assert.equal(result.typedGc, undefined);
});

test('P4 Execution Trace Runtime records tagged union match branch decisions', () => {
  const source = fs.readFileSync(path.join(PACKAGE_ROOT, 'examples', 'typed-access-pattern', 'src', 'app.rcl'), 'utf8');
  const typeModuleSources = {
    'core.rcltype': fs.readFileSync(path.join(PACKAGE_ROOT, 'examples', 'typed-access-pattern', 'types', 'core.rcltype'), 'utf8'),
  };
  const result = runExecutionTrace({ source, typeModuleSources });
  assert.equal(result.ok, true);
  assert.ok(result.trace.eventKindCounts['typed.match.branch'] > 0);
  const match = result.trace.events.find(item => item.kind === 'typed.match.branch');
  assert.equal(match.selectedVariant, 'Ok');
  assert.equal(match.selectedCaseIndex, 0);
});

test('P4 deterministic replay recomputes the same trace summary roots', () => {
  const result = runExecutionTrace({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES });
  assert.equal(result.ok, true);
  const replayA = replayTrace(result.trace);
  const replayB = replayTrace(JSON.parse(JSON.stringify(result.trace)));
  assert.equal(replayA.format, RCL_TRACE_REPLAY_FORMAT);
  assert.equal(replayA.deterministicReplay, true);
  assert.equal(replayB.deterministicReplay, true);
  assert.equal(replayA.replayRoot, replayB.replayRoot);
  assert.equal(replayA.recomputedSummaryRoot, result.trace.summaryRoot);
  assert.equal(replayA.recomputedTraceRoot, result.trace.traceRoot);
});

test('replay, cursor and profiler reject trace bytes that only match after UTF-8 replacement', (t) => {
  const root = tmpdir('trace-encoding');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'trace.json');
  const result = runDebugSession({ source: 'reality Editor { facet label : Text = "\uFFFD" }', typeModuleSources: {} });
  assert.equal(result.ok, true);
  const bytes = Buffer.from(JSON.stringify(result.trace));
  const replacement = Buffer.from('\uFFFD');
  const offset = bytes.indexOf(replacement);
  assert.ok(offset >= 0);
  fs.writeFileSync(file, bytes);
  assert.equal(replayTrace(file).deterministicReplay, true);
  assert.ok(createDebugReplayCursor(result.session, { tracePath: file }).snapshot());
  assert.ok(buildProfilerReportFromTrace(file).profilerRoot);

  const malformed = Buffer.concat([bytes.subarray(0, offset), Buffer.from([0x80]), bytes.subarray(offset + replacement.length)]);
  assert.equal(malformed.toString('utf8'), bytes.toString('utf8'));
  fs.writeFileSync(file, malformed);
  const diagnostic = { code: 'RCL_JSON_UTF8_INVALID', filePath: file };
  assert.throws(() => replayTrace(file), diagnostic);
  assert.throws(() => createDebugReplayCursor(result.session, { tracePath: file }), diagnostic);
  assert.throws(() => buildProfilerReportFromTrace(file), diagnostic);
});

test('P4 trace-run and replay-trace CLI write verifiable JSON reports', () => {
  const out = tmpdir('trace-run');
  const sourcePath = path.join(PACKAGE_ROOT, 'examples', 'typed-gc-snapshot', 'src', 'app.rcl');
  const typePath = path.join(PACKAGE_ROOT, 'examples', 'typed-gc-snapshot', 'types');
  const watchPath = path.join(out, 'watchpoints.json');
  fs.writeFileSync(watchPath, JSON.stringify([{ id: 'wp-session', facet: 'app.session' }], null, 2));
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'trace-run', sourcePath, typePath, out, watchPath], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.equal(fs.existsSync(path.join(out, 'source-map-runtime.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'trace.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'debug-report.json')), true);
  assert.ok(payload.watchpointHitCount > 0);
  const replayDir = tmpdir('replay');
  const replay = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'replay-trace', path.join(out, 'trace.json'), replayDir], { encoding: 'utf8' });
  assert.equal(replay.status, 0, replay.stderr);
  const replayPayload = JSON.parse(replay.stdout);
  assert.equal(replayPayload.deterministicReplay, true);
  assert.equal(fs.existsSync(path.join(replayDir, 'replay-report.json')), true);

  const original = JSON.parse(fs.readFileSync(path.join(out, 'trace.json'), 'utf8'));
  const tamperedFile = path.join(out, 'tampered-trace.json');
  for (const [change, code] of [
    [{ traceRoot: '0'.repeat(64) }, 'RCL_DEBUG_TRACE_ROOT_MISMATCH'],
    [{ eventCount: 0 }, 'RCL_DEBUG_TRACE_COUNTS_MISMATCH'],
  ]) {
    fs.writeFileSync(tamperedFile, JSON.stringify({ ...original, ...change }));
    const rejected = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'replay-trace', tamperedFile, replayDir], { encoding: 'utf8' });
    assert.equal(rejected.status, 1, rejected.stderr);
    const rejectedReport = JSON.parse(rejected.stdout);
    assert.equal(rejectedReport.deterministicReplay, false);
    assert.equal(rejectedReport.failureCode, code);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(replayDir, 'replay-report.json'), 'utf8')), rejectedReport);
  }
});

test('debugging commands return failure for semantic diagnostics without creating output directories', (t) => {
  const root = tmpdir('trace-semantic-error');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'app.rcl');
  const typePath = path.join(root, 'core.rcltype');
  const temp = path.join(root, 'temp');
  const output = path.join(root, 'reports');
  fs.mkdirSync(temp);
  fs.writeFileSync(sourcePath, 'reality Broken { facet value : core.Missing = 1 }\n');
  fs.writeFileSync(typePath, 'module core\nexport alias Present = Text\n');
  const cli = path.join(PACKAGE_ROOT, 'src', 'cli.mjs');
  const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp };

  for (const command of ['trace-run', 'debug-session-run']) {
    for (const outputArgs of [[], [output]]) {
      const failure = spawnSync(process.execPath, [cli, command, sourcePath, typePath, ...outputArgs], { encoding: 'utf8', env });
      assert.equal(failure.status, 1, failure.stderr);
      const report = JSON.parse(failure.stdout);
      assert.equal(report.ok, false);
      assert.ok(report.diagnostics.some(item => item.code === 'RCL_TYPE_REFERENCE_MISSING'));
      assert.equal(fs.existsSync(output), false);
      assert.deepEqual(fs.readdirSync(temp), []);
    }
  }
});

test('debugging from files rejects malformed UTF-8 before tracing or writing reports', (t) => {
  const root = tmpdir('trace-utf8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'app.rcl');
  const typePath = path.join(root, 'core.rcltype');
  const output = path.join(root, 'reports');
  fs.writeFileSync(sourcePath, 'reality Editor { facet value : Text = "\uFFFD" }\n');
  fs.writeFileSync(typePath, 'module core\nexport alias Name = Text\n');
  assert.equal(buildSourceMapRuntime({ sourcePath, typePath }).ok, true);
  const cli = path.join(PACKAGE_ROOT, 'src', 'cli.mjs');

  for (const invalid of [sourcePath, typePath]) {
    const original = fs.readFileSync(invalid);
    fs.appendFileSync(invalid, Buffer.from([0x23, 0x20, 0x80, 0x0a]));
    const expected = { code: 'RCL_SOURCE_UTF8_INVALID', filePath: invalid };
    assert.throws(() => buildSourceMapRuntime({ sourcePath, typePath }), expected);
    assert.throws(() => runExecutionTrace({ sourcePath, typePath }), expected);
    assert.throws(() => runDebugSession({ sourcePath, typePath }), expected);
    const run = spawnSync(process.execPath, [cli, 'trace-run', sourcePath, typePath, output], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /RCL_SOURCE_UTF8_INVALID/);
    assert.equal(fs.existsSync(output), false);
    fs.writeFileSync(invalid, original);
  }
});

test('P4 debug-map-demo produces a compact demo report with deterministic replay', () => {
  const report = runDebugMapDemo();
  assert.equal(report.ok, true);
  assert.equal(report.version, RCL_DEBUG_REPLAY_VERSION);
  assert.equal(report.deterministicReplay, true);
  assert.equal(report.queryResults.stateQuery.ok, true);
  assert.equal(report.queryResults.semanticQuery.ok, true);
  assert.equal(report.queryResults.instructionQuery.ok, true);
  assert.ok(report.eventKindCounts['typed.object.creation'] > 0);
  assert.ok(report.eventKindCounts['typed.ref.creation'] > 0);
});

// Provider calls are mapped before execution so debug tooling can expose the
// provider boundary even when a host chooses a dedicated provider runtime.
test('P4 Source Map Runtime maps provider call RBC instructions', () => {
  const source = 'reality ProviderDebug { facet provider.reply : Text = provider_call("echo", "echo.text", "request") }';
  const result = buildSourceMapRuntime({ source, typeModuleSources: {} });
  assert.equal(result.ok, true);
  const providerInstruction = result.sourceMapRuntime.instructions.find(item => item.opcode === 'CALL_PROVIDER');
  assert.ok(providerInstruction);
  assert.equal(providerInstruction.operands.providerId, 'echo');
  assert.equal(providerInstruction.operands.capability, 'echo.text');
  assert.equal(providerInstruction.facet, 'provider.reply');
});
