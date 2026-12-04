import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { parseDebugSourcePath } from './debug-source-path.mjs';
import { buildFacetOccurrences } from './lsp-facet-occurrences.mjs';
import { compileReality } from './compiler.mjs';
import { RCLError } from './errors.mjs';
import { getTokenSourceRange, lexReality } from './lexer.mjs';
import { decodeUtf8, readUtf8File, readUtf8JsonFile } from './utf8-file.mjs';
import {
  DEFAULT_DEBUG_REPLAY_SOURCE,
  DEFAULT_DEBUG_REPLAY_TYPE_MODULES,
  buildSourceMapRuntime,
} from './debug-replay-runtime.mjs';
import {
  matchBreakpointShape,
  runDebugSession,
  verifyDebugSessionDocument,
} from './debug-session-runtime.mjs';
import {
  buildDebugUiProtocol,
  runProfilerDebugUi,
  verifyDebugUiProtocolDocument,
} from './profiler-debug-ui-runtime.mjs';

export const RCL_IDE_BRIDGE_VERSION = '0.41.0-alpha.1';
export const RCL_LSP_INDEX_FORMAT = 'rcl.lsp-index.v0.41';
export const RCL_LSP_QUERY_REPORT_FORMAT = 'rcl.lsp-query-report.v0.41';
export const RCL_DAP_BRIDGE_FORMAT = 'rcl.dap-bridge.v0.41';
export const RCL_IDE_BRIDGE_REPORT_FORMAT = 'rcl.ide-bridge-report.v0.41';
export const RCL_FACET_RENAME_PREVIEW_FORMAT = 'rcl.facet-rename-preview.v1';

export const RCL_LSP_SEMANTIC_TOKEN_TYPES = Object.freeze([
  'namespace',
  'type',
  'property',
  'variable',
  'function',
  'keyword',
  'string',
  'number',
  'operator',
]);
export const RCL_LSP_SEMANTIC_TOKEN_MODIFIERS = Object.freeze(['declaration', 'modification']);

function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sortJson(item)]));
}

function stableJson(value) {
  return JSON.stringify(sortJson(value));
}

function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex');
}

function readJson(pathname, fallback = null) {
  if (!pathname) return fallback;
  return readUtf8JsonFile(pathname);
}

function readText(pathname, fallback = '') {
  return pathname ? readUtf8File(pathname) : fallback;
}

function isExistingPath(value) {
  return typeof value === 'string' && value.length > 0 && fs.existsSync(value);
}

function sourceUri(sourcePath, sourceFile = null) {
  const p = sourcePath ?? sourceFile;
  if (!p) return 'rcl://memory/debug-replay.rcl';
  try {
    const recorded = parseDebugSourcePath(p);
    const pathStyle = recorded.pathStyle ?? path;
    return pathToFileURL(pathStyle.resolve(recorded.file), { windows: pathStyle === path.win32 }).href;
  } catch {
    return `rcl://source/${encodeURIComponent(String(p))}`;
  }
}

function sourceNameFromUri(uri) {
  if (!uri) return 'debug-replay.rcl';
  if (uri.startsWith('file://')) {
    try {
      const { file, pathStyle } = parseDebugSourcePath(uri);
      return pathStyle.basename(file);
    } catch { return path.basename(uri); }
  }
  return path.basename(uri) || 'debug-replay.rcl';
}

function lspPosition(location) {
  return {
    line: Math.max(0, Number(location?.line ?? 1) - 1),
    character: Math.max(0, Number(location?.column ?? 1) - 1),
  };
}

function lspRange(location, length = 1) {
  const start = lspPosition(location);
  return {
    start,
    end: {
      line: start.line,
      character: start.character + Math.max(1, Number(length) || 1),
    },
  };
}

function protocolLocation(uri, source, length = 1) {
  return {
    uri,
    range: lspRange(source, length),
  };
}

function containsPosition(range, position) {
  if (!range || !position) return false;
  if (!Number.isInteger(position.line) || !Number.isInteger(position.character) || position.line < 0 || position.character < 0) return false;
  if (position.line < range.start.line || position.line > range.end.line) return false;
  if (position.line === range.start.line && position.character < range.start.character) return false;
  if (position.line === range.end.line && position.character >= range.end.character) return false;
  return true;
}

function normalizeSourceInput(sourceOrOptions, options = {}) {
  if (typeof sourceOrOptions === 'string') return { sourcePath: sourceOrOptions, ...options };
  return { ...(sourceOrOptions ?? {}) };
}

function readTypeSources(typePath) {
  if (!typePath) return DEFAULT_DEBUG_REPLAY_TYPE_MODULES;
  const stat = fs.statSync(typePath);
  if (stat.isDirectory()) {
    return Object.fromEntries(fs.readdirSync(typePath)
      .filter(name => name.endsWith('.rcltype'))
      .sort((a, b) => a.localeCompare(b))
      .map(name => [name, readUtf8File(path.join(typePath, name))]));
  }
  return { [path.basename(typePath)]: readUtf8File(typePath) };
}

function syntaxDiagnosticRange(source, location) {
  try {
    const token = lexReality(source, { sourceRanges: true }).find(({ line, column }) =>
      line === location.line && column === location.column);
    return getTokenSourceRange(token);
  } catch (error) {
    if (error.code !== 'RCL_SYNTAX_ERROR') throw error;
    return error.sourceRange;
  }
}

function diagnosticToLsp(diagnostic, index, { uri, source, typeDirectory }) {
  const moduleLocation = diagnostic?.location?.modulePath ? diagnostic.location : null;
  const syntaxError = !moduleLocation && diagnostic?.code === 'RCL_SYNTAX_ERROR';
  const location = moduleLocation ?? (syntaxError ? diagnostic.details : diagnostic);
  const sourceRange = moduleLocation ? null : diagnostic?.sourceRange
    ?? (syntaxError && location ? syntaxDiagnosticRange(source, location) : null);
  if (diagnostic?.filePath) {
    uri = sourceUri(diagnostic.filePath);
  } else if (moduleLocation) {
    const { modulePath } = moduleLocation;
    if (modulePath.startsWith('file://') || parseDebugSourcePath(modulePath).pathStyle) uri = sourceUri(modulePath);
    else if (typeDirectory) uri = sourceUri(path.resolve(typeDirectory, modulePath));
    else uri = `rcl://memory/${encodeURIComponent(modulePath)}`;
  }
  return {
    source: 'rcl',
    code: diagnostic?.code ?? `RCL_DIAGNOSTIC_${index}`,
    message: diagnostic?.message ?? String(diagnostic ?? 'RCL diagnostic'),
    severity: 1,
    range: sourceRange ? { start: sourceRange.start, end: sourceRange.end } : lspRange(location, moduleLocation?.length),
    data: {
      uri,
      nodeKind: diagnostic?.nodeKind ?? null,
      typeSource: diagnostic?.typeSource ?? null,
    },
  };
}

function tokenTypeIndex(type) {
  const index = RCL_LSP_SEMANTIC_TOKEN_TYPES.indexOf(type);
  return index < 0 ? RCL_LSP_SEMANTIC_TOKEN_TYPES.indexOf('variable') : index;
}

function semanticToken(line, character, length, tokenType, tokenModifiers = 0, semanticNodeId = null) {
  return {
    line,
    character,
    length: Math.max(1, length),
    tokenType,
    tokenTypeIndex: tokenTypeIndex(tokenType),
    tokenModifiers,
    semanticNodeId,
  };
}

function encodeSemanticTokens(tokens) {
  const sorted = [...tokens].sort((a, b) => a.line - b.line || a.character - b.character || a.tokenTypeIndex - b.tokenTypeIndex);
  const data = [];
  let prevLine = 0;
  let prevChar = 0;
  for (const token of sorted) {
    const deltaLine = token.line - prevLine;
    const deltaStart = deltaLine === 0 ? token.character - prevChar : token.character;
    data.push(deltaLine, deltaStart, token.length, token.tokenTypeIndex, token.tokenModifiers ?? 0);
    prevLine = token.line;
    prevChar = token.character;
  }
  return data;
}

function buildSymbolFromFacet(uri, facet) {
  const range = lspRange(facet.source, facet.path.length);
  return {
    name: facet.path,
    detail: facet.canonicalType ?? facet.declaredType ?? null,
    kind: 13,
    tags: [],
    deprecated: false,
    range,
    selectionRange: range,
    data: {
      uri,
      facet: facet.path,
      semanticNodeId: facet.semanticNodeId,
      declaredType: facet.declaredType ?? null,
      canonicalType: facet.canonicalType ?? null,
      expressionKind: facet.expressionKind ?? null,
      constructor: facet.constructor ?? null,
    },
  };
}

function buildHoverForFacet(index, facet) {
  return {
    contents: {
      kind: 'markdown',
      value: [
        `### ${facet.path}`,
        '',
        `- semantic node: \`${facet.semanticNodeId}\``,
        `- declared type: \`${facet.declaredType ?? 'unknown'}\``,
        `- canonical type: \`${facet.canonicalType ?? 'unknown'}\``,
        `- expression: \`${facet.expressionKind ?? 'unknown'}\``,
        `- source map root: \`${index.sourceMapRoot}\``,
      ].join('\n'),
    },
    range: lspRange(facet.source, facet.path.length),
  };
}

function typeNamesFromRuntime(sourceMapRuntime) {
  return [...new Set(Object.values(sourceMapRuntime.facets ?? {})
    .flatMap(facet => [facet.declaredType, facet.canonicalType])
    .filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
}

function keywordCompletionItems() {
  return ['reality', 'facet', 'record', 'union', 'match', 'provider_call', 'typed_ref', 'typed_deref']
    .map((label, index) => ({ label, kind: 14, sortText: `0-${String(index).padStart(2, '0')}` }));
}

function buildLspPayloadFromRuntime(sourceMapRuntime, sourceText, uri) {
  const facets = Object.values(sourceMapRuntime.facets ?? {}).sort((a, b) => a.path.localeCompare(b.path));
  const sourceOccurrences = sourceText ? buildFacetOccurrences(sourceText, facets, uri) : { declarations: {}, occurrences: [] };
  const documentSymbols = facets.map(facet => {
    const symbol = buildSymbolFromFacet(uri, facet), range = sourceOccurrences.declarations[facet.path]?.range;
    return range ? { ...symbol, range, selectionRange: range } : symbol;
  });
  const hoverIndex = Object.fromEntries(facets.map(facet => [facet.path, buildHoverForFacet({ sourceMapRoot: sourceMapRuntime.unifiedMapRoot }, facet)]));
  const semanticNodeHoverIndex = Object.fromEntries(facets.map(facet => [facet.semanticNodeId, hoverIndex[facet.path]]));
  for (const symbol of documentSymbols) hoverIndex[symbol.name].range = symbol.range;
  const definitionIndex = Object.fromEntries(documentSymbols.map(symbol => [symbol.name, { uri, range: symbol.selectionRange }]));
  const semanticNodeDefinitions = Object.fromEntries(facets.map(facet => [facet.semanticNodeId, definitionIndex[facet.path]]));

  const tokens = [];
  const facetByPath = new Map(facets.map(facet => [facet.path, facet]));
  for (const occurrence of sourceOccurrences.occurrences) {
    const modifier = occurrence.kind === 'declaration' ? 1 : occurrence.kind === 'write' ? 2 : 0;
    for (const range of occurrence.identifierRanges) {
      tokens.push(semanticToken(range.start.line, range.start.character, range.end.character - range.start.character,
        'property', modifier, facetByPath.get(occurrence.facet)?.semanticNodeId));
    }
  }
  for (const facet of facets) {
    const declaration = sourceOccurrences.declarations[facet.path];
    if (declaration) {
      for (const range of declaration.typeIdentifierRanges) {
        tokens.push(semanticToken(range.start.line, range.start.character, range.end.character - range.start.character, 'type', 0, facet.semanticNodeId));
      }
      continue;
    }
    const position = lspPosition(facet.source);
    tokens.push(semanticToken(position.line, position.character, facet.path.length, 'property', 0, facet.semanticNodeId));
    if (facet.canonicalType) {
      tokens.push(semanticToken(position.line, position.character + facet.path.length + 3, String(facet.canonicalType).length, 'type', 0, facet.semanticNodeId));
    }
  }
  const semanticTokens = {
    legend: {
      tokenTypes: RCL_LSP_SEMANTIC_TOKEN_TYPES,
      tokenModifiers: RCL_LSP_SEMANTIC_TOKEN_MODIFIERS,
    },
    tokens,
    data: encodeSemanticTokens(tokens),
    resultId: sha256({ programRoot: sourceMapRuntime.programRoot, sourceMapRoot: sourceMapRuntime.unifiedMapRoot, tokens }),
  };

  const completionItems = [
    ...keywordCompletionItems(),
    ...facets.map((facet, index) => ({ label: facet.path, kind: 10, detail: facet.canonicalType ?? facet.declaredType ?? null, sortText: `1-${String(index).padStart(3, '0')}`, data: { facet: facet.path, semanticNodeId: facet.semanticNodeId } })),
    ...typeNamesFromRuntime(sourceMapRuntime).map((type, index) => ({ label: type, kind: 7, sortText: `2-${String(index).padStart(3, '0')}` })),
  ];

  const workspaceSymbols = documentSymbols.map(symbol => ({
    name: symbol.name,
    kind: symbol.kind,
    location: { uri, range: symbol.range },
    containerName: sourceMapRuntime.program,
    data: symbol.data,
  }));

  const index = {
    format: RCL_LSP_INDEX_FORMAT,
    version: RCL_IDE_BRIDGE_VERSION,
    mode: 'source-map-backed-lsp-index-seed',
    document: {
      uri,
      languageId: 'rcl',
      version: 1,
      name: sourceNameFromUri(uri),
      lineCount: sourceText ? sourceText.split(/\r?\n/).length : null,
      textRoot: sourceText ? sha256(sourceText) : null,
    },
    program: sourceMapRuntime.program,
    programRoot: sourceMapRuntime.programRoot,
    lockRoot: sourceMapRuntime.lockRoot ?? null,
    sourceMapRoot: sourceMapRuntime.unifiedMapRoot,
    semanticMapRoot: sourceMapRuntime.semanticMapRoot,
    instructionMapRoot: sourceMapRuntime.instructionMapRoot,
    capabilities: {
      textDocumentSync: 1,
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      semanticTokensProvider: true,
      completionProvider: true,
      diagnosticsProvider: true,
      renameProvider: false,
      codeActionProvider: false,
      formattingProvider: false,
    },
    documentSymbols,
    workspaceSymbols,
    semanticTokens,
    completionItems,
    hoverIndex,
    semanticNodeHoverIndex,
    definitionIndex,
    semanticNodeDefinitions,
    facetOccurrences: sourceOccurrences.occurrences,
    diagnostics: [],
    boundary: 'Static source-backed protocol bridge with same-document facet definitions, expression/write references, symbols, hovers, semantic tokens, completions and diagnostics. Function parameters, match bindings and UI-local state are excluded from facet references; authority scopes are not indexed as value references. This is not a live socket/stdio LSP server.',
  };
  index.indexRoot = sha256(index);
  return index;
}

export function buildLspIndex(sourceOrOptions = {}, options = {}) {
  return indexLspSource(normalizeSourceInput(sourceOrOptions, options)).result;
}

function indexLspSource(normalized) {
  const sourcePath = normalized.sourcePath ?? null;
  const sourceFile = normalized.sourceFile ?? sourcePath ?? (normalized.source == null ? 'examples/debug-replay/src/app.rcl' : null);
  const uri = sourceUri(sourcePath, sourceFile);
  const typePath = normalized.typeModuleSources == null ? normalized.typePath : null;
  let source;
  let sourceInput;
  let runtimeResult;
  try {
    source = normalized.source ?? readText(sourcePath, DEFAULT_DEBUG_REPLAY_SOURCE);
    const typeModuleSources = normalized.typeModuleSources ?? (typePath ? readTypeSources(typePath) : DEFAULT_DEBUG_REPLAY_TYPE_MODULES);
    sourceInput = { source, sourcePath, sourceFile, typeModuleSources, typePath: normalized.typePath };
    runtimeResult = buildSourceMapRuntime({ ...sourceInput, lockRoot: normalized.lockRoot, diagnosticSourceRanges: true });
  } catch (error) {
    if (error.code !== 'RCL_SOURCE_UTF8_INVALID') throw error;
    runtimeResult = { ok: false, diagnostics: [{ code: error.code, message: error.message, filePath: error.filePath }] };
  }
  if (!runtimeResult.ok) {
    const diagnostics = runtimeResult.diagnostics ?? [];
    const hasModuleLocation = diagnostics.some(diagnostic => diagnostic.location?.modulePath);
    const typeDirectory = typePath && hasModuleLocation && (fs.statSync(typePath).isDirectory() ? typePath : path.dirname(typePath));
    const index = {
      format: RCL_LSP_INDEX_FORMAT,
      version: RCL_IDE_BRIDGE_VERSION,
      mode: 'diagnostic-only-lsp-index-seed',
      document: {
        uri,
        languageId: 'rcl',
        version: 1,
        name: sourceNameFromUri(uri),
        lineCount: source == null ? null : source.split(/\r?\n/).length,
        textRoot: source == null ? null : sha256(source),
      },
      program: null,
      programRoot: null,
      lockRoot: normalized.lockRoot ?? null,
      sourceMapRoot: null,
      capabilities: {
        textDocumentSync: 1,
        hoverProvider: false,
        definitionProvider: false,
        referencesProvider: false,
        documentSymbolProvider: false,
        workspaceSymbolProvider: false,
        semanticTokensProvider: false,
        completionProvider: false,
        diagnosticsProvider: true,
        renameProvider: false,
        codeActionProvider: false,
        formattingProvider: false,
      },
      documentSymbols: [],
      workspaceSymbols: [],
      semanticTokens: { legend: { tokenTypes: RCL_LSP_SEMANTIC_TOKEN_TYPES, tokenModifiers: [] }, tokens: [], data: [], resultId: sha256([]) },
      completionItems: keywordCompletionItems(),
      hoverIndex: {},
      semanticNodeHoverIndex: {},
      definitionIndex: {},
      semanticNodeDefinitions: {},
      facetOccurrences: [],
      diagnostics: diagnostics.map((diag, index) => diagnosticToLsp(diag, index, { uri, source, typeDirectory })),
      boundary: 'LSP Index v0.41 diagnostic-only mode is emitted when compilation/source-map construction fails.',
    };
    index.indexRoot = sha256(index);
    return { result: { ok: false, diagnostics, lspIndex: index } };
  }
  const { sourceMapRuntime } = runtimeResult;
  const lspIndex = buildLspPayloadFromRuntime(sourceMapRuntime, source, uri);
  return { sourceInput, result: { ok: true, diagnostics: [], sourceMapRuntime, lspIndex } };
}

function findSymbol(index, query = {}) {
  if (query.facet && index.documentSymbols) return index.documentSymbols.find(symbol => symbol.data?.facet === query.facet) ?? null;
  if (query.semanticNodeId && index.documentSymbols) return index.documentSymbols.find(symbol => symbol.data?.semanticNodeId === query.semanticNodeId) ?? null;
  if (query.position) {
    const occurrence = index.facetOccurrences?.find(item => containsPosition(item.range, query.position));
    return index.documentSymbols.find(symbol => occurrence ? symbol.data?.facet === occurrence.facet : containsPosition(symbol.range, query.position)) ?? null;
  }
  return null;
}

function normalizeLspIndex(indexOrPath) {
  return typeof indexOrPath === 'string' ? readJson(indexOrPath) : indexOrPath;
}

function ownIndexEntry(table, key) {
  return typeof key === 'string' && table && Object.hasOwn(table, key) ? table[key] : null;
}

export function queryLspIndex(indexOrPath, query = {}) {
  const index = normalizeLspIndex(indexOrPath);
  const kind = query.kind ?? query.queryKind ?? 'hover';
  const symbol = findSymbol(index, query);
  let result = null;
  let ok = true;
  if (kind === 'hover') {
    const key = query.facet ?? symbol?.data?.facet ?? null;
    result = key ? ownIndexEntry(index.hoverIndex, key) : ownIndexEntry(index.semanticNodeHoverIndex, query.semanticNodeId);
    ok = Boolean(result);
  } else if (kind === 'definition') {
    const key = query.facet ?? symbol?.data?.facet ?? null;
    result = key ? ownIndexEntry(index.definitionIndex, key) : ownIndexEntry(index.semanticNodeDefinitions, query.semanticNodeId);
    ok = Boolean(result);
  } else if (kind === 'references') {
    const key = query.facet ?? symbol?.data?.facet ?? null;
    const includeDeclaration = query.includeDeclaration ?? query.context?.includeDeclaration ?? false;
    result = (index.facetOccurrences ?? []).filter(item => item.facet === key && (includeDeclaration || item.kind !== 'declaration')).map(({ uri, range }) => ({ uri, range }));
    ok = Boolean(key && ownIndexEntry(index.definitionIndex, key));
  } else if (kind === 'documentSymbols' || kind === 'symbols') {
    result = index.documentSymbols ?? [];
  } else if (kind === 'workspaceSymbols') {
    const needle = String(query.query ?? '').toLowerCase();
    result = (index.workspaceSymbols ?? []).filter(symbol => !needle || symbol.name.toLowerCase().includes(needle));
  } else if (kind === 'semanticTokens') {
    result = index.semanticTokens ?? null;
    ok = Boolean(result);
  } else if (kind === 'diagnostics') {
    result = index.diagnostics ?? [];
  } else if (kind === 'completion') {
    const prefix = String(query.prefix ?? '').toLowerCase();
    result = (index.completionItems ?? []).filter(item => !prefix || item.label.toLowerCase().startsWith(prefix));
  } else {
    ok = false;
    result = { error: `Unsupported LSP query kind '${kind}'` };
  }
  const report = {
    format: RCL_LSP_QUERY_REPORT_FORMAT,
    version: RCL_IDE_BRIDGE_VERSION,
    ok,
    kind,
    query,
    program: index.program ?? null,
    programRoot: index.programRoot ?? null,
    sourceMapRoot: index.sourceMapRoot ?? null,
    indexRoot: index.indexRoot ?? null,
    result,
  };
  report.queryRoot = sha256(report);
  return report;
}

export function buildFacetRenamePreview(input = {}) {
  const fail = (code, diagnostics = []) => ({ ok: false, code, diagnostics, preview: null });
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || typeof input.source !== 'string' || typeof input.facet !== 'string' || typeof input.newName !== 'string'
      || (input.sourceFile !== undefined && typeof input.sourceFile !== 'string')
      || (input.typeModuleSources !== undefined && (!input.typeModuleSources || typeof input.typeModuleSources !== 'object' || Array.isArray(input.typeModuleSources)))
      || Reflect.ownKeys(input).some(key => !['source', 'sourceFile', 'facet', 'newName', 'typeModuleSources', 'version', 'expectedTextRoot'].includes(key))
      || (input.version !== undefined && input.version !== null && (!Number.isSafeInteger(input.version) || input.version < 0))) return fail('RCL_LSP_RENAME_INPUT_INVALID');
  const { source, facet, newName } = input;
  if (input.expectedTextRoot !== undefined && input.expectedTextRoot !== sha256(source)) return fail('RCL_LSP_RENAME_SOURCE_ROOT_MISMATCH');
  let nameTokens;
  try { nameTokens = lexReality(newName); } catch { return fail('RCL_LSP_RENAME_NAME_INVALID'); }
  if (nameTokens.length !== 2 || nameTokens[0].type !== 'IDENT' || nameTokens[0].value !== newName) return fail('RCL_LSP_RENAME_NAME_INVALID');
  const options = { source, sourceFile: input.sourceFile ?? 'rename-preview.rcl', typeModuleSources: input.typeModuleSources ?? {} };
  const before = buildLspIndex(options);
  if (!before.ok) return fail('RCL_LSP_RENAME_SOURCE_INVALID', before.diagnostics);
  if (!ownIndexEntry(before.lspIndex.definitionIndex, facet)) return fail('RCL_LSP_RENAME_FACET_UNKNOWN');
  const parts = facet.split('.'), oldName = parts.at(-1), newFacet = [...parts.slice(0, -1), newName].join('.');
  if (newFacet === facet) return fail('RCL_LSP_RENAME_NO_CHANGE');
  if (ownIndexEntry(before.lspIndex.definitionIndex, newFacet)) return fail('RCL_LSP_RENAME_COLLISION');
  const program = compileReality(source, { typeModuleSources: options.typeModuleSources });
  const scopes = [...program.warrants, ...program.rules.flatMap(rule => rule.needs ?? [])].map(item => item.target);
  if (scopes.some(scope => [facet, newFacet].some(name => scope === name || scope.startsWith(name + '.')))) return fail('RCL_LSP_RENAME_AUTHORITY_DEPENDENCY');
  const starts = text => {
    const offsets = [0];
    for (let index = 0; index < text.length; index++) if (text[index] === '\n') offsets.push(index + 1);
    return offsets;
  };
  const beforeStarts = starts(source), offset = (position, offsets) => offsets[position.line] + position.character;
  const ranges = new Map();
  for (const occurrence of before.lspIndex.facetOccurrences.filter(item => item.facet === facet)) {
    const range = occurrence.identifierRanges[occurrence.kind === 'declaration' ? occurrence.identifierRanges.length - 1 : parts.length - 1];
    if (!range) return fail('RCL_LSP_RENAME_BINDING_CHANGE');
    const start = offset(range.start, beforeStarts), end = offset(range.end, beforeStarts);
    if (source.slice(start, end) !== oldName) return fail('RCL_LSP_RENAME_BINDING_CHANGE');
    ranges.set(`${start}:${end}`, { start, end, range });
  }
  const edits = [...ranges.values()].sort((a, b) => a.start - b.start);
  if (!edits.length || edits.some((edit, index) => index && edit.start < edits[index - 1].end)) return fail('RCL_LSP_RENAME_BINDING_CHANGE');
  const chunks = [], deltas = [0];
  let cursor = 0;
  for (const edit of edits) {
    chunks.push(source.slice(cursor, edit.start), newName); cursor = edit.end;
    deltas.push(deltas.at(-1) + newName.length - (edit.end - edit.start));
  }
  chunks.push(source.slice(cursor));
  const previewSource = chunks.join('');
  const after = buildLspIndex({ ...options, source: previewSource });
  if (!after.ok) return fail('RCL_LSP_RENAME_RESULT_INVALID', after.diagnostics);
  const afterStarts = starts(previewSource);
  const translated = position => {
    const original = offset(position, beforeStarts);
    let low = 0, high = edits.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (edits[middle].end <= original) low = middle + 1;
      else high = middle;
    }
    return original + deltas[low];
  };
  const expected = before.lspIndex.facetOccurrences.map(item => [item.facet === facet ? newFacet : item.facet, item.kind, translated(item.range.start), translated(item.range.end)]);
  const actual = after.lspIndex.facetOccurrences.map(item => [item.facet, item.kind, offset(item.range.start, afterStarts), offset(item.range.end, afterStarts)]);
  const ordered = values => values.map(value => JSON.stringify(value)).sort();
  if (JSON.stringify(ordered(expected)) !== JSON.stringify(ordered(actual))) return fail('RCL_LSP_RENAME_BINDING_CHANGE');
  const preview = {
    format: RCL_FACET_RENAME_PREVIEW_FORMAT, status: 'CANDIDATE', facet, newFacet, newName,
    sourceTextRoot: sha256(source), previewTextRoot: sha256(previewSource),
    programRoot: before.lspIndex.programRoot, previewProgramRoot: after.lspIndex.programRoot,
    indexRoot: before.lspIndex.indexRoot, previewIndexRoot: after.lspIndex.indexRoot,
    workspaceEdit: { documentChanges: [{ textDocument: { uri: before.lspIndex.document.uri, version: input.version ?? null },
      edits: edits.map(({ range }) => ({ range, newText: newName })) }] },
    previewSource,
    boundary: 'Same-document facet leaf rename preview with preserved namespace/owner and checked value bindings. Exact or descendant authority-scope dependencies reject. No original file mutation, live LSP rename service, external authorization or publisher authentication.',
  };
  preview.previewRoot = sha256(preview);
  return { ok: true, preview };
}

export function writeFacetRenamePreview(sourcePath, facet, newName, outputDir, options = {}) {
  if (typeof sourcePath !== 'string' || typeof outputDir !== 'string' || !outputDir) return { ok: false, code: 'RCL_LSP_RENAME_OUTPUT_REQUIRED' };
  const bytes = fs.readFileSync(sourcePath);
  const source = decodeUtf8(bytes, 'RCL_SOURCE_UTF8_INVALID', sourcePath);
  const result = buildFacetRenamePreview({ source, facet, newName, sourceFile: path.resolve(sourcePath),
    typeModuleSources: options.typePath ? readTypeSources(options.typePath) : options.typeModuleSources ?? {},
    ...(options.expectedTextRoot === undefined ? {} : { expectedTextRoot: options.expectedTextRoot }) });
  if (!result.ok) return result;
  if (!fs.readFileSync(sourcePath).equals(bytes)) return { ok: false, code: 'RCL_LSP_RENAME_SOURCE_CHANGED' };
  const directory = path.resolve(outputDir);
  try { fs.mkdirSync(directory); }
  catch (error) { if (error.code === 'EEXIST') return { ok: false, code: 'RCL_LSP_RENAME_OUTPUT_EXISTS' }; throw error; }
  const previewPath = path.join(directory, 'renamed.rcl'), reportPath = path.join(directory, 'rename-preview.json');
  fs.writeFileSync(previewPath, result.preview.previewSource, { flag: 'wx' });
  fs.writeFileSync(reportPath, JSON.stringify(result.preview, null, 2) + '\n', { flag: 'wx' });
  return { ok: true, status: 'CANDIDATE', previewPath, reportPath, previewRoot: result.preview.previewRoot,
    sourceTextRoot: result.preview.sourceTextRoot, previewTextRoot: result.preview.previewTextRoot, originalModified: false };
}

export function parseLspQueryArg(arg = 'hover') {
  const text = String(arg);
  const separator = text.indexOf(':');
  const kind = (separator < 0 ? text : text.slice(0, separator)) || 'hover';
  const rest = separator < 0 ? '' : text.slice(separator + 1);
  if (!rest) return { kind };
  if (rest.startsWith('semantic=')) return { kind, semanticNodeId: rest.slice('semantic='.length) };
  if (rest.startsWith('line=')) {
    const [line, character = '0'] = rest.slice('line='.length).split(',');
    return { kind, position: { line: Number(line), character: Number(character) } };
  }
  if (kind === 'completion') return { kind, prefix: rest };
  if (kind === 'workspaceSymbols') return { kind, query: rest };
  return { kind, facet: rest };
}

function dapSourceFromFrame(frame, fallbackUri = null) {
  let file = frame?.source?.file ?? fallbackUri ?? null;
  let pathStyle = path;
  if (typeof file === 'string' && file) {
    const recorded = parseDebugSourcePath(file);
    file = recorded.pathStyle ? recorded.file : path.resolve(recorded.file);
    pathStyle = recorded.pathStyle ?? path;
  }
  return {
    name: (typeof file === 'string' && pathStyle.basename(file)) || 'debug-replay.rcl',
    path: file,
    sourceReference: 0,
    presentationHint: 'normal',
  };
}

function dapStackFrame(frame, fallbackUri = null) {
  const source = frame?.source ?? null;
  return {
    id: frame.frameIndex ?? frame.id ?? 0,
    name: frame.facet ?? frame.eventKind ?? 'rcl-frame',
    source: dapSourceFromFrame(frame, fallbackUri),
    line: Number(source?.line ?? 1),
    column: Number(source?.column ?? 1),
    endLine: Number(source?.line ?? 1),
    endColumn: Number(source?.column ?? 1) + 1,
    instructionPointerReference: frame.rbc?.instructionIndex != null ? `rbc://${frame.rbc.instructionIndex}` : null,
    presentationHint: frame.stopKind === 'breakpoint' ? 'label' : 'normal',
    data: {
      seq: frame.seq,
      eventKind: frame.eventKind,
      facet: frame.facet ?? null,
      semanticNodeId: frame.semanticNodeId ?? null,
      breakHits: frame.breakHits ?? [],
    },
  };
}

function variableRowsFromSession(session) {
  return Object.values(session?.cursorVariableWindow?.variables ?? {}).map((item, index) => ({
    name: item.facet ?? `var_${index}`,
    value: item.valuePreview ?? item.valueRoot ?? null,
    type: item.canonicalType ?? item.declaredType ?? null,
    variablesReference: 0,
    presentationHint: { kind: item.valueKind === 'Ref' ? 'property' : 'data' },
    evaluateName: item.facet ?? null,
    data: {
      semanticNodeId: item.semanticNodeId ?? null,
      valueKind: item.valueKind ?? null,
      valueRoot: item.valueRoot ?? null,
      source: item.source ?? null,
    },
  })).sort((a, b) => a.name.localeCompare(b.name));
}

function breakpointRowsFromSession(session) {
  const configured = session?.config?.breakpoints ?? [];
  const hits = new Map();
  for (const frame of session.frames) {
    for (const hit of frame.breakHits ?? []) {
      const id = hit.id ?? hit.breakpointId;
      if (id == null) continue;
      const entries = hits.get(id) ?? [];
      entries.push({ frame, source: hit.source, condition: stableJson(hit.condition ?? null) });
      hits.set(id, entries);
    }
  }
  return configured.map((bp, index) => {
    const enabled = bp.enabled === undefined || Boolean(bp.enabled);
    const condition = stableJson(bp.condition ?? null);
    const hit = enabled ? hits.get(bp.id)?.findLast(entry => entry.condition === condition && matchBreakpointShape(bp, entry.frame)) : undefined;
    const binding = enabled ? hit?.frame ?? session.frames.find(frame => matchBreakpointShape(bp, frame)) : undefined;
    let message = 'breakpoint disabled in serialized debug session';
    if (hit) message = 'breakpoint hit in serialized debug session';
    else if (binding) message = 'breakpoint resolved in serialized debug session';
    else if (enabled) message = 'breakpoint location unavailable in serialized debug session';
    const requested = bp.location ?? bp;
    const source = hit?.source ?? binding?.source;
    const line = source?.line ?? requested.line;
    const column = source?.column ?? requested.column;
    return {
      id: index + 1,
      verified: Boolean(binding),
      message,
      source: source ? dapSourceFromFrame({ source }) : null,
      ...(line == null ? {} : { line: Number(line) }),
      ...(column == null ? {} : { column: Number(column) }),
      data: {
        rclBreakpointId: bp.id ?? null,
        kind: bp.kind,
        facet: bp.facet ?? null,
        semanticNodeId: bp.semanticNodeId ?? null,
        eventKind: bp.eventKind ?? null,
        condition: bp.condition ?? null,
      },
    };
  });
}

export function buildDapBridge(sessionOrPath, options = {}) {
  const session = verifyDebugSessionDocument(typeof sessionOrPath === 'string' ? readJson(sessionOrPath) : sessionOrPath);
  const debugUiProtocol = options.debugUiProtocol === undefined ? buildDebugUiProtocol({ debugSession: session }) : options.debugUiProtocol;
  if (options.debugUiProtocol !== undefined) {
    verifyDebugUiProtocolDocument(debugUiProtocol);
    if (debugUiProtocol.programRoot !== session.programRoot || debugUiProtocol.traceRoot !== session.traceRoot
      || debugUiProtocol.sessionRoot !== session.sessionRoot) {
      throw new RCLError('RCL_DAP_DEBUG_UI_PROTOCOL_BINDING', 'Debug UI protocol does not match the program, trace and debug session');
    }
  }
  const frames = (session.frames ?? []).map(frame => dapStackFrame(frame));
  const variables = variableRowsFromSession(session);
  const breakpoints = breakpointRowsFromSession(session);
  const messages = [
    { seq: 1, type: 'response', request_seq: 1, command: 'initialize', success: true, body: {
      adapterID: 'rcl-dap-bridge-seed',
      supportsConfigurationDoneRequest: false,
      supportsEvaluateForHovers: true,
      supportsStepBack: true,
      supportsRestartRequest: true,
      supportsSetVariable: false,
      supportsLoadedSourcesRequest: true,
      supportsTerminateRequest: false,
    } },
    { seq: 2, type: 'event', event: 'initialized', body: { program: session.program, programRoot: session.programRoot } },
    { seq: 3, type: 'response', request_seq: 2, command: 'setBreakpoints', success: true, body: { breakpoints } },
    { seq: 4, type: 'event', event: 'stopped', body: { reason: session.cursor?.stopKind ?? 'entry', threadId: 1, allThreadsStopped: true, frameId: session.cursor?.frameIndex ?? 0 } },
    { seq: 5, type: 'response', request_seq: 3, command: 'threads', success: true, body: { threads: [{ id: 1, name: 'RCL deterministic trace thread' }] } },
    { seq: 6, type: 'response', request_seq: 4, command: 'stackTrace', success: true, body: { stackFrames: frames, totalFrames: frames.length } },
    { seq: 7, type: 'response', request_seq: 5, command: 'scopes', success: true, body: { scopes: [{ name: 'Facet Variables', variablesReference: 1, expensive: false }, { name: 'Watch Expressions', variablesReference: 2, expensive: false }, { name: 'Replay Evidence', variablesReference: 3, expensive: false }] } },
    { seq: 8, type: 'response', request_seq: 6, command: 'variables', success: true, body: { variables } },
    { seq: 9, type: 'request', command: 'next', arguments: { threadId: 1, granularity: 'statement', bridgeCommand: 'debug-step next' } },
    { seq: 10, type: 'request', command: 'continue', arguments: { threadId: 1, bridgeCommand: 'debug-step continue' } },
    { seq: 11, type: 'request', command: 'stepBack', arguments: { threadId: 1, bridgeCommand: 'debug-step previous' } },
    { seq: 12, type: 'request', command: 'reverseContinue', arguments: { threadId: 1, bridgeCommand: 'debug-step reverse-continue' } },
  ];
  const bridge = {
    format: RCL_DAP_BRIDGE_FORMAT,
    version: RCL_IDE_BRIDGE_VERSION,
    mode: 'trace-backed-dap-bridge-seed',
    adapterId: 'rcl-dap-bridge-seed',
    program: session.program,
    programRoot: session.programRoot,
    lockRoot: session.lockRoot ?? null,
    sourceMapRoot: session.sourceMapRoot ?? null,
    traceRoot: session.traceRoot,
    sessionRoot: session.sessionRoot,
    debugUiProtocolRoot: debugUiProtocol.protocolRoot,
    capabilities: messages[0].body,
    thread: { id: 1, name: 'RCL deterministic trace thread' },
    breakpoints,
    stackFrames: frames,
    scopes: messages[6].body.scopes,
    variables,
    stepRequestPlan: messages.filter(message => message.type === 'request'),
    messages,
    boundary: 'DAP Bridge v0.41 emits DAP-shaped JSON for initialize, breakpoints, stopped, threads, stackTrace, scopes, variables and step request planning. It is not yet a live socket/stdio Debug Adapter Protocol server.',
  };
  bridge.bridgeRoot = sha256(bridge);
  return bridge;
}

export function buildIdeBridge(input = {}, options = {}) {
  const debugConfig = options.debugConfig ?? input.debugConfig ?? {};
  const { sourceInput, result: lspResult } = indexLspSource(input);
  if (!lspResult.ok) return lspResult;
  const profilerRun = runProfilerDebugUi(sourceInput, { debugConfig });
  if (!profilerRun.ok) return profilerRun;
  const dapBridge = buildDapBridge(profilerRun.session, { debugUiProtocol: profilerRun.debugUiProtocol });
  const report = {
    format: RCL_IDE_BRIDGE_REPORT_FORMAT,
    version: RCL_IDE_BRIDGE_VERSION,
    mode: 'static-lsp-dap-ide-bridge-seed',
    ok: Boolean(lspResult.lspIndex) && Boolean(dapBridge),
    program: profilerRun.trace.program,
    programRoot: profilerRun.trace.programRoot,
    lockRoot: profilerRun.trace.lockRoot ?? null,
    sourceMapRoot: profilerRun.trace.sourceMapRoot,
    traceRoot: profilerRun.trace.traceRoot,
    sessionRoot: profilerRun.session.sessionRoot,
    profilerRoot: profilerRun.profiler.profilerRoot,
    replayBundleRoot: profilerRun.replayBundle.bundleRoot,
    debugUiProtocolRoot: profilerRun.debugUiProtocol.protocolRoot,
    lspIndexRoot: lspResult.lspIndex.indexRoot,
    dapBridgeRoot: dapBridge.bridgeRoot,
    capabilities: {
      lsp: lspResult.lspIndex.capabilities,
      dap: dapBridge.capabilities,
      profiler: true,
      replayBundle: true,
      debugUiProtocol: true,
      liveLspServer: false,
      liveDapServer: false,
    },
    artifactFormats: {
      lspIndex: RCL_LSP_INDEX_FORMAT,
      dapBridge: RCL_DAP_BRIDGE_FORMAT,
      debugUiProtocol: profilerRun.debugUiProtocol.format,
      profiler: profilerRun.profiler.format,
      replayBundle: profilerRun.replayBundle.format,
    },
    boundary: 'IDE Bridge v0.41 links static LSP JSON and DAP-shaped debug JSON to v0.38-v0.40 evidence roots. It does not launch language-server or debug-adapter processes yet.',
  };
  report.ideBridgeRoot = sha256(report);
  return { ok: true, version: RCL_IDE_BRIDGE_VERSION, lspIndex: lspResult.lspIndex, trace: profilerRun.trace, session: profilerRun.session, profiler: profilerRun.profiler, replayBundle: profilerRun.replayBundle, replayVerification: profilerRun.replayVerification, debugUiProtocol: profilerRun.debugUiProtocol, dapBridge, ideBridgeReport: report };
}

export function writeLspIndexReports(sourcePath, typePath, outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-lsp-index-')), options = {}) {
  const result = buildLspIndex({ sourcePath, typePath, ...options });
  fs.mkdirSync(outputDir, { recursive: true });
  const lspIndexPath = path.join(outputDir, 'lsp-index.json');
  const diagnosticsPath = path.join(outputDir, 'lsp-diagnostics.json');
  const symbolsPath = path.join(outputDir, 'lsp-document-symbols.json');
  const semanticTokensPath = path.join(outputDir, 'lsp-semantic-tokens.json');
  fs.writeFileSync(lspIndexPath, `${JSON.stringify(result.lspIndex, null, 2)}\n`);
  fs.writeFileSync(diagnosticsPath, `${JSON.stringify(result.lspIndex.diagnostics ?? [], null, 2)}\n`);
  fs.writeFileSync(symbolsPath, `${JSON.stringify(result.lspIndex.documentSymbols ?? [], null, 2)}\n`);
  fs.writeFileSync(semanticTokensPath, `${JSON.stringify(result.lspIndex.semanticTokens ?? {}, null, 2)}\n`);
  return {
    ok: result.ok,
    version: RCL_IDE_BRIDGE_VERSION,
    format: RCL_LSP_INDEX_FORMAT,
    outputDir,
    lspIndexPath,
    diagnosticsPath,
    symbolsPath,
    semanticTokensPath,
    program: result.lspIndex.program,
    programRoot: result.lspIndex.programRoot,
    sourceMapRoot: result.lspIndex.sourceMapRoot,
    indexRoot: result.lspIndex.indexRoot,
    diagnosticCount: result.lspIndex.diagnostics?.length ?? 0,
    symbolCount: result.lspIndex.documentSymbols?.length ?? 0,
    semanticTokenCount: result.lspIndex.semanticTokens?.tokens?.length ?? 0,
    boundary: result.lspIndex.boundary,
  };
}

export function writeLspQueryReport(indexPath, queryArg = 'hover', outputDir = null, options = {}) {
  const query = options.query ?? parseLspQueryArg(queryArg);
  const report = queryLspIndex(indexPath, query);
  if (outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, 'lsp-query-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

export function writeDapBridgeReports(sessionPath, outputDir, options = {}) {
  const protocol = options.debugUiProtocolPath ? readJson(options.debugUiProtocolPath) : undefined;
  const bridge = buildDapBridge(sessionPath, { debugUiProtocol: protocol });
  if (outputDir === undefined) outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-dap-bridge-'));
  fs.mkdirSync(outputDir, { recursive: true });
  const dapBridgePath = path.join(outputDir, 'dap-bridge.json');
  const dapMessagesPath = path.join(outputDir, 'dap-messages.json');
  fs.writeFileSync(dapBridgePath, `${JSON.stringify(bridge, null, 2)}\n`);
  fs.writeFileSync(dapMessagesPath, `${JSON.stringify(bridge.messages, null, 2)}\n`);
  return {
    ok: true,
    version: RCL_IDE_BRIDGE_VERSION,
    format: RCL_DAP_BRIDGE_FORMAT,
    outputDir,
    dapBridgePath,
    dapMessagesPath,
    program: bridge.program,
    programRoot: bridge.programRoot,
    traceRoot: bridge.traceRoot,
    sessionRoot: bridge.sessionRoot,
    debugUiProtocolRoot: bridge.debugUiProtocolRoot,
    bridgeRoot: bridge.bridgeRoot,
    stackFrameCount: bridge.stackFrames.length,
    breakpointCount: bridge.breakpoints.length,
    variableCount: bridge.variables.length,
    boundary: bridge.boundary,
  };
}

export function writeIdeBridgeReports(sourcePath, typePath, outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-ide-bridge-')), options = {}) {
  const debugConfig = options.debugConfig ?? (options.debugConfigPath && isExistingPath(options.debugConfigPath) ? readJson(options.debugConfigPath) : {});
  const result = buildIdeBridge({ sourcePath, typePath, debugConfig }, { debugConfig });
  if (!result.ok) return result;
  fs.mkdirSync(outputDir, { recursive: true });
  const paths = {
    lspIndexPath: path.join(outputDir, 'lsp-index.json'),
    dapBridgePath: path.join(outputDir, 'dap-bridge.json'),
    debugUiProtocolPath: path.join(outputDir, 'debug-ui-protocol.json'),
    profilerReportPath: path.join(outputDir, 'profiler-report.json'),
    replayBundlePath: path.join(outputDir, 'replay-input-bundle.json'),
    ideBridgeReportPath: path.join(outputDir, 'ide-bridge-report.json'),
  };
  fs.writeFileSync(paths.lspIndexPath, `${JSON.stringify(result.lspIndex, null, 2)}\n`);
  fs.writeFileSync(paths.dapBridgePath, `${JSON.stringify(result.dapBridge, null, 2)}\n`);
  fs.writeFileSync(paths.debugUiProtocolPath, `${JSON.stringify(result.debugUiProtocol, null, 2)}\n`);
  fs.writeFileSync(paths.profilerReportPath, `${JSON.stringify(result.profiler, null, 2)}\n`);
  fs.writeFileSync(paths.replayBundlePath, `${JSON.stringify(result.replayBundle, null, 2)}\n`);
  fs.writeFileSync(paths.ideBridgeReportPath, `${JSON.stringify(result.ideBridgeReport, null, 2)}\n`);
  return {
    ok: true,
    version: RCL_IDE_BRIDGE_VERSION,
    format: RCL_IDE_BRIDGE_REPORT_FORMAT,
    outputDir,
    ...paths,
    program: result.ideBridgeReport.program,
    programRoot: result.ideBridgeReport.programRoot,
    sourceMapRoot: result.ideBridgeReport.sourceMapRoot,
    traceRoot: result.ideBridgeReport.traceRoot,
    sessionRoot: result.ideBridgeReport.sessionRoot,
    lspIndexRoot: result.ideBridgeReport.lspIndexRoot,
    dapBridgeRoot: result.ideBridgeReport.dapBridgeRoot,
    debugUiProtocolRoot: result.ideBridgeReport.debugUiProtocolRoot,
    ideBridgeRoot: result.ideBridgeReport.ideBridgeRoot,
    boundary: result.ideBridgeReport.boundary,
  };
}

export function runLspDemo(options = {}) {
  const result = buildLspIndex({ source: options.source ?? DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: options.typeModuleSources ?? DEFAULT_DEBUG_REPLAY_TYPE_MODULES, sourceFile: 'examples/debug-replay/src/app.rcl' });
  const hover = queryLspIndex(result.lspIndex, { kind: 'hover', facet: 'app.session' });
  const definition = queryLspIndex(result.lspIndex, { kind: 'definition', semanticNodeId: 'facet:app.loginRef' });
  const symbols = queryLspIndex(result.lspIndex, { kind: 'documentSymbols' });
  return {
    ok: result.ok,
    version: RCL_IDE_BRIDGE_VERSION,
    format: RCL_LSP_INDEX_FORMAT,
    program: result.lspIndex.program,
    programRoot: result.lspIndex.programRoot,
    sourceMapRoot: result.lspIndex.sourceMapRoot,
    indexRoot: result.lspIndex.indexRoot,
    symbolCount: result.lspIndex.documentSymbols.length,
    semanticTokenCount: result.lspIndex.semanticTokens.tokens.length,
    hoverRoot: hover.queryRoot,
    definitionRoot: definition.queryRoot,
    symbolsRoot: symbols.queryRoot,
    capabilities: result.lspIndex.capabilities,
    boundary: result.lspIndex.boundary,
  };
}

export function runDapDemo(options = {}) {
  const debugConfig = options.debugConfig ?? {
    stopOnEntry: true,
    breakpoints: [{ id: 'bp-session', kind: 'facet', facet: 'app.session' }],
    watchExpressions: [{ id: 'watch-session', kind: 'facet', facet: 'app.session' }],
  };
  const sessionResult = runDebugSession({ source: options.source ?? DEFAULT_DEBUG_REPLAY_SOURCE, typeModuleSources: options.typeModuleSources ?? DEFAULT_DEBUG_REPLAY_TYPE_MODULES, debugConfig }, { debugConfig });
  if (!sessionResult.ok) return sessionResult;
  const bridge = buildDapBridge(sessionResult.session);
  return {
    ok: true,
    version: RCL_IDE_BRIDGE_VERSION,
    format: RCL_DAP_BRIDGE_FORMAT,
    program: bridge.program,
    programRoot: bridge.programRoot,
    traceRoot: bridge.traceRoot,
    sessionRoot: bridge.sessionRoot,
    bridgeRoot: bridge.bridgeRoot,
    stackFrameCount: bridge.stackFrames.length,
    breakpointCount: bridge.breakpoints.length,
    variableCount: bridge.variables.length,
    messageCount: bridge.messages.length,
    capabilities: bridge.capabilities,
    boundary: bridge.boundary,
  };
}
