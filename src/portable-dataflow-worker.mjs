import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { createPortableNativeTarget } from './portable-native-vm.mjs';

const target = createPortableNativeTarget(workerData.host, { requireSourceBinding: true });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
parentPort.postMessage({ ready: true, threadId, binding: target.binding });

function execute(message) {
  const bytes = Buffer.from(message.bytes);
  if (sha256(bytes) !== message.inputHash) throw new Error('RCL_DATAFLOW_INPUT_BINDING');
  if (message.operation !== 'compile' && message.operation !== 'execute') throw new Error('RCL_DATAFLOW_OPERATION_UNKNOWN');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-dataflow-input-'));
  try {
    const compile = message.operation === 'compile';
    const input = path.join(directory, compile ? 'input.rcl' : 'program.rbc');
    fs.writeFileSync(input, bytes);
    const result = compile
      ? target.compile(input, path.join(directory, 'program.rbc'))
      : target.execute(input, message.sourceRoot);
    return {
      result,
      stages: ['source-binding', compile ? 'native-compilation' : 'native-execution', 'receipt-sink'],
      ...(compile ? { artifactHash: sha256(result.bytecode) } : {}),
    };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

parentPort.on('message', message => {
  const identity = { id: message.id, threadId, inputHash: message.inputHash };
  try { parentPort.postMessage({ ...identity, ok: true, ...execute(message) }); }
  catch (error) { parentPort.postMessage({ ...identity, ok: false, code: error.code, message: error.message }); }
});
