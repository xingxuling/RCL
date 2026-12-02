import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { publishBytecode } from './native-bytecode-output.mjs';
import { ensureBoundCompilerOutputIsSeparate } from './native-vm.mjs';
import { RCL_SEMANTIC_STATE_ROOT_V2, verifyNativeSemanticStateRoot } from './semantic-state-root.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** Run each accepted input snapshot through the native toolchain in a worker thread. */
export async function createPortableDataflowTarget({ host = 'windows' } = {}) {
  if (host !== 'windows' && host !== 'linux') throw new Error('RCL_DATAFLOW_HOST_UNSUPPORTED');
  if (host === 'linux' && (process.platform !== 'linux' || process.arch !== 'x64')) throw new Error('RCL_DATAFLOW_LINUX_X64_REQUIRED');
  const worker = new Worker(new URL('./portable-dataflow-worker.mjs', import.meta.url), { workerData: { host }, execArgv: [] });
  let pending, active, disposed, closed = false;
  let sequence = 0;
  let resolveReady, rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const fail = error => {
    closed = true;
    rejectReady(error);
    pending?.reject(error);
    pending = undefined;
  };
  worker.on('error', fail);
  worker.on('exit', code => fail(new Error(`RCL_DATAFLOW_WORKER_EXIT:${code}`)));
  worker.on('message', message => {
    if (message.ready) { resolveReady(message); return; }
    const reply = pending;
    if (!reply || message.id !== reply.id || message.threadId !== worker.threadId || message.inputHash !== reply.inputHash) {
      fail(new Error('RCL_DATAFLOW_REPLY_BINDING'));
      void worker.terminate();
      return;
    }
    pending = undefined;
    if (!message.ok) { reply.reject(Object.assign(new Error(message.message), { code: message.code })); return; }
    reply.resolve(message);
  });

  let identity;
  try {
    identity = await ready;
    if (identity.threadId !== worker.threadId || !identity.binding) throw new Error('RCL_DATAFLOW_READY_BINDING');
  } catch (error) { await worker.terminate(); throw error; }

  async function runExclusive(operation) {
    if (closed || disposed) throw new Error('RCL_DATAFLOW_CLOSED');
    if (active) throw new Error('RCL_DATAFLOW_BACKPRESSURE');
    active = operation();
    try { return await active; }
    finally { active = undefined; }
  }

  async function request(operation, file, sourceRoot) {
    const started = performance.now();
    const bytes = fs.readFileSync(file);
    const id = ++sequence, inputHash = sha256(bytes);
    const promise = new Promise((resolve, reject) => { pending = { id, inputHash, resolve, reject }; });
    try {
      worker.postMessage({ id, operation, bytes, inputHash, sourceRoot });
      const reply = await promise;
      return { reply, metrics: { ms: performance.now() - started, threadId: reply.threadId,
        stages: reply.stages, inputHash: reply.inputHash, delivery: id } };
    } finally { pending = undefined; }
  }

  return {
    environment: 'dataflow-runtime',
    binding: { ...identity.binding, context: 'dataflow-runtime',
      execution: 'Bounded source-binding/native-execution/receipt-sink worker-thread pipeline',
      threadId: identity.threadId, maxInFlight: 1, externalStreamClaimed: false },
    compile(source, output) {
      return runExclusive(async () => {
        if (output !== undefined) ensureBoundCompilerOutputIsSeparate(output, source, identity.binding);
        const { reply, metrics } = await request('compile', source);
        const bytecode = Buffer.from(reply.result.bytecode);
        if (sha256(bytecode) !== reply.artifactHash) throw new Error('RCL_DATAFLOW_ARTIFACT_BINDING');
        if (output !== undefined) {
          ensureBoundCompilerOutputIsSeparate(output, source, identity.binding);
          publishBytecode(output, bytecode);
        }
        return { ...reply.result, ...metrics, bytecode };
      });
    },
    execute(file, sourceRoot) {
      return runExclusive(async () => {
        const { reply, metrics } = await request('execute', file, sourceRoot);
        const result = verifyNativeSemanticStateRoot(reply.result.result, {
          requireNativeRoot: true,
          expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2,
        });
        if (sourceRoot && result.sourceRoot !== sourceRoot) throw new Error('RCL_DATAFLOW_SOURCE_ROOT_MISMATCH');
        return { ...reply.result, ...metrics, result };
      });
    },
    async verifyBackpressure(file, sourceRoot) {
      const first = this.execute(file, sourceRoot);
      let backpressureRejected = false;
      try { await this.execute(file, sourceRoot); }
      catch (error) { if (error.message !== 'RCL_DATAFLOW_BACKPRESSURE') throw error; backpressureRejected = true; }
      const completed = await first;
      if (!backpressureRejected) throw new Error('RCL_DATAFLOW_UNBOUNDED_ACCEPTANCE');
      return { status: 'PASS', backpressureRejected, threadId: completed.threadId, delivery: completed.delivery,
        stateRoot: completed.result.stateRoot, sourceRoot: completed.result.sourceRoot };
    },
    dispose() {
      disposed ??= (async () => {
        await active?.catch(() => {});
        await worker.terminate();
      })();
      return disposed;
    },
  };
}
