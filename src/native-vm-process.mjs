import { spawnSync } from 'node:child_process';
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
