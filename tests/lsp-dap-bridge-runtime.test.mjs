import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tryCompileReality } from '../src/compiler.mjs';
import {
  DEFAULT_DEBUG_REPLAY_SOURCE,
  DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
  RCL_IDE_BRIDGE_VERSION,
  RCL_LSP_INDEX_FORMAT,
  RCL_LSP_QUERY_REPORT_FORMAT,
  RCL_DAP_BRIDGE_FORMAT,
  RCL_IDE_BRIDGE_REPORT_FORMAT,
  buildLspIndex,
  queryLspIndex,
  runDebugSession,
  buildDebugSessionFromTrace,
  buildDebugUiProtocol,
  buildDapBridge,
  buildIdeBridge,
  writeLspIndexReports,
  writeDapBridgeReports,
  writeIdeBridgeReports,
  runLspDemo,
  runDapDemo,
} from '../src/index.mjs';

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function tmpdir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rcl-${name}-`));
}

const DEBUG_CONFIG = {
  stopOnEntry: true,
  breakpoints: [
    { id: 'bp-session', kind: 'facet', facet: 'app.session' },
    { id: 'bp-login-ref-semantic', kind: 'semantic-node', semanticNodeId: 'facet:app.loginRef' },
  ],
  watchExpressions: [
    { id: 'watch-session', kind: 'facet', facet: 'app.session' },
  ],
};

test('P4.3 LSP Index builds source-map-backed symbols, hovers, definitions and semantic tokens', () => {
  const result = buildLspIndex({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES, sourceFile: 'examples/debug-replay/src/app.rcl' });
  assert.equal(result.ok, true);
  const index = result.lspIndex;
  assert.equal(index.format, RCL_LSP_INDEX_FORMAT);
  assert.equal(index.version, RCL_IDE_BRIDGE_VERSION);
  assert.equal(index.capabilities.hoverProvider, true);
  assert.equal(index.capabilities.definitionProvider, true);
  assert.equal(index.capabilities.semanticTokensProvider, true);
  assert.ok(index.documentSymbols.some(symbol => symbol.name === 'app.session'));
  assert.ok(index.workspaceSymbols.some(symbol => symbol.name === 'app.payloadViaRef'));
  assert.ok(index.semanticTokens.data.length > 0);
  assert.equal(index.hoverIndex['app.session'].contents.kind, 'markdown');
  assert.equal(index.definitionIndex['app.loginRef'].uri.startsWith('file://') || index.definitionIndex['app.loginRef'].uri.startsWith('rcl://'), true);
  assert.ok(index.indexRoot);
});

test('P4.3 LSP Query reports are deterministic and cover hover, definition, symbols, diagnostics and completion', () => {
  const { lspIndex } = buildLspIndex({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES });
  const hoverA = queryLspIndex(lspIndex, { kind: 'hover', facet: 'app.session' });
  const hoverB = queryLspIndex(JSON.parse(JSON.stringify(lspIndex)), { kind: 'hover', facet: 'app.session' });
  assert.equal(hoverA.format, RCL_LSP_QUERY_REPORT_FORMAT);
  assert.equal(hoverA.ok, true);
  assert.equal(hoverA.queryRoot, hoverB.queryRoot);
  const definition = queryLspIndex(lspIndex, { kind: 'definition', semanticNodeId: 'facet:app.loginRef' });
  assert.equal(definition.ok, true);
  const symbols = queryLspIndex(lspIndex, { kind: 'documentSymbols' });
  assert.equal(symbols.result.length, lspIndex.documentSymbols.length);
  const diagnostics = queryLspIndex(lspIndex, { kind: 'diagnostics' });
  assert.deepEqual(diagnostics.result, []);
  const completion = queryLspIndex(lspIndex, { kind: 'completion', prefix: 'app.' });
  assert.ok(completion.result.some(item => item.label === 'app.session'));
});

test('LSP queries reject a persisted index containing invalid UTF-8', (t) => {
  const root = tmpdir('index-encoding');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const indexPath = path.join(root, 'index.json');
  const built = buildLspIndex({
    source: 'reality Editor { facet value : Number = 1 }',
    sourceFile: path.join(root, 'Editor \uFFFD.rcl'),
    typeModuleSources: {},
  });
  assert.equal(built.ok, true);
  const encoded = JSON.stringify(built.lspIndex);
  assert.ok(encoded.includes('\uFFFD'));
  fs.writeFileSync(indexPath, encoded);
  const query = { kind: 'hover', facet: 'value' };
  assert.equal(queryLspIndex(indexPath, query).ok, true);

  const [before, ...after] = encoded.split('\uFFFD');
  fs.writeFileSync(indexPath, Buffer.concat([Buffer.from(before), Buffer.from([0x80]), Buffer.from(after.join('\uFFFD'))]));
  assert.throws(() => queryLspIndex(indexPath, query), { code: 'RCL_JSON_UTF8_INVALID', filePath: indexPath });
});

test('P4.3 LSP Index emits diagnostic-only reports for invalid source', () => {
  const result = buildLspIndex({ source: 'reality Bad { facet x : Missing = 1 }', typeModuleSources: {} });
  assert.equal(result.ok, false);
  assert.equal(result.lspIndex.format, RCL_LSP_INDEX_FORMAT);
  assert.equal(result.lspIndex.capabilities.diagnosticsProvider, true);
  assert.equal(result.lspIndex.capabilities.hoverProvider, false);
  assert.ok(result.lspIndex.diagnostics.length >= 1);
  const diagnosticReport = queryLspIndex(result.lspIndex, { kind: 'diagnostics' });
  assert.ok(diagnosticReport.result.some(item => item.code === 'RCL_TYPE_REFERENCE_MISSING'));
});

test('LSP keeps the same document URI across invalid and repaired inline source', () => {
  const named = path.join(PACKAGE_ROOT, 'editor document.rcl');
  const cases = [
    [undefined, 'rcl://memory/debug-replay.rcl', 'debug-replay.rcl'],
    [named, pathToFileURL(named).href, 'editor document.rcl'],
    [pathToFileURL(named).href, pathToFileURL(named).href, 'editor document.rcl'],
    [String.raw`C:\remote\editor document.rcl`, 'file:///C:/remote/editor%20document.rcl', 'editor document.rcl'],
    [String.raw`\\server\share\editor document.rcl`, 'file://server/share/editor%20document.rcl', 'editor document.rcl'],
    ['/recorded/src/example file.rcl', 'file:///recorded/src/example%20file.rcl', 'example file.rcl'],
  ];
  for (const [sourceFile, uri, name] of cases) {
    const options = { sourceFile, typeModuleSources: {} };
    const emptied = buildLspIndex({ source: '', ...options });
    const broken = buildLspIndex({ source: 'reality Editor { facet value : Number = 1', ...options });
    const repaired = buildLspIndex({ source: 'reality Editor { facet value : Number = 1 }', ...options });
    assert.equal(emptied.ok, false);
    assert.equal(emptied.lspIndex.document.uri, uri);
    assert.equal(emptied.lspIndex.document.lineCount, 1);
    assert.equal(emptied.lspIndex.document.textRoot, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(broken.ok, false);
    assert.equal(repaired.ok, true);
    assert.equal(broken.lspIndex.document.uri, uri);
    assert.equal(broken.lspIndex.diagnostics[0].data.uri, uri);
    assert.equal(repaired.lspIndex.document.uri, uri);
    assert.equal(repaired.lspIndex.document.name, name);
    assert.equal(repaired.lspIndex.definitionIndex.value.uri, uri);
  }
  const demo = buildLspIndex();
  assert.equal(demo.ok, true);
  assert.equal(demo.lspIndex.document.uri, pathToFileURL(path.join(PACKAGE_ROOT, 'examples/debug-replay/src/app.rcl')).href);
});

test('LSP syntax diagnostics use the raw source range, including UTF-16 and EOF', () => {
  const prefix = 'reality Bad {\r\n  facet label : Text = "🦊" ';
  const start = { line: 1, character: prefix.split('\n').at(-1).length };
  const cases = [
    ['bogus\r\n}', { line: 1, character: start.character + 'bogus'.length }],
    ['"wrong🦊\r\n token" }', { line: 2, character: ' token"'.length }],
    ['', start],
    ['@ }', { line: 1, character: start.character + 1 }],
    ['🦊 }', { line: 1, character: start.character + 2 }],
    ['"unfinished\r\n🦊', { line: 2, character: '🦊'.length }],
    ['1e999 }', { line: 1, character: start.character + '1e999'.length }],
  ];
  for (const [suffix, end] of cases) {
    const { ok, lspIndex } = buildLspIndex({ source: prefix + suffix, typeModuleSources: {} });
    assert.equal(ok, false, suffix);
    const { result } = queryLspIndex(lspIndex, { kind: 'diagnostics' });
    assert.equal(result.length, 1, suffix);
    assert.equal(result[0].code, 'RCL_SYNTAX_ERROR', suffix);
    assert.deepEqual(result[0].range, { start, end }, suffix);
  }
});

test('LSP type-check diagnostics identify the declaration type and unresolved path', () => {
  const source = [
    'reality Bad {',
    '  facet text : Text = "🦊" facet count : Missing = 1',
    '  facet y : Number = missing.path',
    '}',
  ].join('\r\n');
  const { ok, lspIndex } = buildLspIndex({ source, typeModuleSources: {} });
  assert.equal(ok, false);
  assert.ok(tryCompileReality(source, { typeModuleSources: {} }).diagnostics.every(item => !Object.hasOwn(item, 'sourceRange')));
  const { result } = queryLspIndex(lspIndex, { kind: 'diagnostics' });
  const lines = source.split('\r\n');
  for (const [code, text, line] of [
    ['RCL_TYPE_REFERENCE_MISSING', 'Missing', 1],
    ['RCL_FACET_INITIAL_TYPE', 'count', 1],
    ['RCL_NAME_UNKNOWN', 'missing.path', 2],
  ]) {
    const character = lines[line].indexOf(text);
    assert.deepEqual(result.find(item => item.code === code)?.range, {
      start: { line, character },
      end: { line, character: character + text.length },
    });
  }
});

test('LSP type-module diagnostics retain the module URI and its reported range', () => {
  const source = 'reality Valid { facet value : Number = 1 }';
  const moduleName = 'bad module.rcltype';
  const typeSource = 'module bad\n\nexport alias Value = Unknown';
  const directory = tmpdir('lsp-type-module');
  const file = path.join(directory, moduleName);
  try {
    fs.writeFileSync(file, typeSource);
    for (const [input, uri] of [
      [{ typePath: directory }, pathToFileURL(file).href],
      [{ typePath: file }, pathToFileURL(file).href],
      [{ typeModuleSources: { [moduleName]: typeSource } }, 'rcl://memory/bad%20module.rcltype'],
      [{ typeModuleSources: { [String.raw`C:\remote\bad module.rcltype`]: typeSource } }, 'file:///C:/remote/bad%20module.rcltype'],
      [{ typeModuleSources: { 'file://server/share/bad%20module.rcltype': typeSource } }, 'file://server/share/bad%20module.rcltype'],
    ]) {
      const { ok, lspIndex } = buildLspIndex({ source, sourceFile: 'app.rcl', ...input });
      assert.equal(ok, false);
      const { result } = queryLspIndex(lspIndex, { kind: 'diagnostics' });
      const diagnostic = result.find(item => item.code === 'RCL_TYPE_REFERENCE_MISSING');
      assert.equal(diagnostic.data.uri, uri);
      assert.deepEqual(diagnostic.range, { start: { line: 2, character: 20 }, end: { line: 2, character: 21 } });
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('LSP reports malformed UTF-8 against the file that contains it', (t) => {
  const root = tmpdir('lsp-utf8');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'app.rcl');
  const typeDir = path.join(root, 'types');
  const modulePath = path.join(typeDir, 'core.rcltype');
  const source = 'reality Editor { facet value : Number = 1 }\r\n# Valid \uFFFD\r\n';
  const module = 'module core\r\nexport alias Name = Text\r\n';
  const badBytes = Buffer.from([0x23, 0x20, 0x80, 0x0a]);
  fs.mkdirSync(typeDir);
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(modulePath, module);
  assert.equal(buildLspIndex({ sourcePath, typePath: typeDir }).ok, true);

  for (const [invalidFile, typePath, repaired] of [
    [sourcePath, typeDir, source],
    [modulePath, modulePath, module],
    [modulePath, typeDir, module],
  ]) {
    fs.appendFileSync(invalidFile, badBytes);
    const built = buildLspIndex({ sourcePath, typePath });
    assert.equal(built.ok, false);
    assert.equal(built.lspIndex.programRoot, null);
    assert.equal(built.lspIndex.document.uri, pathToFileURL(sourcePath).href);
    const { result: [diagnostic] } = queryLspIndex(built.lspIndex, { kind: 'diagnostics' });
    assert.equal(diagnostic.code, 'RCL_SOURCE_UTF8_INVALID');
    assert.equal(diagnostic.data.uri, pathToFileURL(invalidFile).href);
    fs.writeFileSync(invalidFile, repaired);
  }

  const nested = path.join(typeDir, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'ignored.rcltype'), badBytes);
  assert.equal(buildLspIndex({ sourcePath, typePath: typeDir }).ok, true);

  fs.appendFileSync(modulePath, badBytes);
  const cli = path.join(PACKAGE_ROOT, 'src', 'cli.mjs');
  const out = path.join(root, 'lsp-index');
  const lsp = spawnSync(process.execPath, [cli, 'lsp-index', sourcePath, typeDir, out], { encoding: 'utf8' });
  assert.equal(lsp.status, 1, lsp.stderr);
  const report = JSON.parse(lsp.stdout);
  assert.equal(report.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(report.diagnosticsPath, 'utf8'))[0].code, 'RCL_SOURCE_UTF8_INVALID');

  const ideOut = path.join(root, 'ide-bridge');
  const ide = spawnSync(process.execPath, [cli, 'ide-bridge', sourcePath, typeDir, ideOut], { encoding: 'utf8' });
  assert.equal(ide.status, 1, ide.stderr);
  assert.equal(JSON.parse(ide.stdout).diagnostics[0].code, 'RCL_SOURCE_UTF8_INVALID');
  assert.equal(fs.existsSync(ideOut), false);
});

test('P4.3 DAP Bridge exposes trace-backed initialize, breakpoints, stack, scopes, variables and step plan', () => {
  const sessionResult = runDebugSession({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES, debugConfig: DEBUG_CONFIG }, { debugConfig: DEBUG_CONFIG });
  assert.equal(sessionResult.ok, true);
  const bridge = buildDapBridge(sessionResult.session);
  assert.equal(bridge.format, RCL_DAP_BRIDGE_FORMAT);
  assert.equal(bridge.version, RCL_IDE_BRIDGE_VERSION);
  assert.equal(bridge.capabilities.adapterID, 'rcl-dap-bridge-seed');
  assert.ok(bridge.stackFrames.length > 0);
  assert.ok(bridge.breakpoints.length >= 2);
  assert.ok(bridge.variables.some(item => item.name === 'app.session'));
  assert.ok(bridge.messages.some(item => item.command === 'stackTrace'));
  assert.ok(bridge.stepRequestPlan.some(item => item.command === 'next'));
  assert.ok(bridge.bridgeRoot);
});

test('DAP verifies trace-bound breakpoints and preserves the distinction between binding and hits', () => {
  const source = 'reality Breakpoints {\n facet answer : Number = 42\n}';
  const sourceFile = path.join(PACKAGE_ROOT, 'Breakpoints.rcl');
  const debugConfig = { breakpoints: [
    { id: 'present', kind: 'facet', facet: 'answer' },
    { id: 'absent', kind: 'facet', facet: 'not.present' },
    { id: 'disabled', kind: 'facet', facet: 'answer', enabled: false },
    { id: 'conditional', kind: 'facet', facet: 'answer', condition: { op: 'event-kind-equals', eventKind: 'never-occurs' } },
    { id: 'semantic-alias', kind: 'semantic', semanticNodeId: 'facet:answer' },
    { id: 'location-alias', kind: 'location', file: sourceFile, line: 2 },
    { id: 'invalid-location', kind: 'source-location', location: { file: sourceFile, line: 99 } },
  ] };
  const built = runDebugSession({ source, sourceFile, typeModuleSources: {}, debugConfig });
  assert.equal(built.ok, true);
  const session = JSON.parse(JSON.stringify(built.session));
  const hits = new Set(session.frames.flatMap(frame => frame.breakHits.map(hit => hit.id)));
  const bridge = buildDapBridge(session);
  const rows = Object.fromEntries(bridge.breakpoints.map(row => [row.data.rclBreakpointId, row]));
  for (const id of ['present', 'conditional', 'semantic-alias', 'location-alias']) {
    assert.equal(rows[id].verified, true, id);
    assert.equal(rows[id].line, 2, id);
    assert.equal(rows[id].source.path, sourceFile, id);
  }
  assert.ok(hits.has('present'));
  assert.ok(!hits.has('conditional'));
  assert.notEqual(rows.present.message, rows.conditional.message);
  for (const id of ['absent', 'disabled', 'invalid-location']) {
    assert.equal(rows[id].verified, false, id);
    assert.equal(rows[id].source, null, id);
  }
  assert.equal(rows.absent.line, undefined);
  assert.equal(rows.disabled.line, undefined);
  assert.equal(rows['invalid-location'].line, 99);
  assert.deepEqual(bridge.messages.find(message => message.command === 'setBreakpoints').body.breakpoints, bridge.breakpoints);
});

test('DAP and the debugger reject empty breakpoint selectors while preserving zero and partial locations', () => {
  const breakpoints = [
    { id: 'index', kind: 'rbc-instruction', instructionIndex: 0 },
    { id: 'string-index', kind: 'rbc-instruction', instructionIndex: '0' },
    { id: 'file-only', kind: 'source-location', location: { file: 'program.rcl' } },
    { id: 'line-only', kind: 'source-location', location: { line: 2 } },
    { id: 'null-index', kind: 'rbc-instruction', instructionIndex: null },
    { id: 'blank-index', kind: 'rbc-instruction', instructionIndex: ' ' },
    { id: 'boolean-index', kind: 'rbc-instruction', instructionIndex: false },
    { id: 'empty-location', kind: 'source-location', location: {} },
  ];
  const source = 'reality EmptySelector {\n facet value : Number = 7\n}';
  const built = runDebugSession({ source, sourceFile: 'program.rcl', typeModuleSources: {}, debugConfig: { breakpoints } });
  assert.equal(built.ok, true);
  const hits = new Set(built.session.frames.flatMap(frame => frame.breakHits.map(hit => hit.id)));
  const expected = ['file-only', 'index', 'line-only', 'string-index'];
  const verified = buildDapBridge(built.session).breakpoints.filter(item => item.verified).map(item => item.data.rclBreakpointId);
  assert.deepEqual([...hits].sort(), expected);
  assert.deepEqual(verified.sort(), expected);
});

test('DAP preserves recorded source paths independently of the exporting platform', t => {
  const directory = tmpdir('dap-source-paths');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = 'reality RecordedSource {\n facet value : Number = 5\n}';
  const debugConfig = { breakpoints: [{ id: 'value', facet: 'value' }] };
  const cases = [
    [String.raw`C:\projects\rcl\example.rcl`, String.raw`C:\projects\rcl\example.rcl`, 'example.rcl'],
    [String.raw`\\share\rcl\example.rcl`, String.raw`\\share\rcl\example.rcl`, 'example.rcl'],
    ['file:///C:/projects/rcl/example%20file.rcl', String.raw`C:\projects\rcl\example file.rcl`, 'example file.rcl'],
    ['file://share/rcl/example%20file.rcl', String.raw`\\share\rcl\example file.rcl`, 'example file.rcl'],
    ['/recorded/src/example.rcl', '/recorded/src/example.rcl', 'example.rcl'],
    ['file:///recorded/src/example%20file.rcl', '/recorded/src/example file.rcl', 'example file.rcl'],
    [path.join('relative', 'example.rcl'), path.resolve('relative', 'example.rcl'), 'example.rcl'],
    [null, null, 'debug-replay.rcl'],
  ];
  for (const [sourceFile, expectedPath, expectedName] of cases) {
    const built = runDebugSession({ source, sourceFile, typeModuleSources: {}, debugConfig });
    assert.equal(built.ok, true);
    const sessionPath = path.join(directory, 'session.json');
    fs.writeFileSync(sessionPath, JSON.stringify(built.session));
    const report = writeDapBridgeReports(sessionPath, directory);
    const bridge = JSON.parse(fs.readFileSync(report.dapBridgePath, 'utf8'));
    const frame = bridge.stackFrames.find(frame => frame.data.facet === 'value');
    for (const location of [frame, bridge.breakpoints[0]]) {
      assert.equal(location.source.path, expectedPath, sourceFile ?? 'anonymous');
      assert.equal(location.source.name, expectedName, sourceFile ?? 'anonymous');
      assert.equal(location.line, 2);
    }
  }
});

test('DAP associates shared breakpoint IDs with the recorded selector and condition', () => {
  const debugConfig = { breakpoints: [
    { id: 'shared', facet: 'value' },
    { id: 'shared', facet: 'missing' },
    { id: 'shared', facet: 'value', condition: { op: 'event-kind-equals', eventKind: 'never-occurs' } },
  ] };
  const source = 'reality SharedId {\n facet value : Number = 5\n}';
  const built = runDebugSession({ source, sourceFile: 'SharedId.rcl', typeModuleSources: {}, debugConfig });
  assert.equal(built.ok, true);
  const [hit, missing, conditional] = buildDapBridge(built.session).breakpoints;
  assert.equal(hit.verified, true);
  assert.match(hit.message, /breakpoint hit/u);
  assert.equal(missing.verified, false);
  assert.equal(missing.source, null);
  assert.equal(conditional.verified, true);
  assert.equal(conditional.line, 2);
  assert.match(conditional.message, /breakpoint resolved/u);
});

test('DAP verifies the supplied protocol document and its debug session binding', t => {
  const first = runDebugSession({ source: 'reality First { facet value : Number = 1 }', typeModuleSources: {} });
  const second = runDebugSession({ source: 'reality Second { facet value : Number = 2 }', typeModuleSources: {} });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const debugUiProtocol = buildDebugUiProtocol({ debugSession: first.session, trace: first.trace });
  const otherSession = buildDebugSessionFromTrace(first.trace, { stopOnEntry: false });
  const mismatched = [
    buildDebugUiProtocol({ debugSession: otherSession, trace: first.trace }),
    buildDebugUiProtocol({ debugSession: second.session, trace: second.trace }),
  ];
  assert.equal(buildDapBridge(first.session, { debugUiProtocol }).debugUiProtocolRoot, debugUiProtocol.protocolRoot);
  for (const protocol of mismatched) {
    assert.throws(() => buildDapBridge(first.session, { debugUiProtocol: protocol }), { code: 'RCL_DAP_DEBUG_UI_PROTOCOL_BINDING' });
  }
  const stale = structuredClone(debugUiProtocol);
  stale.messages[0].success = false;
  assert.throws(() => buildDapBridge(first.session, { debugUiProtocol: stale }), { code: 'RCL_DEBUG_UI_PROTOCOL_ROOT_MISMATCH' });

  const directory = tmpdir('dap-protocol-binding');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sessionPath = path.join(directory, 'debug-session.json');
  const protocolPath = path.join(directory, 'debug-ui-protocol.json');
  const output = path.join(directory, 'reports');
  const cli = path.join(PACKAGE_ROOT, 'src', 'cli.mjs');
  const args = [cli, 'dap-bridge', sessionPath, output, protocolPath];
  fs.writeFileSync(sessionPath, JSON.stringify(first.session));
  let command = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /ENOENT/u);
  assert.equal(fs.existsSync(output), false);
  fs.writeFileSync(protocolPath, JSON.stringify(mismatched[0]));
  command = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /RCL_DAP_DEBUG_UI_PROTOCOL_BINDING/u);
  assert.equal(fs.existsSync(output), false);
  fs.writeFileSync(protocolPath, JSON.stringify(debugUiProtocol));
  command = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(command.status, 0, command.stderr);
  assert.equal(JSON.parse(command.stdout).debugUiProtocolRoot, debugUiProtocol.protocolRoot);
});

test('P4.3 IDE Bridge links LSP, DAP, profiler, replay and debug UI roots', () => {
  const result = buildIdeBridge({ source: DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: DEFAULT_DEBUG_REPLAY_TYPE_MODULES, debugConfig: DEBUG_CONFIG }, { debugConfig: DEBUG_CONFIG });
  assert.equal(result.ok, true);
  assert.equal(result.ideBridgeReport.format, RCL_IDE_BRIDGE_REPORT_FORMAT);
  assert.equal(result.ideBridgeReport.lspIndexRoot, result.lspIndex.indexRoot);
  assert.equal(result.ideBridgeReport.dapBridgeRoot, result.dapBridge.bridgeRoot);
  assert.equal(result.ideBridgeReport.debugUiProtocolRoot, result.debugUiProtocol.protocolRoot);
  assert.equal(result.ideBridgeReport.profilerRoot, result.profiler.profilerRoot);
  assert.equal(result.ideBridgeReport.replayBundleRoot, result.replayBundle.bundleRoot);
  assert.equal(result.ideBridgeReport.capabilities.liveLspServer, false);
  assert.equal(result.ideBridgeReport.capabilities.liveDapServer, false);
});

test('the IDE bridge indexes and runs the same captured source and type files', (t) => {
  const root = tmpdir('ide-source-identity');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourcePath = path.join(root, 'app.rcl');
  const typePath = path.join(root, 'core.rcltype');
  fs.writeFileSync(sourcePath, 'reality FileBackedEditor { facet label : core.Name = "source" }');
  fs.writeFileSync(typePath, 'module core\nexport alias Name = Text\n');
  const expected = buildLspIndex({ sourcePath, typePath });
  assert.equal(expected.ok, true);

  const changed = new Map([
    [sourcePath, 'reality Edited { facet other : Truth = true }'],
    [typePath, 'module core\nexport alias Name = Number\n'],
  ]);
  const readFile = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const captured = readFile(file, ...args);
    if (changed.has(file)) {
      fs.writeFileSync(file, changed.get(file));
      changed.delete(file);
    }
    return captured;
  });
  let result;
  try {
    result = buildIdeBridge({ sourcePath, typePath });
  } finally {
    read.mock.restore();
  }
  assert.equal(changed.size, 0);
  assert.equal(result.ok, true);
  const { programRoot, sourceMapRoot } = expected.lspIndex;
  for (const report of [result.lspIndex, result.trace, result.session, result.dapBridge, result.ideBridgeReport]) {
    assert.equal(report.program, 'FileBackedEditor');
    assert.equal(report.programRoot, programRoot);
  }
  assert.equal(result.trace.sourceMapRoot, sourceMapRoot);
  assert.equal(result.ideBridgeReport.sourceMapRoot, sourceMapRoot);
  assert.equal(result.replayVerification.ok, true);
  assert.equal(result.replayBundle.deterministicReplay, true);
  const current = buildLspIndex({ sourcePath, typePath });
  assert.equal(current.ok, true);
  assert.notEqual(current.lspIndex.programRoot, programRoot);
});

test('P4.3 lsp-index and lsp-query CLI write verifiable JSON reports', () => {
  const out = tmpdir('lsp-index');
  const queryOut = tmpdir('lsp-query');
  const sourcePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'src', 'app.rcl');
  const typePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'types');
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'lsp-index', sourcePath, typePath, out], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.format, RCL_LSP_INDEX_FORMAT);
  assert.equal(fs.existsSync(path.join(out, 'lsp-index.json')), true);
  assert.equal(fs.existsSync(path.join(out, 'lsp-document-symbols.json')), true);
  const query = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'lsp-query', path.join(out, 'lsp-index.json'), 'hover:app.session', queryOut], { encoding: 'utf8' });
  assert.equal(query.status, 0, query.stderr);
  const queryPayload = JSON.parse(query.stdout);
  assert.equal(queryPayload.format, RCL_LSP_QUERY_REPORT_FORMAT);
  assert.equal(queryPayload.ok, true);
  assert.equal(fs.existsSync(path.join(queryOut, 'lsp-query-report.json')), true);
  const semanticOut = path.join(queryOut, 'semantic');
  const semantic = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'lsp-query',
    path.join(out, 'lsp-index.json'), 'definition:semantic=facet:app.loginRef', semanticOut], { encoding: 'utf8' });
  assert.equal(semantic.status, 0, semantic.stderr);
  const semanticReport = JSON.parse(fs.readFileSync(path.join(semanticOut, 'lsp-query-report.json'), 'utf8'));
  assert.equal(semanticReport.ok, true);
  assert.equal(semanticReport.query.semanticNodeId, 'facet:app.loginRef');
  const index = JSON.parse(fs.readFileSync(path.join(out, 'lsp-index.json'), 'utf8'));
  assert.deepEqual(semanticReport.result, index.definitionIndex['app.loginRef']);
});

test('P4.3 dap-bridge CLI writes DAP-shaped bridge and message transcript', () => {
  const sessionOut = tmpdir('debug-session-for-dap');
  const dapOut = tmpdir('dap-bridge');
  const sourcePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'src', 'app.rcl');
  const typePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'types');
  const configPath = path.join(PACKAGE_ROOT, 'examples', 'debug-session', 'debug-config.json');
  const session = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'debug-session-run', sourcePath, typePath, sessionOut, configPath], { encoding: 'utf8' });
  assert.equal(session.status, 0, session.stderr);
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'dap-bridge', path.join(sessionOut, 'debug-session.json'), dapOut], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.format, RCL_DAP_BRIDGE_FORMAT);
  assert.equal(fs.existsSync(path.join(dapOut, 'dap-bridge.json')), true);
  assert.equal(fs.existsSync(path.join(dapOut, 'dap-messages.json')), true);
  assert.ok(payload.stackFrameCount > 0);
});

test('P4.3 ide-bridge CLI writes linked LSP/DAP/debug evidence reports', () => {
  const out = tmpdir('ide-bridge');
  const sourcePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'src', 'app.rcl');
  const typePath = path.join(PACKAGE_ROOT, 'examples', 'debug-replay', 'types');
  const configPath = path.join(PACKAGE_ROOT, 'examples', 'debug-session', 'debug-config.json');
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'cli.mjs'), 'ide-bridge', sourcePath, typePath, out, configPath], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const payload = JSON.parse(run.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.format, RCL_IDE_BRIDGE_REPORT_FORMAT);
  for (const file of ['lsp-index.json', 'dap-bridge.json', 'debug-ui-protocol.json', 'profiler-report.json', 'replay-input-bundle.json', 'ide-bridge-report.json']) {
    assert.equal(fs.existsSync(path.join(out, file)), true, file);
  }
  assert.ok(payload.lspIndexRoot);
  assert.ok(payload.dapBridgeRoot);
  assert.ok(payload.ideBridgeRoot);
});

test('P4.3 lsp-demo and dap-demo return compact bridge evidence', () => {
  const lspDemo = runLspDemo();
  assert.equal(lspDemo.ok, true);
  assert.equal(lspDemo.version, RCL_IDE_BRIDGE_VERSION);
  assert.equal(lspDemo.format, RCL_LSP_INDEX_FORMAT);
  assert.ok(lspDemo.symbolCount > 0);
  assert.ok(lspDemo.semanticTokenCount > 0);
  const dapDemo = runDapDemo();
  assert.equal(dapDemo.ok, true);
  assert.equal(dapDemo.format, RCL_DAP_BRIDGE_FORMAT);
  assert.ok(dapDemo.stackFrameCount > 0);
  assert.ok(dapDemo.messageCount >= 8);
});
