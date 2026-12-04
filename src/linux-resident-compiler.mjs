import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindFilePath } from './atomic-file-output.mjs';
import { decodeBytecode } from './bytecode.mjs';
import { buildLinuxResidentCompiler } from './linux-resident-compiler-build.mjs';
import { ensureNativeCompilerOutputIsSeparate, publishNativeCompilerBytecode, RCLNativeVMError, runNativeBytecode, validateNativeCompilerArtifact } from './native-vm.mjs';
import { readNativeUtf8Lines } from './native-utf8-lines.mjs';
import { createNativeStaging } from './native-staging.mjs';
import { RCL_SEMANTIC_STATE_ROOT_V2 } from './semantic-state-root.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const errorWithCode = (code, message = code) => Object.assign(new Error(message), { code });
const bundledVmPath = process.arch === 'x64' ? path.resolve(import.meta.dirname, '../native/linux/rclvm') : undefined;

/** Build a Linux native compiler from captured source files and keep one C ABI instance resident. */
export async function createLinuxResidentCompiler({ spawnProcess = spawn, execBuild } = {}) {
  if (process.platform !== 'linux') throw errorWithCode('RCLC_RESIDENT_LINUX_REQUIRED');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-linux-resident-'));
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    const build = await buildLinuxResidentCompiler(directory, execBuild);
    return await openCompiler(directory, build, cleanup, spawnProcess);
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function openCompiler(directory, build, cleanup, spawnProcess) {
  const token = randomUUID();
  const child = spawnProcess(build.executable, [directory, token], { stdio: ['pipe', 'pipe', 'pipe'] });
  let pending, terminalError, active, disposed;
  let stderr = '', request = 0;
  const fail = error => {
    terminalError ??= error;
    if (!pending) return;
    const waiter = pending;
    pending = undefined;
    clearTimeout(waiter.timer);
    waiter.reject(terminalError);
  };
  const exited = new Promise(resolve => child.once('close', (code, signal) => {
    fail(errorWithCode('RCLC_RESIDENT_EXIT', `Resident compiler exited (${code ?? signal}) ${stderr}`));
    resolve({ code, signal, pid: child.pid });
  }));
  child.on('error', fail);
  child.stdin.on('error', error => { fail(error); child.kill(); });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  const lines = readNativeUtf8Lines(child.stdout, {
    maxLineBytes: 1024 * 1024,
    limitCode: 'RCLC_RESIDENT_REPLY_LIMIT',
    invalidCode: 'RCLC_RESIDENT_REPLY_UTF8_INVALID',
    onLine(wire) {
      if (!pending) throw errorWithCode('RCLC_RESIDENT_UNEXPECTED_REPLY');
      const payload = JSON.parse(wire);
      const waiter = pending;
      pending = undefined;
      clearTimeout(waiter.timer);
      waiter.resolve({ wire, payload });
    },
    onError(error) {
      fail(error);
      child.kill();
    },
  });
  const receive = timeout => new Promise((resolve, reject) => {
    if (terminalError) { reject(terminalError); return; }
    const timer = setTimeout(() => { fail(errorWithCode('RCLC_RESIDENT_TIMEOUT')); child.kill(); }, timeout);
    pending = { timer, resolve, reject };
  });

  let ready;
  try {
    ready = await receive(10_000);
    if (ready.payload?.status !== 'ready' || ready.payload.protocol !== 'RCL_COMPILER_ABI_FILES_V1'
        || ready.payload.pid !== child.pid || ready.payload.token !== token) throw errorWithCode('RCLC_RESIDENT_READY_BINDING');
  } catch (error) {
    child.kill();
    await exited;
    lines.close();
    throw error;
  }
  const binding = {
    owner: 'RCL_NATIVE_COMPILER_C_ABI', platform: 'linux', arch: process.arch,
    protocol: ready.payload.protocol, pid: child.pid, token, readyReply: ready.wire,
    binary: build.binary, sourceBindings: build.sources, build: { command: 'cc', args: build.args },
    referenceCompilationUsed: false, compilerOutputOwner: 'RCL_COMPILER_RBC',
  };
  const output = path.join(directory, 'output.rbc');
  const frame = 'COMPILE\tcompiler.rbc\tsource.rcl\toutput.rbc';
  const executables = bundledVmPath ? [build.executable, bundledVmPath] : [build.executable];

  async function command(line) {
    const id = ++request;
    const response = receive(300_000);
    child.stdin.write(line + '\n');
    const { wire, payload } = await response;
    if (payload?.pid !== child.pid || payload.token !== token || payload.request !== id) {
      const mismatch = errorWithCode('RCLC_RESIDENT_REPLY_BINDING');
      fail(mismatch);
      child.kill();
      throw mismatch;
    }
    return { wire, payload };
  }

  async function compileOnce(compilerPath, sourcePath, outputPath) {
    const inputs = [compilerPath, sourcePath, ...executables];
    if (outputPath !== undefined) ensureNativeCompilerOutputIsSeparate(outputPath, inputs);
    const started = performance.now();
    const compiler = fs.readFileSync(compilerPath);
    const source = fs.readFileSync(sourcePath);
    if (!Buffer.from(source.toString('utf8'), 'utf8').equals(source)) throw errorWithCode('RCLC_RESIDENT_SOURCE_UTF8');
    const staging = createNativeStaging(directory, 'RCLC_RESIDENT_NATIVE_STAGING_CLEANUP');
    let bytecode, compilerTrace, failure;
    try {
      staging.write('compiler.rbc', compiler);
      staging.write('source.rcl', source);
      staging.output('output.rbc');
      const { wire, payload: metrics } = await command(frame);
      compilerTrace = {
        frame, replyLine: wire, metrics, compilerHash: sha256(compiler), sourceHash: sha256(source),
        nativePid: child.pid, request: metrics.request, instance: metrics.instance,
      };
      if (metrics.status === 'error') {
        throw Object.assign(errorWithCode(metrics.code, metrics.message), { compilerTrace });
      }
      if (metrics.status !== 'ok' || metrics.output !== output || !Number.isSafeInteger(metrics.executedInstructions)
          || metrics.executedInstructions <= 0 || metrics.executedInstructions > metrics.instructionBudget
          || metrics.instructionBudget !== 300_000_000 || !Number.isSafeInteger(metrics.instance) || metrics.instance < 1) {
        throw errorWithCode('RCLC_RESIDENT_METRICS_BINDING');
      }
      try { bytecode = fs.readFileSync(output); }
      catch (error) {
        if (error.code === 'ENOENT') throw errorWithCode('RCLC_RESIDENT_OUTPUT_MISSING');
        throw error;
      }
      if (bytecode.length !== metrics.bytes) throw errorWithCode('RCLC_RESIDENT_OUTPUT_LENGTH');
      try { validateNativeCompilerArtifact(bytecode); }
      catch (error) { throw errorWithCode('RCLC_RESIDENT_OUTPUT_INVALID', error.message); }
      compilerTrace.artifactHash = sha256(bytecode);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      if (terminalError) await exited;
      staging.cleanup(failure, compilerTrace?.artifactHash ? { compilerTrace } : undefined);
    }
    if (outputPath !== undefined) {
      try { publishNativeCompilerBytecode(outputPath, bytecode, inputs); }
      catch (error) { throw Object.assign(error, { compilerTrace }); }
    }
    return { bytecode, ms: performance.now() - started, compilerTrace };
  }

  async function runExclusive(operation) {
    if (disposed || terminalError) throw errorWithCode('RCLC_RESIDENT_CLOSED');
    if (active) throw errorWithCode('RCLC_RESIDENT_BACKPRESSURE');
    active = operation();
    try { return await active; }
    finally { active = undefined; }
  }

  return {
    binding,
    compile(compilerPath, sourcePath, outputPath) {
      return runExclusive(() => compileOnce(...[compilerPath, sourcePath, outputPath].map(bindFilePath)));
    },
    compileAndExecute(compilerPath, sourcePath, expectedSourceRoot, outputPath) {
      return runExclusive(async () => {
        const [compilerFile, sourceFile, destination] = [compilerPath, sourcePath, outputPath].map(bindFilePath);
        const inputs = [compilerFile, sourceFile, ...executables];
        if (destination !== undefined) ensureNativeCompilerOutputIsSeparate(destination, inputs);
        const compiled = await compileOnce(compilerFile, sourceFile);
        const { sourceRoot } = decodeBytecode(compiled.bytecode);
        if (!/^[0-9a-f]{64}$/u.test(sourceRoot ?? '') || (expectedSourceRoot !== undefined && sourceRoot !== expectedSourceRoot)) {
          throw errorWithCode('RCLC_RESIDENT_SOURCE_ROOT_MISMATCH');
        }
        const executed = runNativeBytecode(compiled.bytecode, {
          vmPath: bundledVmPath,
          requireNativeStateRoot: true,
          stateRootAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2,
        });
        if (executed.status !== 'ok') throw new RCLNativeVMError(executed);
        if (executed.sourceRoot !== sourceRoot) throw errorWithCode('RCLC_RESIDENT_SOURCE_ROOT_MISMATCH');
        if (destination !== undefined) {
          try { publishNativeCompilerBytecode(destination, compiled.bytecode, inputs); }
          catch (error) {
            throw Object.assign(error, {
              compilerTrace: compiled.compilerTrace,
              nativeVmExecutionAttestation: executed.nativeVmExecutionAttestation,
            });
          }
        }
        return { compiled, executed };
      });
    },
    verifyScopeRejection() {
      return runExclusive(async () => {
        const { payload } = await command('COMPILE\t../escape.rbc\tsource.rcl\toutput.rbc');
        if (payload.status !== 'error' || payload.code !== 'RCLC_PROTOCOL_SCOPE') {
          throw errorWithCode('RCLC_RESIDENT_SCOPE_NOT_REJECTED');
        }
        return payload;
      });
    },
    dispose({ cancelActive = false } = {}) {
      disposed ??= (async () => {
        const interrupted = cancelActive && Boolean(active) && child.kill('SIGKILL');
        if (interrupted) fail(errorWithCode('RCLC_RESIDENT_CANCELLED'));
        await active?.catch(() => {});
        if (!terminalError) child.stdin.end('QUIT\n');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        try {
          const result = await exited;
          if (!interrupted && (result.code !== 0 || result.signal !== null)) throw errorWithCode('RCLC_RESIDENT_UNCLEAN_EXIT');
          return result;
        } finally {
          clearTimeout(timer);
          lines.close();
          cleanup();
        }
      })();
      return disposed;
    },
  };
}
