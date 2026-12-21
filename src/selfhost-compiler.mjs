import { nativeSyntax } from './parser.mjs';
import { tryCompileReality } from './compiler.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileRealityToBytecode } from './bytecode.mjs';
import { publishBytecode } from './native-bytecode-output.mjs';
import { DEFAULT_NATIVE_COMPILER_PATH, ensureNativeCompilerOutputIsSeparate, runNativeCompiler } from './native-vm.mjs';
import { readUtf8File } from './utf8-file.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const SELFHOST_COMPILER_CORE_PATH = path.join(ROOT, 'selfhost', 'compiler-core.rcl');
export const SELFHOST_COMPILER_MAIN_PATH = path.join(ROOT, 'selfhost', 'compiler-main.rcl');
export const DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH = path.join(ROOT, 'selfhost', 'compiler.rbc');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function compilerSourcePaths(options) {
  return [options.corePath ?? SELFHOST_COMPILER_CORE_PATH, options.mainPath ?? SELFHOST_COMPILER_MAIN_PATH];
}

export function readSelfHostedCompilerSource(options = {}) {
  return compilerSourcePaths(options).map(file => readUtf8File(file)).join('\n');
}

export function bootstrapSelfHostedCompiler(options = {}) {
  const outputPath = options.outputPath ?? DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
  const compilerPath = options.compilerPath ?? DEFAULT_NATIVE_COMPILER_PATH;
  const inputPaths = options.source == null ? [...compilerSourcePaths(options), compilerPath] : [compilerPath];
  ensureNativeCompilerOutputIsSeparate(outputPath, inputPaths);
  const source = options.source ?? readSelfHostedCompilerSource(options);
  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-selfhost-bootstrap-'));
  const sourcePath = path.join(temporaryDir, 'compiler.rcl');
  const c0Path = path.join(temporaryDir, 'compiler-c0.rbc');
  const c1Path = path.join(temporaryDir, 'compiler-c1.rbc');
  const c2Path = path.join(temporaryDir, 'compiler-c2.rbc');

  try {
    const c0 = Buffer.from(compileRealityToBytecode(source));
    fs.writeFileSync(sourcePath, source);
    fs.writeFileSync(c0Path, c0);
    const first = runNativeCompiler(c0Path, sourcePath, c1Path, {
      outputState: 'compiler.output',
      timeout: options.timeout ?? 300_000,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      compilerPath,
    });
    const second = runNativeCompiler(c1Path, sourcePath, c2Path, {
      outputState: 'compiler.output',
      timeout: options.timeout ?? 300_000,
      maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
      compilerPath,
    });
    if (!c0.equals(first.bytecode) || !first.bytecode.equals(second.bytecode)) {
      throw new Error('RCL self-hosted compiler did not reach a byte-identical C0/C1/C2 fixed point');
    }
    ensureNativeCompilerOutputIsSeparate(outputPath, inputPaths);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    publishBytecode(outputPath, second.bytecode);
    return Object.freeze({
      ok: true,
      format: 'rcl.selfhost.compiler.fixed-point.v1',
      outputPath,
      bytes: second.bytecode.length,
      sha256: sha256(second.bytecode),
      sourceSha256: sha256(source),
      byteIdentical: true,
      generations: { c0: sha256(c0), c1: sha256(first.bytecode), c2: sha256(second.bytecode) },
      native: {
        c0ToC1: first,
        c1ToC2: second,
      },
    });
  } finally {
    fs.rmSync(temporaryDir, { recursive: true, force: true });
  }
}

export function compileSourceFileSelfHosted(sourcePath, outputPath, options = {}) {
  const compilerArtifactPath = options.compilerArtifactPath ?? DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
  if (!fs.existsSync(compilerArtifactPath)) {
    throw new Error(`Self-hosted compiler artifact is missing at ${compilerArtifactPath}; run npm run build:selfhost-compiler`);
  }
  const source = readUtf8File(sourcePath);
  let normalized = source;
  if (/[^\x00-\x7f]/u.test(source)) {
    try {
      normalized = nativeSyntax(source);
      if (/数值|文本|真值|序列|真|假/u.test(source)) {
        const checked = tryCompileReality(source);
        if (checked.ok && checked.localizedRetry) normalized = nativeSyntax(source, true);
      }
    } catch {
      // Keep native-only syntax and native diagnostics on the original path.
      normalized = source;
    }
  }
  const invoke = input => runNativeCompiler(compilerArtifactPath, input, outputPath, {
    outputState: 'compiler.output',
    timeout: options.timeout ?? 60_000,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    compilerPath: options.compilerPath,
  });
  if (normalized === source) return invoke(sourcePath);
  ensureNativeCompilerOutputIsSeparate(outputPath, [sourcePath, compilerArtifactPath]);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-zh-'));
  try {
    const input = path.join(temp, 'canonical.rcl');
    fs.writeFileSync(input, normalized);
    return invoke(input);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export function compileSourceSelfHosted(source, options = {}) {
  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-selfhost-compile-'));
  const sourcePath = path.join(temporaryDir, 'source.rcl');
  const outputPath = path.join(temporaryDir, 'output.rbc');
  try {
    fs.writeFileSync(sourcePath, source);
    return compileSourceFileSelfHosted(sourcePath, outputPath, options).bytecode;
  } finally {
    fs.rmSync(temporaryDir, { recursive: true, force: true });
  }
}
