import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultNativeExecutablePath } from './native-vm-materialization.mjs';
import { getResearchReadiness } from './research-readiness.mjs';
import { readUtf8File } from './utf8-file.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(MODULE_DIR, '..');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function packageMetadata() {
  const pkg = readJson(path.join(PACKAGE_ROOT, 'package.json'));
  const contract = readJson(path.join(PACKAGE_ROOT, 'VERSION-CONTRACT.json'));
  return { pkg, contract };
}

function nativeCandidates() {
  return ['rclvm', 'rclc', 'rclfoundation'].map(name =>
    path.relative(PACKAGE_ROOT, defaultNativeExecutablePath(PACKAGE_ROOT, name)).split(path.sep).join('/'));
}

function checkRecord(id, status, detail, evidence = null) {
  return { id, status, detail, ...(evidence ? { evidence } : {}) };
}

export function getVersionPayload() {
  const { pkg, contract } = packageMetadata();
  return {
    name: pkg.name,
    version: pkg.version,
    contractFormat: contract.format,
    canonicalRepository: contract.repository,
    canonicalBranch: contract.canonicalBranch,
    canonical: contract.canonical === true,
    verifiedCeiling: contract.verifiedCeiling,
    boundary: contract.boundary,
    researchReadiness: getResearchReadiness(),
  };
}

export function printVersion({ json = false } = {}) {
  const payload = getVersionPayload();
  if (json) console.log(JSON.stringify(payload, null, 2));
  else console.log(`${payload.name} ${payload.version}`);
  return payload;
}

export function runDoctor() {
  const { pkg, contract } = packageMetadata();
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const requiredNode = pkg.engines?.node;
  const minimumMajor = /^>=(\d+)$/u.exec(requiredNode ?? '')?.[1];
  const checks = [];
  const researchReadiness = getResearchReadiness();
  checks.push(checkRecord('research-maturity', 'warn',
    `RESEARCH_PREVIEW; K400 ${researchReadiness.k400.passedCells}/${researchReadiness.k400.totalCells} ${researchReadiness.k400.verdict}; version advancement frozen`,
    researchReadiness.evidencePath));

  checks.push(
    checkRecord(
      'node-runtime',
      minimumMajor !== undefined && nodeMajor >= Number(minimumMajor) ? 'pass' : 'fail',
      `Node.js ${process.versions.node}; required ${requiredNode ?? 'unspecified'}`,
    ),
  );

  checks.push(
    checkRecord(
      'version-contract',
      pkg.version === contract.packageVersion ? 'pass' : 'fail',
      `package.json=${pkg.version}; VERSION-CONTRACT=${contract.packageVersion}`,
      'VERSION-CONTRACT.json',
    ),
  );

  checks.push(
    checkRecord(
      'canonical-source',
      contract.canonical === true ? 'pass' : 'warn',
      contract.canonical === true
        ? `${contract.repository}@${contract.canonicalBranch} is declared canonical`
        : 'source package is not declared canonical',
      'VERSION-CONTRACT.json',
    ),
  );

  const requiredSources = [
    'src/cli.mjs',
    'src/index.mjs',
    'selfhost/compiler-core.rcl',
    'selfhost/compiler-main.rcl',
    'examples/hello-reality.rcl',
  ];
  const missingSources = requiredSources.filter((relative) => !fs.existsSync(path.join(PACKAGE_ROOT, relative)));
  checks.push(
    checkRecord(
      'required-sources',
      missingSources.length === 0 ? 'pass' : 'fail',
      missingSources.length === 0
        ? `all ${requiredSources.length} required sources are present`
        : `missing: ${missingSources.join(', ')}`,
    ),
  );

  const natives = nativeCandidates().filter((relative) => fs.existsSync(path.join(PACKAGE_ROOT, relative)));
  checks.push(
    checkRecord(
      'host-native-tools',
      natives.length > 0 ? 'pass' : 'warn',
      natives.length > 0
        ? `available: ${natives.join(', ')}`
        : `no host-native executable found for ${process.platform}/${process.arch}; JavaScript reference runtime remains usable`,
    ),
  );

  const selfhostArtifact = 'selfhost/compiler.rbc';
  checks.push(
    checkRecord(
      'selfhost-artifact',
      fs.existsSync(path.join(PACKAGE_ROOT, selfhostArtifact)) ? 'pass' : 'warn',
      fs.existsSync(path.join(PACKAGE_ROOT, selfhostArtifact))
        ? `${selfhostArtifact} is present`
        : `${selfhostArtifact} is absent; run npm run build:selfhost-compiler`,
    ),
  );

  let tempStatus = 'pass';
  let tempDetail = `temporary directory writable: ${os.tmpdir()}`;
  const probe = path.join(os.tmpdir(), `rcl-doctor-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (error) {
    tempStatus = 'fail';
    tempDetail = `temporary directory is not writable: ${error.message}`;
  }
  checks.push(checkRecord('filesystem', tempStatus, tempDetail));

  const failures = checks.filter((check) => check.status === 'fail');
  const warnings = checks.filter((check) => check.status === 'warn');
  return {
    ok: failures.length === 0,
    command: 'doctor',
    package: pkg.name,
    version: pkg.version,
    platform: process.platform,
    architecture: process.arch,
    runtime: `node ${process.versions.node}`,
    researchReadiness,
    compilerBoundary: {
      nativeCoreCompilerSelfHosting: contract.boundary.nativeCoreCompilerSelfHosting,
      fullSelfHosting: contract.boundary.fullSelfHosting,
      completeRuntime: contract.boundary.completeRuntime,
      jsReferenceRuntimeStillRequired: contract.boundary.jsReferenceRuntimeStillRequired,
    },
    summary: {
      pass: checks.length - failures.length - warnings.length,
      warn: warnings.length,
      fail: failures.length,
    },
    checks,
  };
}

export function checkSourceFile(file, tryCompileReality) {
  if (!file) {
    return {
      ok: false,
      command: 'check',
      diagnostics: [
        {
          code: 'RCL_CLI_FILE_REQUIRED',
          severity: 'error',
          message: 'Usage: rcl check <file.rcl>',
        },
      ],
    };
  }

  const absolute = path.resolve(file);
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
    return {
      ok: false,
      command: 'check',
      file: absolute,
      diagnostics: [
        {
          code: 'RCL_CLI_FILE_NOT_FOUND',
          severity: 'error',
          message: `RCL source file not found: ${absolute}`,
        },
      ],
    };
  }

  let source;
  try { source = readUtf8File(absolute); }
  catch (error) {
    if (error.code !== 'RCL_SOURCE_UTF8_INVALID') throw error;
    return {
      ok: false,
      command: 'check',
      file: absolute,
      diagnostics: [{ code: error.code, severity: 'error', message: 'RCL source is not valid UTF-8' }],
    };
  }
  const startedAt = performance.now();
  const result = tryCompileReality(source);
  const durationMs = Number((performance.now() - startedAt).toFixed(3));
  const diagnostics = result.diagnostics ?? [];

  return {
    ok: result.ok === true,
    command: 'check',
    file: absolute,
    bytes: Buffer.byteLength(source),
    durationMs,
    compiler: 'rcl-javascript-reference-compiler',
    authenticity: 'canonical-source-reference-check',
    boundary: 'This validates source with the canonical JavaScript reference compiler; it does not claim whole-language native runtime execution.',
    diagnostics,
    summary: result.ok === true
      ? `RCL source accepted with ${diagnostics.length} diagnostic(s)`
      : `RCL source rejected with ${diagnostics.length} diagnostic(s)`,
  };
}

export function printPublicHelp() {
  console.log(`RCL public CLI contract

Core verification:
  rcl --version                 Print package version
  rcl version --json            Print version contract metadata
  rcl doctor                    Inspect runtime, sources, native tools and boundaries
  rcl check <file.rcl>          Validate source without executing it

Core execution:
  rcl compile <file.rcl>        Compile with the JavaScript reference compiler
  rcl run <file.rcl>            Execute with the JavaScript reference runtime
  rcl bytecode <file.rcl>       Emit self-hosted RBC bytecode
  rcl native <file.rcl>         Compile and execute through the host native VM
  rcl portable-run <target> <file.rcl>
                               Use windows, wasm-vm, linux or android explicitly

Persistent governed sessions:
  rcl session init <source.rcl> <directory>
  rcl session invoke <directory> <command.json>
  rcl session inspect <directory>
  rcl session history <directory> [--from-revision <n>] [--limit <n>]
  rcl session history-verify <page-or-pages.json> [--expected-root <sha256>]
  rcl session verify <directory> [--reference]
  rcl session backup <directory> <new-directory>
  rcl session backup-verify <directory> [--expected-backup-root <sha256>]
  rcl session recover <directory> --repair-incomplete-tail
  rcl session compile <source.rcl> <output.rbc> [--bootstrap]
  Existing sessions: --expected-root <sha256> --minimum-revision <integer>
  Native sessions: --state-root-v3-candidate (opt-in; v2 remains default)
                   --reject-projected-ast (reject lossy AST projections)

Editor previews:
  rcl lsp-rename-preview <source.rcl> <facet> <new-leaf> <new-directory>
                               Export renamed.rcl and a bound edit preview
  Optional type modules: --types <directory-or-file>

Use the project README for the complete advanced command catalogue.`);
}
