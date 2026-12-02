import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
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

test('embedded VM captures a bytecode path before launching the daemon', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-embedded-capture-'));
  const file = path.join(directory, 'program.rbc');
  const changed = compileRealityToBytecode('reality EmbeddedLifecycle { facet answer : Number = 99 }');
  let vm;
  const spawn = childProcess.spawn;
  try {
    fs.writeFileSync(file, bytecode);
    t.mock.method(childProcess, 'spawn', function (command, args, options) {
      if (command === daemonPath) fs.writeFileSync(file, changed);
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    vm = new EmbeddedNativeVm(file);
    await vm.ready;
    assert.equal((await vm.run()).result.state.answer, 42);
    assert.deepEqual(fs.readFileSync(file), changed);
    await vm.close();
    assert.equal(fs.existsSync(vm.tempDir), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await vm?.close(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('embedded VM rejects invalid UTF-8 without accepting the native result', async t => {
  const vm = new EmbeddedNativeVm(compileRealityToBytecode('reality Label { facet value : Text = "�" }'));
  const character = Buffer.from('�');
  try {
    await vm.ready;
    assert.equal((await vm.run()).result.state.value, '�');
    let changed = false;
    const push = vm.process.stdout.push;
    t.mock.method(vm.process.stdout, 'push', function (chunk, encoding) {
      const index = Buffer.isBuffer(chunk) ? chunk.indexOf(character) : -1;
      if (!changed && index >= 0) {
        chunk = Buffer.concat([chunk.subarray(0, index), Buffer.from([0x80]), chunk.subarray(index + character.length)]);
        changed = true;
      }
      return push.call(this, chunk, encoding);
    });
    await assert.rejects(() => vm.run(), { code: 'RCL_EMBEDDED_VM_OUTPUT_INVALID' });
    assert.equal(changed, true);
    await vm.close();
    assert.equal(fs.existsSync(vm.tempDir), false);
  } finally { await vm.close(); }
});

test('embedded VM checks the daemon digest both before dispatch and after readiness', { skip: process.platform === 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-embedded-daemon-identity-'));
  const file = path.join(directory, 'rclvmd');
  const replacement = path.join(directory, 'replacement');
  let vm;
  let launches = 0;
  const spawn = childProcess.spawn;
  try {
    fs.copyFileSync(daemonPath, file);
    fs.chmodSync(file, 0o700);
    fs.writeFileSync(replacement, '#!/bin/sh\nexec "$RCL_TEST_ORIGINAL_DAEMON" "$@"\n', { mode: 0o700 });
    t.mock.method(childProcess, 'spawn', function (command, args, options) {
      if (command === file) {
        launches++;
        fs.renameSync(replacement, file);
      }
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    assert.throws(() => new EmbeddedNativeVm(bytecode, { daemonPath: file, expectedDaemonSha256: '0'.repeat(64) }), { code: 'RCL_EMBEDDED_VM_DAEMON_CHANGED' });
    assert.equal(launches, 0);
    vm = new EmbeddedNativeVm(bytecode, { daemonPath: file, env: { RCL_TEST_ORIGINAL_DAEMON: daemonPath } });
    await assert.rejects(vm.ready, { code: 'RCL_EMBEDDED_VM_DAEMON_CHANGED' });
    assert.equal(launches, 1);
    assert.throws(() => process.kill(vm.process.pid, 0), { code: 'ESRCH' });
    assert.equal(fs.existsSync(vm.tempDir), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await vm?.close(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('embedded VM times out on a silent startup or command and closes the process', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-embedded-timeout-'));
  const file = path.join(directory, 'silent-daemon');
  let vm;
  try {
    for (const sendGreeting of [false, true]) {
      const greeting = sendGreeting ? `printf '%s\\n' '{"status":"ready"}'\n` : '';
      fs.writeFileSync(file, '#!/bin/sh\n' + greeting + 'while IFS= read -r line; do [ "$line" != QUIT ] || exit 0; done\n', { mode: 0o700 });
      vm = new EmbeddedNativeVm(bytecode, { daemonPath: file, timeout: 250 });
      if (sendGreeting) {
        await vm.ready;
        const first = vm.run();
        const second = vm.run();
        await Promise.all([first, second].map(operation => assert.rejects(operation, { code: 'RCL_EMBEDDED_VM_TIMEOUT' })));
      } else await assert.rejects(vm.ready, { code: 'RCL_EMBEDDED_VM_TIMEOUT' });
      await vm.close();
      assert.equal(fs.existsSync(vm.tempDir), false);
      assert.throws(() => process.kill(vm.process.pid, 0), { code: 'ESRCH' });
    }
  } finally {
    try { await vm?.close(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
