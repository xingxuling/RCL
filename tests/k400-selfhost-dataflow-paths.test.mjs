import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyDataflowExecutionPath } from '../scripts/k400-selfhost-dataflow-transport.mjs';

const receiptUrl = new URL('../examples/universal-stress/selfhost-dataflow/general-compiler-dataflow-dataflow-runtime-runtime.json', import.meta.url);
const report = JSON.parse(fs.readFileSync(receiptUrl, 'utf8'));
const { artifactHash, nativeExecutionTrace: trace } = report.ledger.find(entry => entry.kind === 'execute');
const workspace = path.win32.dirname(trace.args[0]);
const scope = {
  acquisitionRoot: report.binding.acquisitionRoot,
  vmPath: report.binding.runtime.vm.path,
  tempRoot: path.win32.dirname(workspace),
  artifactHash,
};

test('Windows dataflow receipts use acquisition paths on the verification host', () => {
  verifyDataflowExecutionPath(trace, scope);
  verifyDataflowExecutionPath({
    ...trace,
    args: [path.win32.join(workspace, 'request-23Ab45', artifactHash + '.rbc')],
  }, scope);
});

test('Windows dataflow path verification binds the command, temporary root and actual artifact', () => {
  assert.throws(() => verifyDataflowExecutionPath({ ...trace, command: trace.command.replace('rclvm.exe', 'other.exe') }, scope),
    /dataflow VM command/u);
  assert.throws(() => verifyDataflowExecutionPath({ ...trace, args: [path.win32.join(workspace, '0'.repeat(64) + '.rbc')] }, scope),
    /dataflow staged bytecode name/u);
  assert.throws(() => verifyDataflowExecutionPath({ ...trace, args: [path.win32.join(workspace, 'another', artifactHash + '.rbc')] }, scope),
    /dataflow staging root/u);
  assert.throws(() => verifyDataflowExecutionPath(trace, { ...scope, tempRoot: 'D:\\scratch' }), /dataflow staging root/u);
  assert.throws(() => verifyDataflowExecutionPath(trace, { ...scope, acquisitionRoot: '\\project' }), /dataflow acquisition root/u);
});
