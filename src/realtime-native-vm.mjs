import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { verifyNativeSemanticStateRoot } from './semantic-state-root.mjs';
import { decodeUtf8 } from './utf8-file.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stateRootAlgorithm = 'rcl.semantic-state-root.v2';

export function createRealtimeNativeVm({ binary, binaryDigest, error, includeOutput = false }) {
  function verifyBinary() {
    let actual;
    try { actual = hash(fs.readFileSync(binary)); }
    catch (cause) { throw Object.assign(error('RCL_REALTIME_NATIVE_BINARY_BINDING'), { cause }); }
    if (actual !== binaryDigest) throw error('RCL_REALTIME_NATIVE_BINARY_BINDING');
  }

  return async function execute(file, sourceRoot, deadline, signal) {
    verifyBinary();
    if (signal.aborted) throw error('RCL_REALTIME_CANCELLED');
    if (deadline <= performance.now()) throw error('RCL_REALTIME_DEADLINE_EXPIRED');

    const args = [file];
    const started = performance.now();
    const child = spawn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: stateRootAlgorithm },
    });
    const stdoutChunks = [];
    let stderr = '', stdoutLength = 0, reason = null, stopRequestedAt = null, stopSignalSent = false;
    function stop(code) {
      if (reason) return;
      reason = code;
      stopRequestedAt = performance.now();
      stopSignalSent = child.kill('SIGTERM');
    }
    const onAbort = () => stop('RCL_REALTIME_CANCELLED');
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    let timer;
    function expire() {
      const remaining = deadline - performance.now();
      if (remaining > 0) timer = setTimeout(expire, Math.max(1, remaining));
      else stop('RCL_REALTIME_DEADLINE_EXPIRED');
    }
    timer = setTimeout(expire, Math.max(1, deadline - performance.now()));
    child.stdout.on('data', chunk => {
      stdoutLength += chunk.length;
      if (stdoutLength > 16 * 1024 * 1024) stop('RCL_REALTIME_OUTPUT_LIMIT');
      else stdoutChunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => { stderr = (stderr + text).slice(-8192); });

    let processError;
    child.on('error', caught => { processError ??= caught; });
    let exit;
    try {
      exit = await new Promise(resolve => {
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    const ended = performance.now();
    const stdoutBytes = Buffer.concat(stdoutChunks);
    let stdout, encodingError;
    try {
      stdout = !reason && exit.code === 0 ? decodeUtf8(stdoutBytes, 'RCL_REALTIME_NATIVE_UTF8_INVALID') : stdoutBytes.toString('utf8');
    } catch (caught) {
      encodingError = caught;
      stdout = stdoutBytes.toString('utf8');
    }
    const nativeTrace = {
      processPid: child.pid, started, ended, exitObserved: child.pid !== undefined, ...exit,
      ...(processError ? { closeObserved: true } : {}),
      stopRequestedAt, stopSignalSent, stopReason: reason,
      ...(includeOutput ? { stdout, stderr, command: binary, args } : {}),
      stdoutHash: hash(stdoutBytes), stderrHash: hash(stderr),
    };

    try {
      if (reason) throw error(reason);
      if (processError) throw processError;
      if (encodingError) throw encodingError;
      let payload;
      try { payload = JSON.parse(stdout); }
      catch {
        let rejected;
        try { rejected = JSON.parse(stderr); } catch {}
        const code = rejected?.status === 'error' && /^RCL_[A-Z0-9_]+$/u.test(rejected.code ?? '')
          ? rejected.code : 'RCL_REALTIME_NATIVE_OUTPUT';
        throw error(code, rejected?.message ?? stderr);
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw error('RCL_REALTIME_NATIVE_OUTPUT');
      if (exit.code !== 0 || payload.status !== 'ok') {
        throw error(payload.code ?? /\b(RCL_[A-Z_]+)\b/u.exec(stderr)?.[1] ?? 'RCL_REALTIME_NATIVE_REJECTED', payload.message ?? stderr);
      }
      verifyBinary();
      const result = verifyNativeSemanticStateRoot(payload, { requireNativeRoot: true, expectedAlgorithm: stateRootAlgorithm });
      if (result.sourceRoot !== sourceRoot) throw error('RCL_REALTIME_SOURCE_ROOT_MISMATCH');
      return { result, nativeTrace };
    } catch (caught) {
      throw Object.assign(caught, { nativeTrace });
    }
  };
}
