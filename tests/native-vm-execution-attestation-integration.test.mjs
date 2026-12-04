import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DEFAULT_NATIVE_VM_PATH, runNativeBytecode } from '../src/native-vm.mjs';
import { assembleLiteralProgram } from '../src/bytecode.mjs';
import { verifyNativeVmExecutionAttestation } from '../src/native-vm-execution-attestation.mjs';

test('runNativeBytecode rejects invalid input before looking up an executable', () => {
  const missingVm = path.join(os.tmpdir(), `absent-vm-${crypto.randomUUID()}`);
  assert.throws(() => runNativeBytecode({ invalid: true }, { vmPath: missingVm }), TypeError);
});

test('runNativeBytecode binds a successful VM result to the exact external executable binary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-attested-vm-'));
  try {
    const vmPath = path.join(dir, process.platform === 'win32' ? 'rclvm.exe' : 'rclvm');
    fs.copyFileSync(DEFAULT_NATIVE_VM_PATH, vmPath);
    fs.chmodSync(vmPath, 0o755);
    const expectedBinarySha256 = crypto.createHash('sha256').update(fs.readFileSync(vmPath)).digest('hex');
    const bytecode = assembleLiteralProgram({ path: 'probe', value: 17 });
    const result = runNativeBytecode(bytecode, { vmPath, requireNativeStateRoot: true });
    assert.equal(result.state.probe, 17);
    assert.equal(result.nativeVmExecutionAttestation.materialization.binarySha256, expectedBinarySha256);
    assert.equal(result.nativeVmExecutionAttestation.programSourceRoot, result.sourceRoot);
    assert.equal(verifyNativeVmExecutionAttestation(result.nativeVmExecutionAttestation).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('different admitted bytecode yields different evidence even with the same source root', () => {
  const first = assembleLiteralProgram({ path: 'probe', value: 17 });
  const second = assembleLiteralProgram({ path: 'probe', value: 18 });
  const results = [first, second].map(bytecode => runNativeBytecode(bytecode));
  const attestations = results.map(result => result.nativeVmExecutionAttestation);
  assert.equal(results[0].sourceRoot, results[1].sourceRoot);
  assert.notEqual(attestations[0].attestationRoot, attestations[1].attestationRoot);
  for (const [index, bytecode] of [first, second].entries()) {
    const expectedProgramBytecodeSha256 = crypto.createHash('sha256').update(bytecode).digest('hex');
    assert.equal(attestations[index].programBytecodeSha256, expectedProgramBytecodeSha256);
    assert.equal(verifyNativeVmExecutionAttestation(attestations[index], { expectedProgramBytecodeSha256 }).ok, true);
    assert.equal(verifyNativeVmExecutionAttestation(attestations[1 - index], { expectedProgramBytecodeSha256 }).ok, false);
  }
});

test('a replaced executable cannot return a receipt bound to its old digest', { skip: process.platform === 'win32' }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-vm-replacement-'));
  const vmPath = path.join(directory, 'rclvm');
  const replacement = path.join(directory, 'replacement');
  const bytecode = assembleLiteralProgram({ path: 'probe', value: 49 });
  try {
    fs.copyFileSync(DEFAULT_NATIVE_VM_PATH, vmPath);
    fs.chmodSync(vmPath, 0o700);
    fs.writeFileSync(replacement, '#!/bin/sh\nexec "$RCL_TEST_ORIGINAL_VM" "$@"\n', { mode: 0o700 });
    const spawn = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
      if (command === vmPath) fs.renameSync(replacement, vmPath);
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    assert.throws(() => runNativeBytecode(bytecode, { vmPath, env: { RCL_TEST_ORIGINAL_VM: DEFAULT_NATIVE_VM_PATH } }), { code: 'RCL_NATIVE_VM_BINARY_CHANGED' });
    assert.equal(fs.existsSync(replacement), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('native stdout must be valid UTF-8 before semantic verification', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-stdout-utf8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytecode = assembleLiteralProgram({ path: 'probe', value: '\uFFFD' });
  const platformResult = runNativeBytecode(bytecode);
  const program = path.join(dir, 'program.rbc');
  fs.writeFileSync(program, bytecode);
  const actual = spawnSync(DEFAULT_NATIVE_VM_PATH, [program], {
    env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: platformResult.stateRootAlgorithm },
  });
  assert.equal(actual.status, 0);
  const bytes = actual.stdout;
  const replacement = Buffer.from('\uFFFD');
  const offset = bytes.indexOf(replacement);
  assert.ok(offset >= 0);
  const malformed = Buffer.concat([bytes.subarray(0, offset), Buffer.from([0x80]), bytes.subarray(offset + replacement.length)]);
  assert.equal(malformed.toString('utf8'), bytes.toString('utf8'));

  const vmPath = path.join(dir, 'test-vm');
  const vmOutput = path.join(dir, 'vm-output');
  fs.writeFileSync(vmPath, '#!/bin/sh\ncat "$RCL_TEST_VM_RESULT"\n', { mode: 0o700 });
  const options = { vmPath, env: { RCL_TEST_VM_RESULT: vmOutput }, stateRootAlgorithm: platformResult.stateRootAlgorithm };
  fs.writeFileSync(vmOutput, bytes);
  const valid = runNativeBytecode(bytecode, options);
  assert.equal(valid.state.probe, '\uFFFD');
  assert.equal(valid.stateRoot, platformResult.stateRoot);
  assert.equal(verifyNativeVmExecutionAttestation(valid.nativeVmExecutionAttestation).ok, true);

  fs.writeFileSync(vmOutput, malformed);
  const rejected = runNativeBytecode(bytecode, options);
  assert.equal(rejected.status, 'error');
  assert.equal(rejected.code, 'RCL_NATIVE_OUTPUT');
  assert.match(rejected.message, /invalid UTF-8/);
  assert.equal(rejected.nativeVmExecutionAttestation, undefined);
});

test('runNativeBytecode removes a partially written staging file and can retry', () => {
  const bytecode = assembleLiteralProgram({ path: 'probe', value: 17 });
  const write = fs.writeFileSync;
  let stage;
  fs.writeFileSync = (file, bytes, ...options) => {
    if (typeof file === 'string' && path.basename(file) === 'program.rbc' && path.basename(path.dirname(file)).startsWith('rcl-native-')) {
      stage = path.dirname(file);
      write(file, bytes.subarray(0, 4), ...options);
      throw Object.assign(new Error('staging disk is full'), { code: 'ENOSPC' });
    }
    return write(file, bytes, ...options);
  };
  try {
    assert.throws(() => runNativeBytecode(bytecode), { code: 'ENOSPC' });
    assert.ok(stage);
    assert.equal(fs.existsSync(stage), false);
  } finally {
    fs.writeFileSync = write;
    if (stage) fs.rmSync(stage, { recursive: true, force: true });
  }
  const retried = runNativeBytecode(bytecode, { requireNativeStateRoot: true });
  assert.equal(retried.state.probe, 17);
  assert.equal(verifyNativeVmExecutionAttestation(retried.nativeVmExecutionAttestation).ok, true);
});
