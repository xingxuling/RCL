import fs from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { RCL_SEMANTIC_STATE_ROOT_V2, verifyNativeSemanticStateRoot } from './semantic-state-root.mjs';
import { decodeUtf8 } from './utf8-file.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function runBoundNativeProcess(binary, file, sourceRoot, { timeout = 8000, utf8ErrorCode, sourceRootErrorCode }) {
  const started = performance.now();
  const child = spawnSync(binary, [file], {
    encoding: 'buffer', windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: RCL_SEMANTIC_STATE_ROOT_V2 },
  });
  const ended = performance.now();
  if (child.error) throw child.error;

  const { stdout, stderr, status, signal, pid } = child;
  const output = status === 0 ? decodeUtf8(stdout, utf8ErrorCode) : stdout.toString('utf8');
  let payload;
  try { payload = JSON.parse(output); }
  catch { throw new Error(stderr.toString('utf8')); }
  if (status !== 0 || payload.status !== 'ok') throw new Error(JSON.stringify(payload));

  const result = verifyNativeSemanticStateRoot(payload, { requireNativeRoot: true, expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2 });
  if (result.sourceRoot !== sourceRoot) {
    throw Object.assign(new Error(JSON.stringify({ code: sourceRootErrorCode })), { code: sourceRootErrorCode });
  }
  return { result, ms: ended - started, trace: { processPid: pid, status, signal, started, ended, stdoutHash: sha(stdout), stderrHash: sha(stderr) } };
}

export async function runBoundNativeProcessAsync(binary, file, sourceRoot, {
  binaryDigest, binaryErrorCode, utf8ErrorCode, sourceRootErrorMessage, onDispatch, abortSignal, executeFile = execFile,
}) {
  function verifyBinary() {
    let actual;
    try { actual = sha(fs.readFileSync(binary)); }
    catch (cause) { throw Object.assign(new Error(binaryErrorCode, { cause }), { code: binaryErrorCode }); }
    if (actual !== binaryDigest) throw Object.assign(new Error(binaryErrorCode), { code: binaryErrorCode });
  }
  verifyBinary();
  onDispatch?.();
  const args = [file];
  const { stdoutBytes, stderrBytes, pid, status, signal, processError } = await new Promise(resolve => {
    const child = executeFile(binary, args, {
      encoding: 'buffer', windowsHide: true, timeout: 300000, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: RCL_SEMANTIC_STATE_ROOT_V2 },
    }, (error, stdout, stderr) => {
      abortSignal?.removeEventListener('abort', stop);
      resolve({
        pid: child.pid, status: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
        signal: error?.signal ?? null, stdoutBytes: stdout ?? Buffer.alloc(0), stderrBytes: stderr ?? Buffer.alloc(0),
        processError: typeof error?.code === 'string' ? error : undefined,
      });
    });
    function stop() { child.kill('SIGKILL'); }
    if (abortSignal?.aborted) stop();
    else abortSignal?.addEventListener('abort', stop, { once: true });
  });
  const trace = { pid, command: binary, args, status, signal, stdout: undefined, stderr: undefined,
    stdoutHash: sha(stdoutBytes), stderrHash: sha(stderrBytes) };
  try {
    if (processError) throw processError;
    if (status !== 0 || signal !== null) throw new Error(stdoutBytes.toString('utf8') + '\n' + stderrBytes.toString('utf8'));
    trace.stdout = decodeUtf8(stdoutBytes, utf8ErrorCode);
    trace.stderr = decodeUtf8(stderrBytes, utf8ErrorCode);
    verifyBinary();
    const result = verifyNativeSemanticStateRoot(JSON.parse(trace.stdout), {
      requireNativeRoot: true, expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2,
    });
    if (result.sourceRoot !== sourceRoot) throw new Error(sourceRootErrorMessage);
    return { result, trace };
  } catch (error) {
    trace.stdout ??= stdoutBytes.toString('utf8');
    trace.stderr ??= stderrBytes.toString('utf8');
    throw Object.assign(error, { nativeExecutionTrace: trace });
  }
}
