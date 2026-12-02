import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { decodeBytecode } from './bytecode.mjs';
import { RCLNativeVMError, runNativeBytecode } from './native-vm.mjs';
import { RCL_SEMANTIC_STATE_ROOT_V2 } from './semantic-state-root.mjs';

const root = path.resolve(import.meta.dirname, '..');
const executeFile = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const errorWithCode = (code, message = code) => Object.assign(new Error(message), { code });
const buildInputs = [
  'native/rclvm.c', 'native/rclvm.h', 'native/rclc.c', 'native/semantic_state_v2.h',
  'native/identifier_profile.h', 'native/number_format_ryu.h', 'native/sequence-compiler/compiler-daemon.c',
];

function publishBytecode(outputPath, bytecode) {
  const temporary = path.join(path.dirname(outputPath), `.rcl-resident-${randomUUID()}.rbc`);
  const fd = fs.openSync(temporary, 'wx');
  try {
    try { fs.writeFileSync(fd, bytecode); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, outputPath);
  } finally { fs.rmSync(temporary, { force: true }); }
}

async function buildCompiler(directory) {
  const stage = path.join(directory, 'build');
  const sources = buildInputs.map(file => {
    const bytes = fs.readFileSync(path.join(root, file));
    const snapshot = path.join(stage, file);
    fs.mkdirSync(path.dirname(snapshot), { recursive: true });
    fs.writeFileSync(snapshot, bytes);
    return { path: file, sha256: sha256(bytes) };
  });
  const args = [
    '-O2', '-std=c11', '-DRCLVM_EMBEDDED_ONLY', '-I', 'native', 'native/rclvm.c',
    'native/sequence-compiler/compiler-daemon.c', '-o', 'rclcd', '-lcrypto', '-lm',
  ];
  try { await executeFile('cc', args, { cwd: stage, timeout: 120_000 }); }
  catch (error) { throw errorWithCode('RCLC_LINUX_RESIDENT_BUILD', error.stderr || error.message); }
  const executable = path.join(stage, 'rclcd');
  const bytes = fs.readFileSync(executable);
  return { executable, binary: { sha256: sha256(bytes), bytes: bytes.length }, sources, args };
}

/** Build a Linux native compiler from captured source files and keep one C ABI instance resident. */
export async function createLinuxResidentCompiler() {
  if (process.platform !== 'linux') throw errorWithCode('RCLC_RESIDENT_LINUX_REQUIRED');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-linux-resident-'));
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    const build = await buildCompiler(directory);
    return await openCompiler(directory, build, cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function openCompiler(directory, build, cleanup) {
  const token = randomUUID();
  const child = spawn(build.executable, [directory, token], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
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
  lines.on('line', wire => {
    try {
      if (!pending) throw errorWithCode('RCLC_RESIDENT_UNEXPECTED_REPLY');
      const payload = JSON.parse(wire);
      const waiter = pending;
      pending = undefined;
      clearTimeout(waiter.timer);
      waiter.resolve({ wire, payload });
    } catch (error) {
      fail(error);
      child.kill();
    }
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

  async function compileOnce(compilerPath, sourcePath, outputPath) {
    const started = performance.now();
    const compiler = fs.readFileSync(compilerPath);
    const source = fs.readFileSync(sourcePath);
    fs.writeFileSync(path.join(directory, 'compiler.rbc'), compiler);
    fs.writeFileSync(path.join(directory, 'source.rcl'), source);
    const id = ++request;
    const response = receive(300_000);
    child.stdin.write(frame + '\n');
    const { wire, payload: metrics } = await response;
    if (metrics?.pid !== child.pid || metrics.token !== token || metrics.request !== id) {
      const mismatch = errorWithCode('RCLC_RESIDENT_REPLY_BINDING');
      fail(mismatch);
      child.kill();
      throw mismatch;
    }
    const compilerTrace = {
      frame, replyLine: wire, metrics, compilerHash: sha256(compiler), sourceHash: sha256(source),
      nativePid: child.pid, request: id, instance: metrics.instance,
    };
    if (metrics.status === 'error') {
      throw Object.assign(errorWithCode(metrics.code, metrics.message), { compilerTrace });
    }
    if (metrics.status !== 'ok' || metrics.output !== output || !Number.isSafeInteger(metrics.executedInstructions)
        || metrics.executedInstructions <= 0 || metrics.executedInstructions > metrics.instructionBudget
        || metrics.instructionBudget !== 300_000_000 || !Number.isSafeInteger(metrics.instance) || metrics.instance < 1) {
      throw errorWithCode('RCLC_RESIDENT_METRICS_BINDING');
    }
    const bytecode = fs.readFileSync(output);
    if (bytecode.length !== metrics.bytes) throw errorWithCode('RCLC_RESIDENT_OUTPUT_LENGTH');
    if (outputPath !== undefined) publishBytecode(outputPath, bytecode);
    compilerTrace.artifactHash = sha256(bytecode);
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
      return runExclusive(() => compileOnce(compilerPath, sourcePath, outputPath));
    },
    compileAndExecute(compilerPath, sourcePath, expectedSourceRoot, outputPath) {
      return runExclusive(async () => {
        const compiled = await compileOnce(compilerPath, sourcePath);
        const { sourceRoot } = decodeBytecode(compiled.bytecode);
        if (!/^[0-9a-f]{64}$/u.test(sourceRoot ?? '') || (expectedSourceRoot !== undefined && sourceRoot !== expectedSourceRoot)) {
          throw errorWithCode('RCLC_RESIDENT_SOURCE_ROOT_MISMATCH');
        }
        const executed = runNativeBytecode(compiled.bytecode, {
          requireNativeStateRoot: true,
          stateRootAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2,
        });
        if (executed.status !== 'ok') throw new RCLNativeVMError(executed);
        if (executed.sourceRoot !== sourceRoot) throw errorWithCode('RCLC_RESIDENT_SOURCE_ROOT_MISMATCH');
        if (outputPath !== undefined) publishBytecode(outputPath, compiled.bytecode);
        return { compiled, executed };
      });
    },
    dispose() {
      disposed ??= (async () => {
        await active?.catch(() => {});
        if (!terminalError) child.stdin.end('QUIT\n');
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
        try {
          const result = await exited;
          if (result.code !== 0 || result.signal !== null) throw errorWithCode('RCLC_RESIDENT_UNCLEAN_EXIT');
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
