import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compileRealityToBytecode, decodeBytecode, RCL_BYTECODE_VERSION, RCL_BYTECODE_SESSION_FEATURE_VERSION } from './bytecode.mjs';
import { findOutputInputAlias } from './atomic-file-output.mjs';
import { publishBytecode } from './native-bytecode-output.mjs';
import { defaultNativeExecutablePath, defaultNativeVmPath, materializeNativeVm } from './native-vm-materialization.mjs';
import { nativeLinuxArtifactBinding } from './native-linux-build-contract.mjs';
import { decodeUtf8 } from './utf8-file.mjs';
import {
  createNativeVmExecutionAttestation,
  verifyNativeVmExecutionAttestation,
} from './native-vm-execution-attestation.mjs';
import {
  RCL_NATIVE_STATE_ROOT_ALGORITHM,
  RCL_DEFAULT_NATIVE_STATE_ROOT_ALGORITHM,
  RCLSemanticStateRootError,
  semanticStateRoot,
  semanticStateRootForAlgorithm,
  semanticValue,
  verifyNativeSemanticStateRoot,
} from './semantic-state-root.mjs';

export {
  RCL_NATIVE_STATE_ROOT_ALGORITHM,
  semanticStateRoot,
  verifyNativeSemanticStateRoot,
};

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_NATIVE_VM_PATH = defaultNativeVmPath(ROOT);
export const DEFAULT_NATIVE_COMPILER_PATH = defaultNativeExecutablePath(ROOT, 'rclc');

export class RCLNativeVMError extends Error {
  constructor(payload, details = {}) {
    super(payload?.message ?? 'RCL native VM execution failed');
    this.name = 'RCLNativeVMError';
    this.code = payload?.code ?? 'RCL_NATIVE_FAILURE';
    this.payload = payload;
    this.diagnostic = payload?.diagnostic ?? payload?.cause?.diagnostic ?? null;
    this.details = details;
  }
}

function parsePayload(text, fallback) {
  try { return JSON.parse(text); }
  catch { return fallback; }
}

function isNativeExecutionError(payload) {
  return payload?.code === 'RCL_NATIVE_OUTPUT' || payload?.status === 'error';
}

export function nativeExecutionDiagnostic(payload) {
  if (!isNativeExecutionError(payload)) return null;
  return {
    code: payload.code ?? 'RCL_NATIVE_FAILURE',
    message: payload.message ?? 'Native VM execution failed',
  };
}

function verifyNativePayload(payload, options) {
  if (isNativeExecutionError(payload)) return payload;
  try {
    return verifyNativeSemanticStateRoot(payload, {
      requireNativeRoot: options.requireNativeStateRoot === true,
      expectedAlgorithm: options.stateRootAlgorithm,
      rejectProjectedAst: options.rejectProjectedAst === true,
    });
  } catch (error) {
    if (error instanceof RCLSemanticStateRootError) {
      throw new RCLNativeVMError({ code: error.code, message: error.message }, error.details);
    }
    throw error;
  }
}

function bindNativeExecutionAttestation(payload, materialization, programBytecodeSha256) {
  let observedBinarySha256;
  try { observedBinarySha256 = sha256File(materialization.vmPath); }
  catch (error) {
    throw new RCLNativeVMError({ code: 'RCL_NATIVE_VM_BINARY_CHANGED', message: 'Cannot verify the executable after native VM dispatch' },
      { materialization, cause: error.code });
  }
  const expectedBinarySha256 = materialization.binarySha256 ?? materialization.build?.binarySha256;
  if (observedBinarySha256 !== expectedBinarySha256) {
    throw new RCLNativeVMError({ code: 'RCL_NATIVE_VM_BINARY_CHANGED', message: 'The native VM executable changed during dispatch' },
      { materialization, observedBinarySha256 });
  }
  const attestation = createNativeVmExecutionAttestation(materialization, payload, { programBytecodeSha256 });
  const verdict = verifyNativeVmExecutionAttestation(attestation, { expectedProgramBytecodeSha256: programBytecodeSha256 });
  if (!verdict.ok) {
    throw new RCLNativeVMError({
      code: 'RCL_NATIVE_VM_EXECUTION_ATTESTATION_FAILED',
      message: 'Native VM execution could not be bound to a valid executable artifact attestation',
    }, { materialization, attestation, attestationVerification: verdict });
  }
  return { ...payload, nativeVmExecutionAttestation: attestation };
}

function sha256File(file) {
  const hash = createHash('sha256');
  const bytes = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    let count;
    while ((count = fs.readSync(fd, bytes, 0, bytes.length, null)) > 0) hash.update(bytes.subarray(0, count));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function resolveRunnableNativeVm(options) {
  try {
    const materialization = materializeNativeVm(ROOT, {
      vmPath: options.vmPath,
      buildIfMissing: options.buildIfMissing,
      makePath: options.makePath,
      env: options.buildEnv ?? options.env,
      maxBuffer: options.buildMaxBuffer,
      buildTimeout: options.buildTimeout,
    });
    if (process.platform === 'linux' && materialization.vmPath === path.join(ROOT, 'native', 'linux', 'rclvm')) {
      const binding = nativeLinuxArtifactBinding(ROOT, 'binary');
      return { ...materialization, sourceRoot: binding.sourceRoot, binarySha256: binding.binarySha256 };
    }
    return materialization;
  } catch (error) {
    if (error?.code) {
      throw new RCLNativeVMError({ code: error.code, message: error.message }, error.details ?? {});
    }
    throw error;
  }
}

export function runNativeBytecode(bytecodeOrPath, options = {}) {
  const inMemory = Buffer.isBuffer(bytecodeOrPath) || bytecodeOrPath instanceof Uint8Array;
  if (!inMemory && typeof bytecodeOrPath !== 'string') {
    throw new TypeError('runNativeBytecode expects a bytecode Buffer, Uint8Array, or path');
  }
  const stateRootAlgorithm = options.stateRootAlgorithm
    ?? options.env?.RCL_SEMANTIC_STATE_ROOT_ALGORITHM
    ?? process.env.RCL_SEMANTIC_STATE_ROOT_ALGORITHM
    ?? RCL_DEFAULT_NATIVE_STATE_ROOT_ALGORITHM;
  semanticStateRootForAlgorithm({}, stateRootAlgorithm);
  options = { ...options, stateRootAlgorithm };
  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-'));
  const bytecodePath = path.join(temporaryDir, 'program.rbc');
  try {
    if (inMemory) fs.writeFileSync(bytecodePath, bytecodeOrPath);
    else {
      try { fs.copyFileSync(bytecodeOrPath, bytecodePath); }
      catch (error) {
        throw new RCLNativeVMError({ code: 'RCL_NATIVE_OPEN_FAILED', message: `Cannot open bytecode '${bytecodeOrPath}': ${error.message}` }, { inputPath: bytecodeOrPath });
      }
    }
    const programBytecodeSha256 = sha256File(bytecodePath);
    const materialization = resolveRunnableNativeVm(options);
    const result = spawnSync(materialization.vmPath, [bytecodePath], {
      env: {
        ...process.env,
        ...(options.env ?? {}),
        ...(options.stateRootAlgorithm === undefined ? {} : { RCL_SEMANTIC_STATE_ROOT_ALGORITHM: options.stateRootAlgorithm }),
      },
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      timeout: options.timeout ?? 30_000,
    });
    if (result.error) {
      const output = result.output && result.output.map(chunk => chunk?.toString('utf8') ?? chunk);
      const context = { ...result, output, stdout: result.stdout?.toString('utf8') ?? result.stdout, stderr: result.stderr?.toString('utf8') ?? result.stderr };
      throw new RCLNativeVMError({ code: 'RCL_NATIVE_PROCESS', message: result.error.message }, { result: context, materialization });
    }
    if (result.status !== 0) {
      const stderr = result.stderr.toString('utf8');
      const payload = parsePayload(stderr.trim(), { code: 'RCL_NATIVE_PROCESS', message: stderr.trim() || `Native VM exited with ${result.status}` });
      throw new RCLNativeVMError(payload, { status: result.status, stdout: result.stdout.toString('utf8'), stderr, materialization });
    }
    let stdout;
    try {
      stdout = decodeUtf8(result.stdout, 'RCL_NATIVE_OUTPUT');
    } catch (error) {
      if (error.code !== 'RCL_NATIVE_OUTPUT') throw error;
      return { status: 'error', code: error.code, message: 'Native VM returned invalid UTF-8' };
    }
    const payload = parsePayload(stdout, { status: 'error', code: 'RCL_NATIVE_OUTPUT', message: 'Native VM returned invalid JSON', raw: stdout });
    const verified = verifyNativePayload(payload, options);
    if (isNativeExecutionError(verified)) return verified;
    return bindNativeExecutionAttestation(verified, materialization, programBytecodeSha256);
  } finally {
    fs.rmSync(temporaryDir, { recursive: true, force: true });
  }
}

export function runRealityNative(sourceOrProgram, options = {}) {
  const bytecode = compileRealityToBytecode(sourceOrProgram);
  return runNativeBytecode(bytecode, options);
}

export function validateNativeCompilerArtifact(bytecode) {
  const { version, instructions } = decodeBytecode(bytecode);
  if (version.major !== RCL_BYTECODE_VERSION.major || version.minor < RCL_BYTECODE_VERSION.minor
    || version.minor > RCL_BYTECODE_SESSION_FEATURE_VERSION.minor) {
    throw new Error(`Unsupported RBC version ${version.major}.${version.minor}`);
  }
  const unsupported = instructions.find(instruction => instruction.name.startsWith('UNKNOWN_'));
  if (unsupported) throw new Error(`Unknown RBC opcode ${unsupported.op} at instruction ${unsupported.index}`);
}

export function ensureNativeCompilerOutputIsSeparate(outputPath, inputPaths, retainedInput) {
  const inputPath = findOutputInputAlias(outputPath, inputPaths, retainedInput);
  if (inputPath !== undefined) {
    throw new RCLNativeVMError({ code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION', message: `Compiler output '${outputPath}' would replace input '${inputPath}'` }, { outputPath, inputPath });
  }
}

export function publishNativeCompilerBytecode(outputPath, bytecode, inputPaths, retainedInput) {
  const check = () => ensureNativeCompilerOutputIsSeparate(outputPath, inputPaths, retainedInput);
  check();
  publishBytecode(outputPath, bytecode, check);
}

export function ensureBoundCompilerOutputIsSeparate(outputPath, sourcePath, binding) {
  const assets = [binding.binary, binding.compilerBinary, binding.compilerArtifact];
  const inputs = [sourcePath, ...assets.map(asset => path.resolve(ROOT, asset.path))];
  ensureNativeCompilerOutputIsSeparate(outputPath, inputs);
}

export function runNativeCompiler(compilerBytecodePath, sourcePath, outputPath, options = {}) {
  const compilerPath = options.compilerPath ?? DEFAULT_NATIVE_COMPILER_PATH;
  if (!fs.existsSync(compilerPath)) {
    throw new RCLNativeVMError({ code: 'RCL_NATIVE_COMPILER_MISSING', message: `Native compiler binary is missing at ${compilerPath}` });
  }
  for (const [name, value] of Object.entries({ compilerBytecodePath, sourcePath, outputPath })) {
    if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${name} must be a non-empty path`);
  }
  const inputPaths = [sourcePath, compilerBytecodePath, compilerPath];
  ensureNativeCompilerOutputIsSeparate(outputPath, inputPaths);
  let nativeCompilerBinding;
  if (process.platform === 'linux' && compilerPath === path.join(ROOT, 'native', 'linux', 'rclc')) {
    try { nativeCompilerBinding = nativeLinuxArtifactBinding(ROOT, 'compiler'); }
    catch (error) { throw new RCLNativeVMError({ code: error.code, message: error.message }); }
  }

  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  const env = { ...process.env, ...options.env };
  if (options.outputState) env.RCLC_OUTPUT_STATE = options.outputState;
  const directWindowsOutput = process.platform === 'win32' && compilerPath === DEFAULT_NATIVE_COMPILER_PATH;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-compiler-'));
  const nativeOutput = directWindowsOutput ? outputPath : path.join(directory, 'program.rbc');
  try {
    const sourceInput = path.join(directory, 'source.rcl');
    const compilerInput = path.join(directory, 'compiler.rbc');
    for (const [input, snapshot, code] of [
      [sourcePath, sourceInput, 'RCLC_SOURCE_IO'],
      [compilerBytecodePath, compilerInput, 'RCLC_COMPILER_FAILURE'],
    ]) {
      try { fs.copyFileSync(input, snapshot); }
      catch (error) { throw new RCLNativeVMError({ code, message: error.message }); }
    }
    const result = spawnSync(compilerPath, [compilerInput, sourceInput, nativeOutput], {
      encoding: 'buffer',
      env,
      maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
      timeout: options.timeout ?? 30_000,
    });
    const processDetails = () => ({ ...result, stdout: result.stdout?.toString('utf8') ?? null, stderr: result.stderr?.toString('utf8') ?? null,
      output: result.output?.map(chunk => chunk?.toString('utf8') ?? chunk) });
    if (result.error) throw new RCLNativeVMError({ code: 'RCL_NATIVE_COMPILER_PROCESS', message: result.error.message }, { result: processDetails() });
    if (result.status !== 0) {
      const stderr = result.stderr.toString('utf8');
      const payload = parsePayload(stderr.trim(), {
        code: 'RCL_NATIVE_COMPILER_PROCESS',
        message: stderr.trim() || `Native compiler exited with ${result.status}`,
      });
      throw new RCLNativeVMError(payload, { status: result.status, stdout: result.stdout.toString('utf8'), stderr });
    }
    let payload;
    try {
      const stdout = decodeUtf8(result.stdout, 'RCL_NATIVE_COMPILER_OUTPUT').trim();
      payload = stdout === '' ? { status: 'ok' } : JSON.parse(stdout);
      if (payload?.status !== 'ok' && payload?.status !== 'error') throw new Error('Unknown compiler receipt status');
      if (payload.status === 'ok' && payload.output !== undefined && payload.output !== nativeOutput) {
        throw new Error('Compiler receipt output does not match its requested artifact');
      }
    } catch (error) {
      throw new RCLNativeVMError({ code: 'RCL_NATIVE_COMPILER_OUTPUT', message: `Invalid native compiler receipt: ${error.message}` }, { result: processDetails() });
    }
    if (payload.status === 'error') throw new RCLNativeVMError(payload, { result: processDetails() });
    if (!fs.lstatSync(nativeOutput, { throwIfNoEntry: false })?.isFile()) {
      throw new RCLNativeVMError({ code: 'RCL_NATIVE_COMPILER_OUTPUT', message: `Native compiler did not create a regular output file for ${outputPath}` }, { result: processDetails() });
    }
    const bytecode = fs.readFileSync(nativeOutput);
    try {
      if (payload?.bytes !== undefined && payload.bytes !== bytecode.length) throw new Error('Compiler receipt byte count does not match its artifact');
      validateNativeCompilerArtifact(bytecode);
    } catch (error) {
      throw new RCLNativeVMError({ code: 'RCL_NATIVE_COMPILER_OUTPUT', message: `Invalid native compiler artifact: ${error.message}` }, { result: processDetails() });
    }
    if (!directWindowsOutput) {
      publishNativeCompilerBytecode(outputPath, bytecode, inputPaths);
      if (payload?.output === nativeOutput) payload.output = outputPath;
    }
    return { ...payload, ...(nativeCompilerBinding ? { nativeCompilerBinding } : {}), outputPath, bytecode };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJson(value[key])]));
  }
  return value;
}

function equalJson(left, right) {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

export async function verifyNativeParity(source, options = {}) {
  const [{ runReality }, { compileReality }] = await Promise.all([import('./runtime.mjs'), import('./compiler.mjs')]);
  const program = compileReality(source);
  const native = runRealityNative(program, options.nativeRuntime ?? {});
  const reference = await runReality(program, { stateRootAlgorithm: native.stateRootAlgorithm, ...(options.referenceRuntime ?? {}) });
  const referenceSemanticStateRoot = semanticStateRootForAlgorithm(reference.state, native.stateRootAlgorithm);
  const parity = {
    state: equalJson(semanticValue(native.state), semanticValue(reference.state)),
    projections: native.projections.length === reference.projections.length,
    history: native.history.length === reference.history.length,
    roots: native.history.every((record, index) => record.beforeRoot === reference.history[index]?.beforeRoot && record.afterRoot === reference.history[index]?.afterRoot
      && record.stateRootAlgorithm === reference.history[index]?.stateRootAlgorithm),
    semanticStateRoot: native.semanticStateRoot === referenceSemanticStateRoot,
  };
  const nativeAuthority = {
    algorithm: native.stateRootAlgorithm,
    emittedByNative: native.nativeStateRoot !== null,
    verified: native.stateRootVerified === true,
    parity: native.stateRootParity === true,
  };
  return { ok: Object.values(parity).every(Boolean), parity, nativeAuthority, reference, native };
}
