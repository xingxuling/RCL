import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileRealityToBytecode } from '../src/bytecode.mjs';
import { EmbeddedNativeVm } from '../src/embedded-vm.mjs';
import { defaultNativeExecutablePath } from '../src/native-vm-materialization.mjs';

const daemonPath = defaultNativeExecutablePath(path.resolve(import.meta.dirname, '..'), 'rclvmd');
const bytecode = compileRealityToBytecode('reality EmbeddedLifecycle { facet answer : Number = 42 }');

test('embedded VM keeps its default native daemon open for repeated runs and resets', async () => {
  const vm = new EmbeddedNativeVm(bytecode);
  try {
    await vm.ready;
    assert.equal((await vm.run()).result.state.answer, 42);
    assert.equal((await vm.run({ resetState: true })).result.state.answer, 42);
    assert.equal(vm.process.exitCode, null);
  } finally { await vm.close(); }
  assert.equal(fs.existsSync(vm.tempDir), false);
});

test('embedded VM closes once after its daemon has already stopped', { timeout: 5000 }, async () => {
  const vm = new EmbeddedNativeVm(bytecode, { daemonPath });
  try {
    await vm.ready;
    const stopped = once(vm.process, 'close');
    vm.process.kill();
    await stopped;
    const closing = vm.close();
    assert.equal(vm.close(), closing);
    await closing;
    await assert.rejects(() => vm.run(), { code: 'RCL_EMBEDDED_VM_CLOSED' });
    assert.equal(fs.existsSync(vm.tempDir), false);
  } finally { fs.rmSync(vm.tempDir, { recursive: true, force: true }); }
});

test('embedded VM reports an unspawnable daemon and removes its temporary program', { timeout: 5000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-embedded-no-executable-'));
  try {
    const vm = new EmbeddedNativeVm(bytecode, { daemonPath: directory });
    await assert.rejects(vm.ready, /spawn/u);
    assert.equal(fs.existsSync(vm.tempDir), false);
    await vm.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
