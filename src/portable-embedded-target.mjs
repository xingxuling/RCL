import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { EmbeddedNativeVm } from './embedded-vm.mjs';
import { nativeLinuxArtifactBinding } from './native-linux-build-contract.mjs';
import { createPortableNativeTarget } from './portable-native-vm.mjs';
import { RCL_SEMANTIC_STATE_ROOT_V2, verifyNativeSemanticStateRoot } from './semantic-state-root.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Reuse the native daemon's caller-owned RclVmInstance through its C ABI protocol. */
export function createPortableEmbeddedTarget({ host = 'windows' } = {}) {
  if (host !== 'windows' && host !== 'linux') throw new Error('RCL_EMBEDDED_HOST_UNSUPPORTED');
  if (host === 'linux' && (process.platform !== 'linux' || process.arch !== 'x64')) throw new Error('RCL_EMBEDDED_LINUX_X64_REQUIRED');
  const compiler = createPortableNativeTarget(host);
  let binary;
  if (host === 'linux') {
    const binding = nativeLinuxArtifactBinding(ROOT, 'daemon');
    binary = { path: binding.relativePath, sha256: binding.binarySha256, sourceRoot: binding.sourceRoot };
  } else {
    const daemonPath = 'native/rclvmd.exe';
    binary = { path: daemonPath, sha256: sha256(fs.readFileSync(path.join(ROOT, daemonPath))) };
  }
  const daemonPath = path.join(ROOT, binary.path);
  const daemonSha256 = binary.sha256;
  let instance, loadedHash, disposed;
  let runs = 0;
  let pending = Promise.resolve();

  const live = () => Boolean(instance && !instance.process.killed && instance.process.exitCode === null && instance.process.signalCode === null);
  async function closeInstance() {
    try { await instance?.close(); }
    finally { instance = undefined; loadedHash = undefined; }
  }

  async function execute(bytes, artifactHash, expectedSourceRoot) {
    const started = performance.now();
    if (artifactHash !== loadedHash || !live()) {
      await closeInstance();
      const opened = new EmbeddedNativeVm(bytes, {
        daemonPath,
        expectedDaemonSha256: daemonSha256,
        env: { RCL_SEMANTIC_STATE_ROOT_ALGORITHM: RCL_SEMANTIC_STATE_ROOT_V2 },
      });
      await opened.ready;
      instance = opened;
      loadedHash = artifactHash;
    }
    const reply = await instance.run({ resetState: true });
    if (reply.result?.status !== 'ok') {
      const body = reply.result ?? reply;
      throw Object.assign(new Error(JSON.stringify(body)), { code: body.code ?? 'RCL_EMBEDDED_REJECTED' });
    }
    const result = verifyNativeSemanticStateRoot(reply.result, {
      requireNativeRoot: true,
      expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2,
    });
    if (expectedSourceRoot && result.sourceRoot !== expectedSourceRoot) throw new Error('RCL_EMBEDDED_SOURCE_ROOT_MISMATCH');
    return { result, ms: performance.now() - started, instancePid: instance.process.pid, instanceRun: ++runs };
  }

  async function enqueue(file, run) {
    if (disposed) throw new Error('RCL_EMBEDDED_TARGET_CLOSED');
    const bytes = fs.readFileSync(file);
    const artifactHash = sha256(bytes);
    const operation = pending.then(() => run(bytes, artifactHash));
    pending = operation.catch(() => {});
    return operation;
  }

  return {
    environment: 'embedded-runtime',
    binding: { ...compiler.binding, context: 'embedded-runtime', execution: 'Caller-owned native C ABI instance via rclvmd RUN_RESET',
      binary, protocol: 'RCL_NATIVE_DAEMON_C_ABI', microcontrollerOrHardwareClaimed: false },
    compile(source, output) {
      if (disposed) throw new Error('RCL_EMBEDDED_TARGET_CLOSED');
      return compiler.compile(source, output);
    },
    execute: (file, expectedSourceRoot) => enqueue(file, (bytes, hash) => execute(bytes, hash, expectedSourceRoot)),
    inspectInstance() { return { pid: instance?.process.pid, artifactHash: loadedHash, runs, live: live() }; },
    verifyReset: (file, expectedSourceRoot) => enqueue(file, async (bytes, hash) => {
      const first = await execute(bytes, hash, expectedSourceRoot);
      const next = await execute(bytes, hash, expectedSourceRoot);
      if (first.instancePid !== next.instancePid || first.result.stateRoot !== next.result.stateRoot) {
        throw new Error('RCL_EMBEDDED_RESET_OR_INSTANCE_REUSE_FAILED');
      }
      return { status: 'PASS', sameInstance: true, stateRoot: first.result.stateRoot, instancePid: first.instancePid,
        firstRun: first.instanceRun, nextRun: next.instanceRun, sourceRoot: first.result.sourceRoot };
    }),
    dispose() {
      disposed ??= pending.then(async () => {
        try { await closeInstance(); }
        finally { compiler.dispose(); }
      });
      return disposed;
    },
  };
}
