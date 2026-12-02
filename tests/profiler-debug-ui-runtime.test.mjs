import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  DEFAULT_DEBUG_REPLAY_SOURCE,
  DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
  RCL_PROFILER_DEBUG_UI_VERSION,
  RCL_PROFILER_REPORT_FORMAT,
  RCL_FLAMEGRAPH_FORMAT,
  RCL_REPLAY_INPUT_BUNDLE_FORMAT,
  RCL_REPLAY_BUNDLE_VERIFICATION_FORMAT,
  RCL_DEBUG_UI_PROTOCOL_FORMAT,
  runExecutionTrace,
  replayTrace,
  runDebugSession,
  buildProfilerReportFromTrace,
  buildReplayInputBundle,
  verifyReplayInputBundle,
  buildDebugUiProtocol,
  buildDebugUiProtocolFromFiles,
  runProfilerDebugUi,
  writeProfilerDebugUiReports,
  runProfilerDemo,
  runDebugUiDemo,
} from '../src/index.mjs';

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rcl-${name}-`));
}

const DEBUG_CONFIG = {
  stopOnEntry: true,
  breakpoints: [{ id: 'bp-session', kind: 'facet', facet: 'app.session' }],
  watchExpressions: [{ id: 'watch-session', kind: 'facet', facet: 'app.session' }],
};

test('P4.2 Profiler Runtime builds deterministic trace metrics and flamegraph data', () => {
  const traceResult = runExecutionTrace({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES });
  assert.equal(traceResult.ok, true);
  const profile = buildProfilerReportFromTrace(traceResult.trace);
  assert.equal(profile.format, RCL_PROFILER_REPORT_FORMAT);
  assert.equal(profile.version, RCL_PROFILER_DEBUG_UI_VERSION);
  assert.equal(profile.flamegraph.format, RCL_FLAMEGRAPH_FORMAT);
  assert.ok(profile.totalCostUnits > 0);
  assert.ok(profile.metrics.byKind.some(item => item.id === 'rbc.instruction'));
  assert.ok(profile.metrics.byFacet.some(item => item.id === 'app.session'));
  assert.ok(profile.metrics.byResource.some(item => item.id.includes('typed-gc')));
  assert.equal(profile.flamegraph.root.kind, 'program');
  assert.ok(profile.hotPath.length > 0);
});

test('profiler applies the default cost to extension event names inherited by ordinary objects', () => {
  const built = runExecutionTrace();
  assert.equal(built.ok, true);
  const kinds = ['__proto__', 'constructor', 'toString', 'facet.evaluation'];
  const trace = { ...built.trace,
    events: kinds.map((kind, index) => ({ seq: index + 1, kind })),
    eventCount: kinds.length,
    eventKindCounts: Object.fromEntries(kinds.map(kind => [kind, 1])),
  };
  const roots = replayTrace(trace);
  trace.traceRoot = roots.recomputedTraceRoot;
  trace.summaryRoot = roots.recomputedSummaryRoot;
  const expected = { ['__proto__']: 4, constructor: 4, toString: 4, 'facet.evaluation': 8 };
  const profiler = buildProfilerReportFromTrace(trace);
  assert.deepEqual(Object.fromEntries(profiler.metrics.byKind.map(metric => [metric.id, metric.costUnits])), expected);
  assert.equal(profiler.totalCostUnits, 20);
  assert.equal(profiler.flamegraph.root.value, 20);
  const protocol = buildDebugUiProtocol({ trace, profiler });
  assert.equal(protocol.messages.find(message => message.event === 'profileSummary').body.totalCostUnits, 20);
});

test('P4.2 Profiler Runtime keeps profiler and flamegraph roots stable over cloned traces', () => {
  const traceResult = runExecutionTrace({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES });
  const a = buildProfilerReportFromTrace(traceResult.trace);
  const b = buildProfilerReportFromTrace(JSON.parse(JSON.stringify(traceResult.trace)));
  assert.equal(a.profilerRoot, b.profilerRoot);
  assert.equal(a.flamegraph.flamegraphRoot, b.flamegraph.flamegraphRoot);
  assert.equal(a.sequenceRoot, b.sequenceRoot);
});

test('P4.2 Deterministic Replay Input Bundle captures replay roots and verifies against trace evidence', () => {
  const traceResult = runExecutionTrace({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES });
  const bundle = buildReplayInputBundle(traceResult.trace, { sourcePath: 'examples/debug-replay/src/app.rcl' });
  assert.equal(bundle.format, RCL_REPLAY_INPUT_BUNDLE_FORMAT);
  assert.equal(bundle.version, RCL_PROFILER_DEBUG_UI_VERSION);
  assert.equal(bundle.deterministicReplay, true);
  assert.equal(bundle.traceRoot, traceResult.trace.traceRoot);
  assert.equal(bundle.eventCount, traceResult.trace.events.length);
  assert.ok(bundle.eventFingerprintRoot);
  const verified = verifyReplayInputBundle(bundle, traceResult.trace);
  assert.equal(verified.format, RCL_REPLAY_BUNDLE_VERIFICATION_FORMAT);
  assert.equal(verified.ok, true);
  assert.equal(verified.checks.eventFingerprintRoot, true);
  assert.equal(verified.expectedBundleRoot, bundle.bundleRoot);
});

test('replay bundle verification binds the full content and requires deterministic replay', () => {
  const run = runExecutionTrace({ source: 'reality Bundle { facet value : Truth = true }', typeModuleSources: {} });
  assert.equal(run.ok, true);
  const { trace } = run;
  const brief = buildReplayInputBundle(trace, { includeEventFingerprints: false, debugConfig: DEBUG_CONFIG });
  assert.equal(verifyReplayInputBundle(JSON.parse(JSON.stringify(brief)), trace).ok, true);

  const altered = buildReplayInputBundle(trace);
  altered.eventFingerprints[0].fingerprint = 'f'.repeat(64);
  const unrooted = verifyReplayInputBundle(altered, trace);
  assert.equal(unrooted.ok, false);
  assert.equal(unrooted.checks.bundleRoot, false);
  assert.equal(unrooted.checks.eventFingerprintRoot, true);

  const sort = value => {
    if (Array.isArray(value)) return value.map(sort);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sort(item)]));
  };
  delete altered.bundleRoot;
  altered.bundleRoot = createHash('sha256').update(JSON.stringify(sort(altered))).digest('hex');
  const rooted = verifyReplayInputBundle(altered, trace);
  assert.equal(rooted.ok, false);
  assert.equal(rooted.checks.bundleRoot, true);
  assert.equal(rooted.checks.traceBinding, false);

  const staleTrace = { ...trace, traceRoot: '0'.repeat(64) };
  const staleBundle = buildReplayInputBundle(staleTrace);
  const rejected = verifyReplayInputBundle(staleBundle, staleTrace);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.checks.bundleRoot, true);
  assert.equal(rejected.checks.traceBinding, true);
  assert.equal(rejected.checks.deterministicReplay, false);
});

test('P4.2 Debug UI Protocol exposes DAP-shaped messages, variables, profiler and replay bundle', () => {
  const result = runProfilerDebugUi({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES, debugConfig: DEBUG_CONFIG });
  assert.equal(result.ok, true);
  const protocol = buildDebugUiProtocol({ trace: result.trace, debugSession: result.session, profiler: result.profiler, replayBundle: result.replayBundle });
  assert.equal(protocol.format, RCL_DEBUG_UI_PROTOCOL_FORMAT);
  assert.equal(protocol.capabilities.profiler, true);
  assert.equal(protocol.capabilities.replayBundle, true);
  assert.equal(protocol.capabilities.stepDebugger, true);
  assert.equal(protocol.capabilities.livePauseResume, false);
  assert.ok(protocol.messages.some(item => item.command === 'stackTrace'));
  assert.ok(protocol.messages.some(item => item.event === 'profileSummary'));
  assert.ok(protocol.messages.some(item => item.event === 'replayBundle'));
  assert.ok(protocol.protocolRoot);
});

test('debug UI binds verified trace evidence to its session before publishing a protocol', t => {
  const source = 'reality Protocol { facet value : Number = 7 }';
  const first = runDebugSession({ source, typeModuleSources: {} });
  const second = runExecutionTrace({ source, typeModuleSources: {}, watchpoints: [{ facet: 'value' }] });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.trace.programRoot, second.trace.programRoot);
  assert.notEqual(first.trace.traceRoot, second.trace.traceRoot);
  assert.equal(buildDebugUiProtocol({ trace: first.trace }).traceRoot, first.trace.traceRoot);
  assert.equal(buildDebugUiProtocol({ debugSession: first.session }).sessionRoot, first.session.sessionRoot);
  assert.throws(() => buildDebugUiProtocol({ trace: second.trace, debugSession: first.session }),
    { code: 'RCL_DEBUG_UI_SESSION_TRACE_BINDING' });

  const staleTrace = structuredClone(first.trace);
  staleTrace.events[0].kind = 'stale';
  assert.throws(() => buildDebugUiProtocol({ trace: staleTrace }), { code: 'RCL_DEBUG_TRACE_ROOT_MISMATCH' });
  const staleSession = structuredClone(first.session);
  staleSession.frames[0].eventKind = 'stale';
  assert.throws(() => buildDebugUiProtocol({ debugSession: staleSession }), { code: 'RCL_DEBUG_SESSION_ROOT_MISMATCH' });

  const directory = tmpdir('debug-ui-binding');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionPath = path.join(directory, 'debug-session.json');
  const output = path.join(directory, 'reports');
  fs.writeFileSync(sessionPath, JSON.stringify(first.session));
  fs.writeFileSync(path.join(directory, 'trace.json'), JSON.stringify(second.trace));
  const cli = path.join(PACKAGE_ROOT, 'src', 'cli.mjs');
  const command = spawnSync(process.execPath, [cli, 'debug-ui-protocol', sessionPath, output], { encoding: 'utf8' });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /RCL_DEBUG_UI_SESSION_TRACE_BINDING/u);
  assert.equal(fs.existsSync(output), false);
});

test('debug UI rejects stale or unrelated profiler and replay artifacts', t => {
  const source = 'reality Sidecars { facet value : Number = 3 }';
  const first = runDebugSession({ source, typeModuleSources: {} });
  const second = runExecutionTrace({ source, typeModuleSources: {}, watchpoints: [{ facet: 'value' }] });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.trace.programRoot, second.trace.programRoot);
  assert.notEqual(first.trace.traceRoot, second.trace.traceRoot);
  const profiler = buildProfilerReportFromTrace(first.trace);
  const replayBundle = buildReplayInputBundle(first.trace);
  const otherProfiler = buildProfilerReportFromTrace(second.trace);
  const otherReplayBundle = buildReplayInputBundle(second.trace);
  const options = { debugSession: first.session, profiler, replayBundle };
  assert.equal(buildDebugUiProtocol(options).profilerRoot, profiler.profilerRoot);
  assert.equal(buildDebugUiProtocol(options).replayBundleRoot, replayBundle.bundleRoot);
  for (const rejected of [otherProfiler, { ...profiler, totalCostUnits: profiler.totalCostUnits + 1 }]) {
    assert.throws(() => buildDebugUiProtocol({ ...options, profiler: rejected }), { code: 'RCL_DEBUG_UI_PROFILER_BINDING' });
  }
  for (const rejected of [otherReplayBundle, { ...replayBundle, eventCount: replayBundle.eventCount + 1 }]) {
    assert.throws(() => buildDebugUiProtocol({ ...options, replayBundle: rejected }), { code: 'RCL_DEBUG_UI_REPLAY_BUNDLE_BINDING' });
  }

  const directory = tmpdir('debug-ui-related-reports');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionPath = path.join(directory, 'debug-session.json');
  const profilePath = path.join(directory, 'profiler-report.json');
  const bundlePath = path.join(directory, 'replay-input-bundle.json');
  const output = path.join(directory, 'reports');
  fs.writeFileSync(sessionPath, JSON.stringify(first.session));
  fs.writeFileSync(profilePath, JSON.stringify(profiler));
  fs.writeFileSync(bundlePath, JSON.stringify(otherReplayBundle));
  const args = [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'debug-ui-protocol', sessionPath, output];
  const rejected = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /RCL_DEBUG_UI_REPLAY_BUNDLE_BINDING/u);
  assert.equal(fs.existsSync(output), false);
  fs.writeFileSync(bundlePath, JSON.stringify(replayBundle));
  const accepted = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).replayBundleRoot, replayBundle.bundleRoot);
});

test('debug UI file export requires explicit evidence paths and checks discovered documents', t => {
  const built = runDebugSession({ source: 'reality Evidence { facet value : Number = 8 }', typeModuleSources: {} });
  assert.equal(built.ok, true);
  const directory = tmpdir('debug-ui-evidence');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionPath = path.join(directory, 'session.json');
  const tracePath = path.join(directory, 'bound-trace.json');
  const profilePath = path.join(directory, 'profiler-report.json');
  const output = path.join(directory, 'out');
  fs.writeFileSync(sessionPath, JSON.stringify(built.session));
  for (const option of ['tracePath', 'profilerPath', 'replayBundlePath']) {
    const missing = path.join(directory, 'missing.json');
    assert.throws(() => buildDebugUiProtocolFromFiles(sessionPath, output, { [option]: missing }), { code: 'ENOENT', path: missing });
    assert.equal(fs.existsSync(output), false);
  }
  fs.writeFileSync(profilePath, 'null');
  assert.throws(() => buildDebugUiProtocolFromFiles(sessionPath, output), { code: 'RCL_DEBUG_UI_EVIDENCE_INVALID' });
  assert.equal(fs.existsSync(output), false);
  fs.rmSync(profilePath);
  assert.equal(buildDebugUiProtocolFromFiles(sessionPath).sessionRoot, built.session.sessionRoot);

  fs.writeFileSync(tracePath, JSON.stringify(built.trace));
  const extended = buildDebugUiProtocolFromFiles(sessionPath, output, { tracePath });
  assert.equal(extended.traceRoot, built.trace.traceRoot);
  assert.ok(extended.profilerRoot);
  assert.ok(extended.replayBundleRoot);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'debug-ui-protocol.json'), 'utf8')).protocolRoot, extended.protocolRoot);
});

test('P4.2 Profiler Debug UI integrated run links trace, session, profiler, bundle and protocol roots', () => {
  const result = runProfilerDebugUi({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES, debugConfig: DEBUG_CONFIG });
  assert.equal(result.ok, true);
  assert.equal(result.replayVerification.ok, true);
  assert.equal(result.debugUiProtocol.profilerRoot, result.profiler.profilerRoot);
  assert.equal(result.debugUiProtocol.replayBundleRoot, result.replayBundle.bundleRoot);
  assert.equal(result.profiler.traceRoot, result.trace.traceRoot);
  assert.equal(result.session.traceRoot, result.trace.traceRoot);
});

test('P4.2 profile-run and debug-ui-protocol CLI write verifiable JSON reports', () => {
  const out = tmpdir('profile-run');
  const sourcePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'src', 'app.rcl');
  const typePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'types');
  const configPath = path.join(PACKAGE_ROOT, 'examples', 'debug-session', 'debug-config.json');
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'profile-run', sourcePath, typePath, out, configPath], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.version, RCL_PROFILER_DEBUG_UI_VERSION);
  assert.equal(fs.existsSync(path.join(out, 'profiler-report.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'flamegraph.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'replay-input-bundle.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'debug-ui-protocol.json')), true);
  assert.ok(payload.totalCostUnits > 0);

  const uiOut = tmpdir('debug-ui-protocol');
  const ui = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'debug-ui-protocol', path.join(out, 'debug-session.json'), uiOut], { encoding: 'utf8' });
  assert.equal(ui.status, 0, ui.stderr);
  const uiPayload = JSON.parse(ui.stdout);
  assert.equal(uiPayload.format, RCL_DEBUG_UI_PROTOCOL_FORMAT);
  assert.equal(uiPayload.capabilities.profiler, true);
  assert.equal(fs.existsSync(path.join(uiOut, 'debug-ui-protocol.json')), true);
});

test('profile-run profiles the source and type files supplied on the command line', (t) => {
  const root = tmpdir('profile-file-input');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'app.rcl');
  const typePath = path.join(root, 'core.rcltype');
  const outputDir = path.join(root, 'reports');
  const source = 'reality ProfiledFile { facet label : core.Name = "source" }';
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(typePath, 'module core\nexport alias Name = Text\n');
  const cli = path.join(PACKAGE_ROOT, 'src', 'cli.mjs');
  const run = spawnSync(process.execPath, [cli, 'profile-run', sourcePath, typePath, outputDir], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.program, 'ProfiledFile');

  fs.writeFileSync(typePath, 'module core\nimport absent\n');
  const failed = spawnSync(process.execPath, [cli, 'profile-run', sourcePath, typePath, path.join(root, 'failure')], { encoding: 'utf8' });
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(JSON.parse(failed.stdout).diagnostics[0].code, 'RCL_MODULE_MISSING');
  assert.equal(fs.existsSync(path.join(root, 'failure')), false);
});

test('P4.2 replay-bundle CLI writes bundle and verification reports from a trace file', () => {
  const runOut = tmpdir('profile-run-for-bundle');
  const sourcePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'src', 'app.rcl');
  const typePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'types');
  const profileRun = writeProfilerDebugUiReports(sourcePath, typePath, runOut, { debugConfig: DEBUG_CONFIG });
  assert.equal(profileRun.ok, true);
  const bundleOut = tmpdir('replay-bundle');
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'replay-bundle', path.join(runOut, 'trace.json'), bundleOut], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.deterministicReplay, true);
  assert.equal(fs.existsSync(path.join(bundleOut, 'replay-input-bundle.json')), true);
  assert.equal(fs.existsSync(path.join(bundleOut, 'replay-bundle-verification.json')), true);

  const invalid = JSON.parse(fs.readFileSync(path.join(runOut, 'trace.json'), 'utf8'));
  invalid.traceRoot = '0'.repeat(64);
  const invalidPath = path.join(runOut, 'invalid-trace.json');
  fs.writeFileSync(invalidPath, JSON.stringify(invalid));
  const failure = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'replay-bundle', invalidPath, bundleOut], { encoding: 'utf8' });
  assert.equal(failure.status, 1, failure.stderr);
  const report = JSON.parse(failure.stdout);
  assert.equal(report.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(report.verificationPath, 'utf8')).checks.deterministicReplay, false);
});

test('P4.2 profiler-demo and debug-ui-demo return compact evidence', () => {
  const profilerDemo = runProfilerDemo();
  assert.equal(profilerDemo.ok, true);
  assert.equal(profilerDemo.version, RCL_PROFILER_DEBUG_UI_VERSION);
  assert.equal(profilerDemo.format, RCL_PROFILER_REPORT_FORMAT);
  assert.ok(profilerDemo.topHotPath.length > 0);
  const uiDemo = runDebugUiDemo();
  assert.equal(uiDemo.ok, true);
  assert.equal(uiDemo.format, RCL_DEBUG_UI_PROTOCOL_FORMAT);
  assert.equal(uiDemo.capabilities.profiler, true);
  assert.equal(uiDemo.capabilities.replayBundle, true);
  assert.ok(uiDemo.messageCount >= 8);
});
