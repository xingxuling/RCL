import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { createPortableCompilerTarget, createPortableNativeTarget } from '../src/index.mjs';
import { compileReality } from '../src/compiler.mjs';
import { compileRealityToBytecode } from '../src/bytecode.mjs';

test('portable public API exposes explicit targets and rejects unknown targets', () => {
  assert.throws(() => createPortableNativeTarget('invented-runtime'), /TARGET_UNSUPPORTED/u);
});

test('portable WASI API compiles with the RCL compiler and rejects another program root', () => {
  const target = createPortableNativeTarget('wasm-vm');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-portable-api-'));
  try {
    const source = 'reality PortableApi { facet value : Number = 1.5 }';
    const file = path.join(directory, 'source.rcl'), artifact = path.join(directory, 'source.rbc');
    fs.writeFileSync(file, source); const compiled = target.compile(file, artifact);
    assert.deepEqual(compiled.bytecode, compileRealityToBytecode(source));
    const execution = target.execute(artifact, compileReality(source).programRoot);
    assert.equal(execution.result.state.value, 1.5);
    assert.throws(() => target.execute(artifact, '0'.repeat(64)), /SOURCE_ROOT_MISMATCH/u);
  } finally { target.dispose(); fs.rmSync(directory, { recursive: true, force: true }); }
});

const linuxHost = process.platform === 'linux' && process.arch === 'x64';
test('portable compiler pipeline rejects malformed native stdout and RBC before publication', { skip: !linuxHost }, async t => {
  const target = createPortableCompilerTarget({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-pipeline-receipts-'));
  const source = 'reality PipelineReceipt { facet value : Text = "�" }';
  const input = path.join(directory, 'source.rcl');
  const artifact = path.join(directory, 'input.rbc');
  const output = path.join(directory, 'out.rbc');
  const bytecode = compileRealityToBytecode(source);
  const root = compileReality(source).programRoot;
  const previous = Buffer.from('previous output');
  fs.writeFileSync(input, source);
  fs.writeFileSync(artifact, bytecode);
  fs.writeFileSync(output, previous);
  const spawn = childProcess.spawnSync;
  let fault, rawHash, injected;
  t.mock.method(childProcess, 'spawnSync', (executable, args, options) => {
    const result = spawn(executable, args, options);
    if (result.status !== 0) return result;
    const compiler = path.basename(executable) === 'rclc';
    const vm = path.basename(executable) === 'rclvm';
    if (fault === 'artifact' && compiler) {
      const malformed = fs.readFileSync(args[2]);
      malformed[0] = 0;
      fs.writeFileSync(args[2], malformed);
      injected = true;
    } else if ((fault === 'compile' && compiler) || (fault === 'execute' && vm)) {
      const raw = Buffer.from(result.stdout);
      const replacement = Buffer.from('�');
      const offset = compiler ? raw.lastIndexOf(0x7d) : raw.indexOf(replacement);
      assert.notEqual(offset, -1);
      const invalid = Buffer.from([0x80]);
      const changed = compiler
        ? Buffer.concat([raw.subarray(0, offset), Buffer.from(',"note":"'), invalid, Buffer.from('"'), raw.subarray(offset)])
        : Buffer.concat([raw.subarray(0, offset), invalid, raw.subarray(offset + replacement.length)]);
      rawHash = createHash('sha256').update(changed).digest('hex');
      result.stdout = typeof result.stdout === 'string' ? changed.toString('utf8') : changed;
      injected = true;
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    const compile = () => target.compile(input, output);
    for (const [mode, operation, code] of [
      ['compile', compile, 'RCL_COMPILER_PIPELINE_STDOUT_UTF8_INVALID'],
      ['execute', () => target.execute(artifact, root), 'RCL_COMPILER_PIPELINE_STDOUT_UTF8_INVALID'],
      ['artifact', compile, 'RCL_COMPILER_PIPELINE_OUTPUT_INVALID'],
    ]) {
      await t.test(`rejects ${mode} and retains the previous output`, () => {
        fault = mode;
        injected = false;
        assert.throws(operation, error => {
          assert.equal(error.code, code);
          assert.deepEqual(error.pipelineFailure, target.pipelineLedger().at(-1));
          assert.equal(error.pipelineFailure.rejection, code);
          if (mode !== 'artifact') assert.equal(error.pipelineFailure.process.stdoutHash, rawHash);
          return true;
        });
        assert.equal(injected, true);
        assert.deepEqual(fs.readFileSync(output), previous);
      });
    }
    fault = undefined;
    assert.deepEqual(compile().bytecode, bytecode);
    assert.equal(target.execute(artifact, root).result.state.value, '�');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('portable compiler pipeline verifies both executables after native dispatch', { skip: !linuxHost }, async t => {
  const target = createPortableCompilerTarget({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-pipeline-executables-'));
  const source = 'reality PipelineExecutable { facet value : Number = 5 }';
  const input = path.join(directory, 'source.rcl');
  const artifact = path.join(directory, 'in.rbc');
  const output = path.join(directory, 'out.rbc');
  const bytecode = compileRealityToBytecode(source);
  const root = compileReality(source).programRoot;
  const previous = Buffer.from('previous output');
  fs.writeFileSync(input, source);
  fs.writeFileSync(artifact, bytecode);
  fs.writeFileSync(output, previous);
  const spawn = childProcess.spawnSync;
  const readFile = fs.readFileSync;
  let fault, observed;
  t.mock.method(childProcess, 'spawnSync', (executable, args, options) => {
    const result = spawn(executable, args, options);
    if (fault === path.basename(executable) && result.status === 0) observed = executable;
    return result;
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file !== observed) return readFile(file, ...args);
    if (fault === 'rclvm') throw Object.assign(new Error('fixture executable disappeared'), { code: 'ENOENT' });
    return Buffer.from('fixture executable changed');
  });
  syncBuiltinESMExports();
  try {
    for (const [mode, operation] of [['rclc', () => target.compile(input, output)], ['rclvm', () => target.execute(artifact, root)]]) {
      await t.test(`rejects drift after ${mode} exits cleanly`, () => {
        fault = mode;
        observed = undefined;
        assert.throws(operation, error => {
          assert.equal(error.code, 'RCL_COMPILER_PIPELINE_BINARY_BINDING');
          assert.equal(error.pipelineFailure.process.status, 0);
          assert.equal(error.pipelineFailure.rejection, error.code);
          return true;
        });
        assert.ok(observed);
        assert.deepEqual(fs.readFileSync(output), previous);
      });
    }
    fault = observed = undefined;
    assert.deepEqual(target.compile(input, output).bytecode, bytecode);
    assert.equal(target.execute(artifact, root).result.state.value, 5);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const [environment, enabled] of [['linux', linuxHost], ['wasm-vm', linuxHost || process.platform === 'win32'], ['windows', process.platform === 'win32']]) {
  test(`portable ${environment} execution keeps the submitted bytecode when the public file changes`, { skip: !enabled }, t => {
    const target = createPortableNativeTarget(environment);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-portable-vm-input-'));
    const file = path.join(directory, 'program.rbc');
    const source = 'reality PortableInput { facet value : Number = 49 }';
    const replacement = compileRealityToBytecode(source.replace('49', '9'));
    let snapshot;
    try {
      fs.writeFileSync(file, compileRealityToBytecode(source));
      const spawn = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
        const nativeCall = args.length === 1 && /^rclvm(?:\.exe)?$/iu.test(path.basename(command));
        const wasiCall = args.length === 3 && path.basename(args[0]) === 'run-native-wasi.mjs';
        if (nativeCall || wasiCall) {
          snapshot = args.at(-1);
          fs.writeFileSync(file, replacement);
        }
        return spawn.call(this, command, args, options);
      });
      syncBuiltinESMExports();
      assert.equal(target.execute(file, compileReality(source).programRoot).result.state.value, 49);
      assert.ok(snapshot);
      assert.notEqual(snapshot, file);
      assert.equal(fs.existsSync(path.dirname(snapshot)), false);
      assert.deepEqual(fs.readFileSync(file), replacement);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      target.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('portable Linux compiler replaces an artifact only after successful compilation', { skip: process.platform !== 'linux' || process.arch !== 'x64' }, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-portable-linux-output-'));
  const seed = path.join(directory, 'compiler.rbc');
  fs.copyFileSync(new URL('../selfhost/compiler.rbc', import.meta.url), seed);
  const target = createPortableNativeTarget('linux', { compilerArtifact: seed });
  try {
    const file = path.join(directory, 'source.rcl'), artifact = path.join(directory, 'output.rbc');
    const source = 'reality PreservedOutput { facet value : Number = 17 }';
    fs.writeFileSync(file, source);
    const seedAlias = path.join(directory, 'compiler-alias.rbc');
    fs.linkSync(seed, seedAlias);
    const originalSeed = fs.readFileSync(seed);
    for (const output of [file, seedAlias]) {
      assert.throws(() => target.compile(file, output), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    }
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    assert.deepEqual(fs.readFileSync(seed), originalSeed);
    assert.deepEqual(fs.readFileSync(seedAlias), originalSeed);
    const original = target.compile(file, artifact).bytecode;
    fs.chmodSync(artifact, 0o400);
    fs.writeFileSync(file, 'realty Invalid {}');
    assert.throws(() => target.compile(file, artifact), /RCL_PORTABLE_TARGET_COMMAND_FAILED/u);
    assert.deepEqual(fs.readFileSync(artifact), original);
    assert.equal(target.execute(artifact, compileReality(source).programRoot).result.state.value, 17);

    const updated = source.replace('17', '42');
    fs.writeFileSync(file, updated);
    assert.deepEqual(target.compile(file, artifact).bytecode, compileRealityToBytecode(updated));
    assert.equal(fs.statSync(artifact).mode & 0o777, 0o400);
    assert.equal(target.execute(artifact, compileReality(updated).programRoot).result.state.value, 42);

    const spawn = childProcess.spawnSync;
    const sha = text => createHash('sha256').update(text).digest('hex');
    let fault = 'replace-source';
    t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
      if (path.basename(command) !== 'rclc' || args.length !== 3) return spawn.call(this, command, args, options);
      if (fault === 'replace-source') fs.writeFileSync(file, source);
      const child = spawn.call(this, command, args, options);
      if (fault === 'receipt-length') {
        const receipt = JSON.parse(child.stdout);
        child.stdout = Buffer.from(JSON.stringify({ ...receipt, bytes: receipt.bytes + 1 }));
      } else if (fault === 'malformed-receipt') child.stdout = Buffer.from([0x80]);
      return child;
    });
    syncBuiltinESMExports();
    const captured = target.compile(file, artifact);
    assert.deepEqual(captured.bytecode, compileRealityToBytecode(updated));
    assert.equal(captured.sourceHash, sha(updated));
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    for (fault of ['receipt-length', 'malformed-receipt']) {
      assert.throws(() => target.compile(file, artifact), { code: 'RCL_PORTABLE_COMPILER_RECEIPT_INVALID' });
      assert.deepEqual(fs.readFileSync(artifact), captured.bytecode);
      assert.equal(fs.statSync(artifact).mode & 0o777, 0o400);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Android compiler preserves local bytecode across failed or damaged ADB transfers', { skip: process.platform !== 'linux' || process.arch !== 'x64' }, (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-android-pull-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const remote = path.join(directory, 'device');
  const adb = path.join(directory, 'fixture-adb');
  const mode = path.join(directory, 'transfer-mode');
  const alternate = path.join(directory, 'alternate.rbc');
  const sourcePath = path.join(directory, 'source.rcl');
  const outputPath = path.join(directory, 'output.rbc');
  const source = 'reality Transfer { facet value : Number = 19 }';
  const previous = compileRealityToBytecode('reality Previous { facet value : Number = 18 }');
  fs.mkdirSync(remote);
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(outputPath, previous);
  fs.chmodSync(outputPath, 0o640);
  fs.writeFileSync(alternate, compileRealityToBytecode('reality Unrelated { facet value : Number = 29 }'));
  fs.writeFileSync(mode, 'complete');
  fs.writeFileSync(adb, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const remotePath = file => path.join(${JSON.stringify(remote)}, file.slice('/data/local/tmp/'.length));
const [flag, serial, command, ...args] = process.argv.slice(2);
if (flag !== '-s' || serial !== 'fixture-device') process.exit(3);
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
if (command === 'get-state') console.log('device');
else if (command === 'push') {
  const destination = remotePath(args[1]);
  if (mode === 'altered-source-upload' && destination.endsWith('.rcl')) {
    fs.writeFileSync(destination, fs.readFileSync(args[0], 'utf8').replace('19', '29'));
  } else if (mode === 'altered-program-upload' && destination.endsWith('.rbc')) {
    fs.copyFileSync(${JSON.stringify(alternate)}, destination);
  } else {
    if (mode === 'concurrent-host-edit') fs.copyFileSync(${JSON.stringify(alternate)}, ${JSON.stringify(outputPath)});
    fs.copyFileSync(args[0], destination);
  }
}
else if (command === 'pull') {
  const bytes = fs.readFileSync(remotePath(args[0]));
  if (mode === 'short' || mode === 'interrupted') fs.writeFileSync(args[1], bytes.subarray(0, 4));
  else if (mode === 'altered') { bytes[bytes.length - 1] ^= 1; fs.writeFileSync(args[1], bytes); }
  else fs.writeFileSync(args[1], bytes);
  if (mode === 'interrupted') process.exitCode = 1;
} else if (command === 'shell') {
  const [subcommand, ...operands] = args;
  if (subcommand === 'getprop') {
    if (mode === 'metadata-failure' && operands[0] === 'ro.build.version.sdk') process.exit(3);
    console.log(({ 'ro.product.cpu.abi': 'x86_64', 'ro.build.version.sdk': '35', 'ro.kernel.qemu': '1' })[operands[0]]);
  }
  else if (subcommand === 'uname') console.log('x86_64');
  else if (subcommand === 'mkdir') {
    fs.mkdirSync(remotePath(operands[0]));
    if (mode === 'mkdir-interrupted') process.exit(3);
  }
  else if (subcommand === 'rmdir') fs.rmdirSync(remotePath(operands[0]));
  else if (subcommand === 'rm') for (const file of operands.slice(1)) fs.rmSync(remotePath(file), { force: true });
  else if (subcommand === 'chmod') for (const file of operands.slice(1)) fs.chmodSync(remotePath(file), 0o755);
  else if (subcommand === 'sha256sum') console.log(createHash('sha256').update(fs.readFileSync(remotePath(operands[0]))).digest('hex') + '  ' + operands[0]);
  else if (subcommand === 'env') {
    const [algorithm, executable, input] = operands;
    const child = spawnSync(remotePath(executable), [remotePath(input)], {
      env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: algorithm.split('=')[1] },
    });
    let stdout = child.stdout;
    if (mode === 'invalid-vm-utf8') {
      const replacement = Buffer.from([0xEF, 0xBF, 0xBD]);
      const offset = stdout.indexOf(replacement);
      if (offset < 0) process.exit(4);
      stdout = Buffer.concat([stdout.subarray(0, offset), Buffer.from([0x80]), stdout.subarray(offset + replacement.length)]);
    }
    process.stdout.write(stdout);
    process.stderr.write(child.stderr);
    process.exitCode = child.status;
  }
  else if (subcommand.endsWith('/rclc')) {
    const child = spawnSync(remotePath(subcommand), operands.map(remotePath), { encoding: 'utf8' });
    const metadata = JSON.parse(child.stdout);
    console.log(JSON.stringify({ ...metadata, output: operands[2] }));
    process.exitCode = child.status;
  } else process.exitCode = 3;
} else process.exitCode = 3;
`, { mode: 0o700 });
  const open = () => createPortableNativeTarget('android', { adbPath: adb, serial: 'fixture-device' });
  for (const failure of ['metadata-failure', 'mkdir-interrupted']) {
    fs.writeFileSync(mode, failure);
    assert.throws(open, /RCL_PORTABLE_TARGET_COMMAND_FAILED/u);
    assert.deepEqual(fs.readdirSync(remote), [], failure);
  }
  fs.writeFileSync(mode, 'complete');
  const target = open();
  try {
    for (const failure of ['interrupted', 'short', 'altered']) {
      fs.writeFileSync(mode, failure);
      assert.throws(() => target.compile(sourcePath, outputPath), /RCL_(PORTABLE_TARGET_COMMAND_FAILED|ANDROID_ARTIFACT_TRANSFER_MISMATCH)/u);
      assert.deepEqual(fs.readFileSync(outputPath), previous, failure);
      assert.equal(fs.statSync(outputPath).mode & 0o777, 0o640);
    }
    fs.writeFileSync(mode, 'complete');
    assert.throws(() => target.compile(sourcePath, sourcePath), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), source);
    const result = target.compile(sourcePath, outputPath);
    assert.deepEqual(result.bytecode, compileRealityToBytecode(source));
    assert.deepEqual(fs.readFileSync(outputPath), result.bytecode);
    assert.equal(fs.statSync(outputPath).mode & 0o777, 0o640);
    fs.writeFileSync(mode, 'altered-source-upload');
    assert.throws(() => target.compile(sourcePath, outputPath), /RCL_ANDROID_ARTIFACT_UPLOAD_MISMATCH/u);
    assert.deepEqual(fs.readFileSync(outputPath), result.bytecode);
    fs.writeFileSync(mode, 'altered-program-upload');
    assert.throws(() => target.execute(outputPath), /RCL_ANDROID_ARTIFACT_UPLOAD_MISMATCH/u);
    fs.writeFileSync(mode, 'concurrent-host-edit');
    const executed = target.execute(outputPath, compileReality(source).programRoot);
    assert.equal(executed.result.state.value, 19);
    assert.deepEqual(fs.readFileSync(outputPath), fs.readFileSync(alternate));
    const unicodeSource = 'reality Encoded { facet value : Text = "\uFFFD" }';
    const unicodeRoot = compileReality(unicodeSource).programRoot;
    fs.writeFileSync(outputPath, compileRealityToBytecode(unicodeSource));
    fs.writeFileSync(mode, 'complete');
    assert.equal(target.execute(outputPath, unicodeRoot).result.state.value, '\uFFFD');
    fs.writeFileSync(mode, 'invalid-vm-utf8');
    assert.throws(() => target.execute(outputPath, unicodeRoot), { code: 'RCL_PORTABLE_VM_OUTPUT_UTF8_INVALID' });
    const [workspace] = fs.readdirSync(remote);
    assert.deepEqual(fs.readdirSync(path.join(remote, workspace)).sort(), ['compiler.rbc', 'rclc', 'rclvm']);
  } finally { target.dispose(); }
  assert.throws(() => target.compile(sourcePath, outputPath), /RCL_ANDROID_TARGET_CLOSED/u);
  assert.throws(() => target.execute(outputPath), /RCL_ANDROID_TARGET_CLOSED/u);
  assert.deepEqual(fs.readdirSync(remote), []);
});

for (const [name, call] of [
  ['game', 'createPortableGameTarget()'],
  ['realtime', 'createPortableRealtimeTarget()'],
  ['phase', 'createPhaseContextTarget("simulation-runtime")'],
]) {
  test(`${name} preflight rejects an unsupported host without leaving a session process`, { skip: process.platform === 'win32' }, () => {
    const sdk = new URL('../src/index.mjs', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import { createPortableGameTarget, createPortableRealtimeTarget, createPhaseContextTarget } from ${JSON.stringify(sdk)};
      await assert.rejects(() => ${call}, /RCL_WINDOWS_COMPILER_HOST_REQUIRED/u);
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  });
}
