import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compileRealityToBytecode, compileRealitySessionBytecode } from './bytecode.mjs';
import { runNativeCompiler } from './native-vm.mjs';
import { sessionError } from './session-contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const digest = value => createHash('sha256').update(value).digest('hex');
let cachedCompiler;

function loadSessionCompiler() {
  const source = ['compiler-core.rcl', 'session-compiler-core.rcl', 'session-compiler-main.rcl']
    .map(name => fs.readFileSync(path.join(ROOT, 'selfhost', name), 'utf8')).join('\n');
  if (cachedCompiler?.source !== source) {
    const bytecode = compileRealityToBytecode(source);
    cachedCompiler = { source, bytecode, sourceHash: digest(source), root: digest(bytecode) };
  }
  return cachedCompiler;
}

export function compileRealitySessionNative(source, options = {}) {
  if (typeof source !== 'string') throw sessionError('RCL_SESSION_SOURCE_TEXT_REQUIRED');
  const expected = compileRealitySessionBytecode(source);
  const compiler = loadSessionCompiler();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-session-compiler-'));
  try {
    const sessionCompilerPath = path.join(directory, 'session-compiler.rbc');
    fs.writeFileSync(sessionCompilerPath, compiler.bytecode);
    const sourcePath = path.join(directory, 'program.rcl');
    fs.writeFileSync(sourcePath, source);
    const target = runNativeCompiler(sessionCompilerPath, sourcePath, path.join(directory, 'session.rbc'), { timeout: 60_000, ...options });
    if (!target.bytecode.equals(expected)) throw sessionError('RCL_SESSION_COMPILER_TARGET_PARITY_MISMATCH');
    return {
      bytecode: target.bytecode,
      evidence: {
        format: 'rcl.session-compiler-evidence.v1', compilerOwner: 'RCL', executionOwner: 'native-vm',
        sourceHash: digest(source), compilerSourceHash: compiler.sourceHash,
        compilerRoot: compiler.root, bytecodeRoot: digest(target.bytecode),
        compilerBootstrap: 'JavaScript-to-RCL-bytecode', targetByteParity: true, referenceExecutionFallback: false,
      },
    };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
