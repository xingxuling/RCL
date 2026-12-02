import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { publishBytecode } from './native-bytecode-output.mjs';
import { ensureNativeCompilerOutputIsSeparate } from './native-vm.mjs';
import { RCL_SEMANTIC_STATE_ROOT_V2, verifyNativeSemanticStateRoot } from './semantic-state-root.mjs';
import { decodeUtf8 } from './utf8-file.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const sha256 = value => createHash('sha256').update(value).digest('hex');

function removeWorkerDirectory(directory) {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

export function ensureHttpCompilerOutputIsSeparate(output, source, binding) {
  const assets = [binding.binary, binding.compilerBinary, binding.compilerArtifact];
  const inputs = [source, ...assets.map(asset => path.resolve(ROOT, asset.path))];
  ensureNativeCompilerOutputIsSeparate(output, inputs);
}

function waitForWorker(directory, pid) {
  const ready = path.join(directory, 'ready.json');
  const failure = path.join(directory, 'startup-error.txt');
  const deadline = performance.now() + 10_000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(ready) && performance.now() < deadline) {
    if (fs.existsSync(failure)) throw new Error(fs.readFileSync(failure, 'utf8'));
    Atomics.wait(delay, 0, 0, 25);
  }
  if (!fs.existsSync(ready)) throw new Error('RCL_HTTP_WORKER_STARTUP_TIMEOUT');
  const started = JSON.parse(fs.readFileSync(ready, 'utf8'));
  if (started.pid !== pid || !Number.isInteger(started.port) || started.port < 1 || started.port > 65535) {
    throw new Error('RCL_HTTP_WORKER_READY_BINDING');
  }
  return started.port;
}

/** Loopback HTTP adapter whose compilation and execution run in the native RCL toolchain. */
export function createPortableHttpTarget({ host = 'windows' } = {}) {
  if (host !== 'windows' && host !== 'linux') throw new Error('RCL_HTTP_HOST_UNSUPPORTED');
  if (host === 'windows' && process.platform !== 'win32') throw new Error('RCL_HTTP_WINDOWS_HOST_REQUIRED');
  if (host === 'linux' && (process.platform !== 'linux' || process.arch !== 'x64')) throw new Error('RCL_HTTP_LINUX_X64_REQUIRED');

  const token = randomBytes(32).toString('hex');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-target-'));
  let child;
  try {
    const log = fs.openSync(path.join(directory, 'worker.log'), 'w');
    try {
      child = spawn(process.execPath, [path.join(ROOT, 'src/portable-http-worker.mjs'), directory, token, host], {
        stdio: ['ignore', log, log], windowsHide: true,
      });
    } finally { fs.closeSync(log); }
    // spawn can report an error after the synchronous startup call has returned.
    child.on('error', () => {});
    if (child.pid === undefined) throw new Error('RCL_HTTP_WORKER_SPAWN_FAILED');
    const port = waitForWorker(directory, child.pid);
    return connectWorker(directory, child, port, token);
  } catch (error) {
    try { child?.kill(); }
    finally { removeWorkerDirectory(directory); }
    throw error;
  }
}

function connectWorker(directory, child, port, token) {
  const endpoint = `http://127.0.0.1:${port}`;
  let sequence = 0;
  let disposed = false;
  function request(route, value, overrideToken = token) {
    const file = value === undefined ? null : path.join(directory, `request-${sequence++}.json`);
    let result;
    try {
      if (file) fs.writeFileSync(file, JSON.stringify(value));
      result = spawnSync(process.execPath, [path.join(ROOT, 'src/portable-http-client.mjs'), endpoint, overrideToken, route, ...(file ? [file] : [])], {
        timeout: 70_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
      });
    } finally { if (file) fs.rmSync(file, { force: true }); }
    let body;
    try { body = JSON.parse(decodeUtf8(result.stdout ?? Buffer.alloc(0), 'RCL_HTTP_CLIENT_UTF8_INVALID')); }
    catch (error) {
      const diagnostic = result.stderr?.toString('utf8') || result.error?.message || error.message;
      throw new Error(`RCL_HTTP_CLIENT_PROTOCOL:${diagnostic}`, { cause: error });
    }
    if (result.status !== 0 || !body.ok) throw Object.assign(new Error(JSON.stringify(body)), { code: body.code });
    if (body.pid !== undefined && body.pid !== child.pid) throw new Error('RCL_HTTP_WORKER_IDENTITY_CHANGED');
    return body;
  }
  const health = request('/health');
  if (health.pid !== child.pid || !health.binding) throw new Error('RCL_HTTP_WORKER_HEALTH_BINDING');
  return {
    environment: 'server',
    binding: { ...health.binding, execution: 'Native RCL compiler/VM behind authenticated loopback HTTP',
      context: 'server', transport: 'HTTP_LOOPBACK_127_0_0_1', workerPid: child.pid, hostedDeploymentClaimed: false },
    compile(source, output) {
      if (disposed) throw new Error('RCL_HTTP_TARGET_CLOSED');
      if (output !== undefined) ensureHttpCompilerOutputIsSeparate(output, source, health.binding);
      const started = performance.now();
      const bytes = fs.readFileSync(source);
      const text = bytes.toString('utf8');
      if (!Buffer.from(text, 'utf8').equals(bytes)) {
        throw Object.assign(new Error('RCL_HTTP_SOURCE_UTF8_INVALID'), { code: 'RCL_HTTP_SOURCE_UTF8_INVALID' });
      }
      const sourceHash = sha256(bytes);
      const body = request('/compile', { source: text, sourceHash });
      const bytecode = Buffer.from(body.bytecode, 'base64');
      if (sha256(bytecode) !== body.artifactHash || body.sourceHash !== sourceHash) throw new Error('RCL_HTTP_COMPILE_REPLY_BINDING');
      if (output !== undefined) {
        ensureHttpCompilerOutputIsSeparate(output, source, health.binding);
        publishBytecode(output, bytecode);
      }
      return { bytecode, ms: performance.now() - started };
    },
    execute(file, sourceRoot) {
      if (disposed) throw new Error('RCL_HTTP_TARGET_CLOSED');
      const started = performance.now();
      const bytecode = fs.readFileSync(file);
      const artifactHash = sha256(bytecode);
      const body = request('/execute', { bytecode: bytecode.toString('base64'), artifactHash, sourceRoot });
      if (body.artifactHash !== artifactHash) throw new Error('RCL_HTTP_EXECUTE_REPLY_BINDING');
      const result = verifyNativeSemanticStateRoot(body.result, {
        requireNativeRoot: true,
        expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2,
      });
      if (sourceRoot && result.sourceRoot !== sourceRoot) throw new Error('RCL_HTTP_SOURCE_ROOT_MISMATCH');
      return { result, ms: performance.now() - started };
    },
    inspectHealth() { return request('/health'); },
    assertUnauthorizedRejected() {
      try { request('/health', undefined, '0'.repeat(64)); }
      catch (error) {
        if (error.code === 'RCL_HTTP_AUTHORITY_DENIED') return true;
        throw error;
      }
      return false;
    },
    dispose() {
      if (disposed) return removeWorkerDirectory(directory);
      disposed = true;
      try { request('/shutdown', {}); }
      finally {
        try { child.kill(); }
        finally { removeWorkerDirectory(directory); }
      }
    },
  };
}
