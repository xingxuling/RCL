import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileRealityToBytecode, decodeBytecode } from '../src/bytecode.mjs';
import {
  DEFAULT_NATIVE_COMPILER_PATH,
  DEFAULT_NATIVE_VM_PATH,
  RCLNativeVMError,
  runNativeBytecode,
  runNativeCompiler,
  runRealityNative,
} from '../src/native-vm.mjs';
import { runReality } from '../src/runtime.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('the native VM executes the submitted file bytes after the original path changes', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-vm-input-'));
  const file = path.join(directory, 'program.rbc');
  const source = 'reality CapturedBytecode { facet value : Number = 49 }';
  const replacement = compileRealityToBytecode(source.replace('49', '9'));
  let snapshot;
  try {
    fs.writeFileSync(file, compileRealityToBytecode(source));
    const spawn = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
      if (command === DEFAULT_NATIVE_VM_PATH && args.length === 1) {
        snapshot = args[0];
        fs.writeFileSync(file, replacement);
      }
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    assert.equal(runNativeBytecode(file).state.value, 49);
    assert.ok(snapshot);
    assert.notEqual(snapshot, file);
    assert.equal(fs.existsSync(path.dirname(snapshot)), false);
    assert.deepEqual(fs.readFileSync(file), replacement);
    assert.throws(() => runNativeBytecode(path.join(directory, 'missing.rbc')), { code: 'RCL_NATIVE_OPEN_FAILED' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the bytecode decoder rejects invalid envelopes and malformed pool text', () => {
  const bytecode = compileRealityToBytecode('reality Framing { facet value : Text = "\uFFFD" }');
  const decoded = decodeBytecode(bytecode);
  assert.ok(decoded.strings.includes('\uFFFD'));

  const trailing = Buffer.concat([bytecode, Buffer.from([0xFF])]);
  assert.throws(() => decodeBytecode(trailing), /do not consume the complete file/);
  assert.throws(() => decodeBytecode(bytecode.subarray(0, -1)), /truncated|exceed the file length/);
  for (const field of [12, 16]) {
    const badIndex = Buffer.from(bytecode);
    badIndex.writeUInt32LE(0xFFFFFFFF, field);
    assert.throws(() => decodeBytecode(badIndex), /string index is out of range/);
  }
  const reserved = Buffer.from(bytecode);
  reserved.writeUInt32LE(1, 32);
  assert.throws(() => decodeBytecode(reserved), /reserved header field/);
  const length = Buffer.from(bytecode);
  length.writeUInt32LE(0xFFFFFFFF, 36);
  assert.throws(() => decodeBytecode(length), /string data is truncated/);
  const malformed = Buffer.from(bytecode);
  const replacement = Buffer.from('\uFFFD');
  const offset = malformed.indexOf(replacement);
  assert.ok(offset >= 0);
  malformed.fill(0x80, offset, offset + replacement.length);
  assert.throws(() => decodeBytecode(malformed), { code: 'RCL_BYTECODE_STRING_UTF8_INVALID' });
});

test('a native compiler exit without a fresh artifact cannot report a retained output as success', { skip: process.platform === 'win32' }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-stale-output-test-'));
  try {
    const compilerPath = path.join(directory, 'no-output');
    const sourcePath = path.join(directory, 'source.rcl');
    const outputPath = path.join(directory, 'program.rbc');
    const retained = Buffer.from('retained-output');
    fs.writeFileSync(compilerPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.writeFileSync(sourcePath, 'reality FreshOutput { facet value : Number = 42 }');
    fs.writeFileSync(outputPath, retained);
    assert.throws(() => runNativeCompiler(path.join(ROOT, 'selfhost/compiler.rbc'), sourcePath, outputPath, { compilerPath }), {
      code: 'RCL_NATIVE_COMPILER_OUTPUT',
    });
    assert.deepEqual(fs.readFileSync(outputPath), retained);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('native compiler publication retains prior bytes when a zero exit produces invalid output', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-compiler-invalid-artifact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const compilerPath = path.join(dir, 'fixture-compiler');
  const artifact = path.join(dir, 'emitted.rbc');
  const receipt = path.join(dir, 'receipt.json');
  const sourcePath = path.join(dir, 'source.rcl');
  const outputPath = path.join(dir, 'output.rbc');
  const source = 'reality Published { facet value : Number = 3 }';
  const target = compileRealityToBytecode(source);
  const retained = compileRealityToBytecode('reality Retained { facet value : Text = "before" }');
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(outputPath, retained);
  fs.chmodSync(outputPath, 0o640);
  fs.writeFileSync(compilerPath, '#!/bin/sh\ncp "$RCL_TEST_ARTIFACT" "$3" && cat "$RCL_TEST_RECEIPT"\n', { mode: 0o700 });
  const options = { compilerPath, env: { RCL_TEST_ARTIFACT: artifact, RCL_TEST_RECEIPT: receipt } };
  const compiler = path.join(ROOT, 'selfhost/compiler.rbc');
  const unsupported = Buffer.from(target);
  unsupported.writeUInt16LE(99, 6);
  const badOpcode = Buffer.from(target);
  badOpcode[badOpcode.length - 16] = 0xFF;
  const variants = [
    [Buffer.from('damaged'), { status: 'ok' }, 'RCL_NATIVE_COMPILER_OUTPUT'],
    [Buffer.concat([target, Buffer.from([0])]), { status: 'ok' }, 'RCL_NATIVE_COMPILER_OUTPUT'],
    [unsupported, { status: 'ok' }, 'RCL_NATIVE_COMPILER_OUTPUT'],
    [badOpcode, { status: 'ok' }, 'RCL_NATIVE_COMPILER_OUTPUT'],
    [target, { status: 'ok', bytes: target.length + 1 }, 'RCL_NATIVE_COMPILER_OUTPUT'],
    [target, { status: 'error', code: 'RCL_FIXTURE_ERROR', message: 'compiler failed' }, 'RCL_FIXTURE_ERROR'],
  ];
  for (const [bytes, metadata, code] of variants) {
    fs.writeFileSync(artifact, bytes);
    fs.writeFileSync(receipt, JSON.stringify(metadata));
    assert.throws(() => runNativeCompiler(compiler, sourcePath, outputPath, options), { code });
    assert.deepEqual(fs.readFileSync(outputPath), retained);
    assert.equal(fs.statSync(outputPath).mode & 0o777, 0o640);
  }

  fs.writeFileSync(artifact, target);
  for (const invalidReceipt of [
    Buffer.concat([Buffer.from('{"status":"ok","label":"'), Buffer.from([0x80]), Buffer.from('"}')]),
    Buffer.from('{"status":"ok","output":"wrong-file.rbc"}'),
    Buffer.from('{"status":"ok"'),
  ]) {
    fs.writeFileSync(receipt, invalidReceipt);
    assert.throws(() => runNativeCompiler(compiler, sourcePath, outputPath, options), { code: 'RCL_NATIVE_COMPILER_OUTPUT' });
    assert.deepEqual(fs.readFileSync(outputPath), retained);
    assert.equal(fs.statSync(outputPath).mode & 0o777, 0o640);
  }

  fs.writeFileSync(artifact, target);
  fs.writeFileSync(receipt, '');
  const result = runNativeCompiler(compiler, sourcePath, outputPath, options);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.bytecode, target);
  assert.deepEqual(fs.readFileSync(outputPath), target);
  assert.equal(fs.statSync(outputPath).mode & 0o777, 0o640);
});

test('native compiler output cannot replace source, compiler bytecode, or the executable', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-compiler-output-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourcePath = path.join(dir, 'source.rcl');
  const compilerBytecode = path.join(dir, 'compiler.rbc');
  const compilerPath = path.join(dir, path.basename(DEFAULT_NATIVE_COMPILER_PATH));
  const hardLink = path.join(dir, 'source-hard-link.rbc');
  const directoryLink = path.join(dir, 'linked');
  const source = 'reality Aliases { facet value : Truth = true }';
  fs.writeFileSync(sourcePath, source);
  fs.copyFileSync(path.join(ROOT, 'selfhost/compiler.rbc'), compilerBytecode);
  fs.copyFileSync(DEFAULT_NATIVE_COMPILER_PATH, compilerPath);
  fs.chmodSync(compilerPath, 0o755);
  fs.linkSync(sourcePath, hardLink);
  fs.symlinkSync(dir, directoryLink, 'junction');

  const options = { compilerPath };
  for (const [output, input] of [
    [dir + path.sep + '.' + path.sep + 'source.rcl', sourcePath],
    [path.join(directoryLink, 'compiler.rbc'), compilerBytecode],
    [hardLink, sourcePath],
    [compilerPath, compilerPath],
  ]) {
    const original = fs.readFileSync(input);
    assert.throws(() => runNativeCompiler(compilerBytecode, sourcePath, output, options), {
      code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION', details: { outputPath: output, inputPath: input },
    });
    assert.deepEqual(fs.readFileSync(input), original);
    assert.deepEqual(fs.readFileSync(output), original);
  }
  const target = path.join(dir, 'fresh.rbc');
  assert.deepEqual(runNativeCompiler(compilerBytecode, sourcePath, target, options).bytecode, compileRealityToBytecode(source));
});

test('staged native compilation rechecks input aliases before publication', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-compiler-late-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourcePath = path.join(dir, 'source.rcl');
  const outputPath = path.join(dir, 'output.rbc');
  const compilerPath = path.join(dir, 'test-compiler');
  const source = 'reality Aliases { facet value : Truth = true }';
  fs.writeFileSync(sourcePath, source);
  fs.writeFileSync(compilerPath, '#!/bin/sh\n"$RCL_TEST_COMPILER" "$@" && ln "$RCL_TEST_SOURCE" "$RCL_TEST_OUTPUT"\n', { mode: 0o700 });
  const options = { compilerPath, env: { RCL_TEST_COMPILER: DEFAULT_NATIVE_COMPILER_PATH, RCL_TEST_SOURCE: sourcePath, RCL_TEST_OUTPUT: outputPath } };
  assert.throws(() => runNativeCompiler(path.join(ROOT, 'selfhost/compiler.rbc'), sourcePath, outputPath, options), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
  assert.equal(fs.readFileSync(sourcePath, 'utf8'), source);
  assert.equal(fs.statSync(sourcePath, { bigint: true }).ino, fs.statSync(outputPath, { bigint: true }).ino);
});

test('direct native compilation keeps both submitted input files stable during dispatch', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-compiler-inputs-'));
  const compiler = path.join(directory, 'compiler.rbc');
  const source = path.join(directory, 'source.rcl');
  const output = path.join(directory, 'program.rbc');
  const original = 'reality CapturedCompilerInput { facet value : Number = 49 }';
  const changed = original.replace('49', '9');
  const seed = fs.readFileSync(path.join(ROOT, 'selfhost/compiler.rbc'));
  let snapshot;
  try {
    fs.writeFileSync(compiler, seed);
    fs.writeFileSync(source, original);
    const spawn = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
      if (command === DEFAULT_NATIVE_COMPILER_PATH && args.length === 3) {
        snapshot = path.dirname(args[0]);
        fs.writeFileSync(compiler, 'RCLB');
        fs.writeFileSync(source, changed);
      }
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    const result = runNativeCompiler(compiler, source, output);
    assert.deepEqual(result.bytecode, compileRealityToBytecode(original));
    assert.equal(fs.readFileSync(compiler, 'utf8'), 'RCLB');
    assert.equal(fs.readFileSync(source, 'utf8'), changed);
    assert.ok(snapshot);
    assert.equal(fs.existsSync(snapshot), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function assemblePushStressBytecode(pushCount) {
  const strings = ['NativeStackLimitStress', 'native:stack-limit'];
  const stringBytes = strings.map(value => Buffer.from(value));
  const headerBytes = 36;
  const poolBytes = stringBytes.reduce((total, value) => total + 4 + value.length, 0);
  const instructionCount = pushCount + 1;
  const buffer = Buffer.alloc(headerBytes + poolBytes + instructionCount * 16);
  buffer.write('RCLB', 0, 4, 'ascii');
  buffer.writeUInt16LE(1, 4);
  buffer.writeUInt16LE(1, 6);
  buffer.writeUInt32LE(0, 8);
  buffer.writeUInt32LE(0, 12);
  buffer.writeUInt32LE(1, 16);
  buffer.writeUInt32LE(strings.length, 20);
  buffer.writeUInt32LE(0, 24);
  buffer.writeUInt32LE(instructionCount, 28);
  let offset = headerBytes;
  for (const value of stringBytes) {
    buffer.writeUInt32LE(value.length, offset);
    offset += 4;
    value.copy(buffer, offset);
    offset += value.length;
  }
  for (let index = 0; index < pushCount; index++) {
    buffer.writeUInt8(2, offset);
    buffer.writeInt32LE(1, offset + 4);
    offset += 16;
  }
  buffer.writeUInt8(31, offset);
  return buffer;
}

function findZig() {
  const candidates = [
    process.env.ZIG,
    path.join(ROOT, '_tools', 'zig-x86_64-windows-0.16.0', 'zig.exe'),
    path.join(ROOT, '_tools', 'zig', 'zig.exe'),
    'zig',
  ].filter(Boolean);
  return candidates.find(candidate => spawnSync(candidate, ['version'], { encoding: 'utf8' }).status === 0) ?? null;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('native core bytecode implements MOD and JS-compatible and/or short circuiting', async () => {
  const source = `reality NativeCoreSemantics {
    facet logic.and : Truth = false and late.value
    facet logic.or : Truth = true or late.value
    facet math.mod : Number = 17 % 5
    facet late.value : Truth = true
  }`;
  const bytecode = compileRealityToBytecode(source);
  const decoded = decodeBytecode(bytecode);
  const names = decoded.instructions.map(instruction => instruction.name);

  assert.deepEqual(decodeBytecode(compileRealityToBytecode('reality Base11 { facet world.ready : Truth = true }')).version, { major: 1, minor: 1 });
  assert.deepEqual(decoded.version, { major: 1, minor: 2 });
  assert.deepEqual(
    decodeBytecode(compileRealityToBytecode('reality LiteralProvider11 { facet reply.value : Text = provider_call("echo", "echo.text", "request") }')).version,
    { major: 1, minor: 1 },
  );
  assert.equal(names.includes('MOD'), true);
  assert.equal(names.includes('AND'), false);
  assert.equal(names.includes('OR'), false);
  assert.ok(names.filter(name => name === 'JUMP_IF_FALSE').length >= 2);

  const native = runRealityNative(source);
  const reference = await runReality(source);
  assert.deepEqual(native.state, reference.state);
  assert.deepEqual(native.state, {
    'late.value': true,
    'logic.and': false,
    'logic.or': true,
    'math.mod': 2,
  });
});

test('nested choose expressions receive collision-free bytecode labels', async () => {
  const source = `reality NestedChooseLabels {
    facet result.value : Number = choose(choose(true, false, true), 1, choose(false, 2, 3))
  }`;
  const bytecode = compileRealityToBytecode(source);
  assert.ok(bytecode.length > 0);
  const native = runRealityNative(source);
  const reference = await runReality(source);
  assert.deepEqual(native.state, reference.state);
  assert.equal(native.state['result.value'], 3);
});

test('native LOAD_STATE reports a missing facet in a cyclic initializer', () => {
  const source = `reality NativeMissingState {
    facet early.value : Truth = late.value
    facet late.value : Truth = early.value
  }`;
  assert.throws(
    () => runRealityNative(source),
    error => error instanceof RCLNativeVMError
      && error.code === 'RCL_STATE_MISSING'
      && error.message === "Facet 'late.value' does not exist",
  );
});

test('native loader enforces RBC feature versions and rejects unknown future versions', () => {
  const base = compileRealityToBytecode('reality VersionBase { facet world.ready : Truth = true }');
  const future = Buffer.from(base);
  future.writeUInt16LE(4, 6);
  assert.throws(
    () => runNativeBytecode(future),
    error => error instanceof RCLNativeVMError && error.message.includes('RCL_NATIVE_BYTECODE_VERSION'),
  );

  const featureUnder11 = Buffer.from(compileRealityToBytecode('reality VersionFeature { facet math.mod : Number = 7 % 3 }'));
  featureUnder11.writeUInt16LE(1, 6);
  assert.throws(
    () => runNativeBytecode(featureUnder11),
    error => error instanceof RCLNativeVMError && error.message.includes('RCL_NATIVE_BYTECODE_FEATURE_VERSION'),
  );
});

test('native Value stack and CallFrame storage grow beyond the former fixed limits', () => {
  const source = `reality NativeDynamicStackStress {
    reckon descend(value : Number) -> Number = choose(value <= 0, 0, 1 + descend(value - 1))
    facet stress.result : Number = descend(6000)
  }`;
  const result = runRealityNative(source, { timeout: 60_000 });
  assert.equal(result.state['stress.result'], 6000);
  assert.ok(result.metrics.peakStackDepth > 4096, `peak stack was ${result.metrics.peakStackDepth}`);
  assert.ok(result.metrics.peakCallFrames > 2048, `peak frames were ${result.metrics.peakCallFrames}`);
});

test('native Value stack and CallFrame hard limits fail deterministically', () => {
  assert.throws(
    () => runNativeBytecode(assemblePushStressBytecode(131073), { timeout: 60_000 }),
    error => error instanceof RCLNativeVMError && error.code === 'RCL_NATIVE_STACK_LIMIT',
  );
  const frameLimitSource = `reality NativeFrameLimitStress {
    reckon descend(value : Number) -> Number = choose(value <= 0, 0, 1 + descend(value - 1))
    facet stress.result : Number = descend(33000)
  }`;
  assert.throws(
    () => runRealityNative(frameLimitSource, { timeout: 60_000 }),
    error => error instanceof RCLNativeVMError && error.code === 'RCL_NATIVE_CALL_DEPTH',
  );
});

test('native UTF-8 Text builtins preserve non-ASCII identifier characters', async () => {
  const source = `reality NativeUtf8Builtins {
    facet utf8.length : Number = length("世界")
    facet utf8.first : Text = char_at("世界", 0)
    facet utf8.second : Text = slice_text("世界", 1, 1)
    facet utf8.start : Truth = is_identifier_start(char_at("世界", 0))
    facet utf8.part : Truth = is_identifier_part(char_at("世界", 1))
  }`;
  const native = runRealityNative(source);
  const reference = await runReality(source);
  assert.deepEqual(native.state, reference.state);
  assert.deepEqual(native.state, {
    'utf8.first': '世',
    'utf8.length': 2,
    'utf8.part': true,
    'utf8.second': '界',
    'utf8.start': true,
  });

  const compilerSource = `${fs.readFileSync(path.join(ROOT, 'selfhost', 'compiler-core.rcl'), 'utf8')}\n${fs.readFileSync(path.join(ROOT, 'selfhost', 'compiler-main.rcl'), 'utf8')}`;
  const targetSource = 'reality NativeUtf8Identifier { facet 世界.就绪 : Truth = true }\n';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-utf8-'));
  try {
    const compilerPath = path.join(directory, 'compiler.rbc');
    const sourcePath = path.join(directory, 'source.rcl');
    const outputPath = path.join(directory, 'output.rbc');
    fs.writeFileSync(compilerPath, compileRealityToBytecode(compilerSource));
    fs.writeFileSync(sourcePath, targetSource);
    const result = runNativeCompiler(compilerPath, sourcePath, outputPath, { outputState: 'compiler.output', timeout: 60_000 });
    assert.deepEqual(result.bytecode, compileRealityToBytecode(targetSource));
    assert.equal(runNativeBytecode(result.bytecode).state['世界.就绪'], true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('native rclc supplies compiler_input and exports the declared Sequence through the public state ABI', () => {
  assert.equal(fs.existsSync(DEFAULT_NATIVE_COMPILER_PATH), true, `missing native compiler at ${DEFAULT_NATIVE_COMPILER_PATH}`);
  const header = fs.readFileSync(path.join(ROOT, 'native', 'rclvm.h'), 'utf8');
  assert.match(header, /rclvm_instance_get_state_text/);
  assert.match(header, /rclvm_instance_get_state_bytes/);
  assert.match(header, /rclvm_free_bytes/);

  const targetSource = 'reality NativeCompilerTarget { facet world.ready : Truth = true }\n';
  const expectedTargetBytecode = compileRealityToBytecode(targetSource);
  const compilerSource = `reality NativeSelfhostIoCompiler {
    facet compiler.provider : Text = "compiler_input"
    facet compiler.capability : Text = "read_source"
    facet compiler.request : Text = "{\\"format\\":\\"rcl.source.v1\\"}"
    facet compiler.source : Text = provider_call(compiler.provider, compiler.capability, compiler.request)
    facet compiler.output_state : Text = choose(contains(compiler.source, "NativeCompilerTarget"), "compiler.emitted_bytes", "compiler.invalid_bytes")
    facet compiler.emitted_bytes : Sequence = hex_bytes("${expectedTargetBytecode.toString('hex')}")
    facet compiler.invalid_bytes : Sequence = bytes_u8(0)
  }`;
  const compilerBytecode = compileRealityToBytecode(compilerSource);
  const decodedCompiler = decodeBytecode(compilerBytecode);
  const providerInstruction = decodedCompiler.instructions.find(instruction => instruction.name === 'CALL_PROVIDER');
  assert.deepEqual(decodedCompiler.version, { major: 1, minor: 2 });
  assert.equal(providerInstruction?.flags, 1);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-selfhost-'));
  try {
    const compilerPath = path.join(directory, 'compiler.rbc');
    const sourcePath = path.join(directory, 'source.rcl');
    const outputPath = path.join(directory, 'output.rbc');
    fs.writeFileSync(compilerPath, compilerBytecode);
    fs.writeFileSync(sourcePath, targetSource);

    const result = runNativeCompiler(compilerPath, sourcePath, outputPath);
    assert.equal(result.status, 'ok');
    assert.equal(result.outputState, 'compiler.emitted_bytes');
    assert.equal(result.bytes, expectedTargetBytecode.length);
    assert.deepEqual(result.bytecode, expectedTargetBytecode);
    assert.deepEqual(fs.readFileSync(outputPath), expectedTargetBytecode);
    assert.equal(decodeBytecode(result.bytecode).program, 'NativeCompilerTarget');
    assert.equal(runNativeBytecode(result.bytecode).state['world.ready'], true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('native rclc rejects invalid RBC output without replacing an existing target', () => {
  const compilerSource = `reality InvalidNativeCompilerOutput {
    facet compiler.output_state : Text = "compiler.output"
    facet compiler.output : Sequence = hex_bytes("52434c42")
  }`;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-native-atomic-'));
  try {
    const compilerPath = path.join(directory, 'compiler.rbc');
    const sourcePath = path.join(directory, 'source.rcl');
    const outputPath = path.join(directory, 'output.rbc');
    const previous = Buffer.from('previous-target-must-survive');
    fs.writeFileSync(compilerPath, compileRealityToBytecode(compilerSource));
    fs.writeFileSync(sourcePath, 'reality IgnoredSource { facet world.ready : Truth = true }\n');
    fs.writeFileSync(outputPath, previous);
    assert.throws(
      () => runNativeCompiler(compilerPath, sourcePath, outputPath),
      error => error instanceof RCLNativeVMError && error.code === 'RCLC_OUTPUT_FAILURE',
    );
    assert.deepEqual(fs.readFileSync(outputPath), previous);
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.includes('.tmp.')), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Windows native manifest tracks the exact required prebuilt path set and hashes', { skip: process.platform !== 'win32' }, () => {
  const manifestPath = path.join(ROOT, 'native', 'native-windows-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expectedSources = [
    'native/rclvm.c',
    'native/rclvm.h',
    'native/semantic_state_v2.h','native/identifier_profile.h',
    'native/number_format_ryu.h',
    'native/rclc.c',
    'native/rclvmd.c',
    'native/provider_demo.c',
    'native/foundation_provider.c',
    'scripts/build-native-windows.mjs',
  ];
  const expectedArtifacts = [
    'native/rclvm.exe',
    'native/rclc.exe',
    'native/rclvmd.exe',
    'native/provider_demo.exe',
    'native/rclfoundation.exe',
    'native/librclvm.a',
    'native/rclvm.dll',
    'native/rclvm.lib',
  ].sort();
  assert.deepEqual([...manifest.sources].sort(), [...expectedSources].sort());
  assert.deepEqual(manifest.artifacts.map(artifact => artifact.path).sort(), expectedArtifacts);
  assert.equal(new Set(manifest.artifacts.map(artifact => artifact.path)).size, expectedArtifacts.length);
  for (const artifact of manifest.artifacts) {
    const artifactPath = path.join(ROOT, artifact.path);
    assert.equal(fs.statSync(artifactPath).size, artifact.bytes, artifact.path);
    assert.equal(sha256File(artifactPath), artifact.sha256, artifact.path);
  }
  const sourceHash = crypto.createHash('sha256');
  for (const relative of expectedSources) {
    sourceHash.update(relative);
    sourceHash.update('\0');
    sourceHash.update(fs.readFileSync(path.join(ROOT, relative)));
    sourceHash.update('\0');
  }
  assert.equal(manifest.sourceSha256, sourceHash.digest('hex'));
});

test('Windows rclvm DLL supports an external import-library link and runtime load', { skip: process.platform !== 'win32' }, t => {
  const zig = findZig();
  if (!zig) {
    t.skip('Zig is unavailable; the checked DLL and import library are covered by the source-bound prebuilt manifest');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rclvm-dll-abi-'));
  try {
    const sourcePath = path.join(directory, 'abi-smoke.c');
    const executablePath = path.join(directory, 'abi-smoke.exe');
    const componentVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'COMPONENT-VERSIONS.json'), 'utf8')).components.nativeVm.version;
    const badPath = path.join(directory, 'bad.rbc'), goodPath = path.join(directory, 'good.rbc');
    fs.writeFileSync(badPath, compileRealityToBytecode('reality Bad { facet valid : Truth = semantic_assert(false, "RCL_LIFECYCLE", "detail", make_span(13, 2, 4, 7)) }'));
    fs.writeFileSync(goodPath, compileRealityToBytecode('reality Good { facet valid : Truth = true }'));
    fs.writeFileSync(sourcePath, `#include <string.h>
#include "rclvm.h"
int main(int argc, char **argv) {
  char error[1024] = {0};
  if (argc != 3) return 9;
  if (!rclvm_version() || strcmp(rclvm_version(), "${componentVersion}") != 0) return 10;
  if (rclvm_validate_bytecode(NULL, 0, error, sizeof(error)) != 0) return 11;
  RclVmInstance *vm = rclvm_instance_create();
  if (!vm) return 12;
  if (rclvm_instance_get_last_error_json(vm) != NULL) return 13;
  for (int i = 0; i < 10; i++) {
    if (!rclvm_instance_load_file(vm, argv[1], error, sizeof(error))) return 14;
    if (rclvm_instance_run(vm, 1, NULL, error, sizeof(error))) return 15;
    char *snapshot = rclvm_instance_get_last_error_json(vm);
    if (!snapshot || !strstr(snapshot, "RCL_LIFECYCLE") || !strstr(snapshot, "rcl.semantic-diagnostic.v1")) return 16;
    rclvm_free_string(snapshot);
    if (!rclvm_instance_reset(vm, 1) || rclvm_instance_get_last_error_json(vm) != NULL) return 17;
    if (!rclvm_instance_load_file(vm, argv[2], error, sizeof(error))) return 18;
    if (!rclvm_instance_run(vm, 1, NULL, error, sizeof(error))) return 19;
    if (rclvm_instance_get_last_error_json(vm) != NULL) return 20;
  }
  rclvm_instance_destroy(vm);
  return 0;
}
`);
    const compile = spawnSync(zig, [
      'cc', '-target', 'x86_64-windows-gnu', '-std=c11', '-DRCLVM_USE_DLL',
      `-I${path.join(ROOT, 'native')}`,
      sourcePath,
      path.join(ROOT, 'native', 'rclvm.lib'),
      '-o', executablePath,
    ], {
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        ZIG_GLOBAL_CACHE_DIR: process.env.ZIG_GLOBAL_CACHE_DIR ?? path.join(ROOT, '_tools', 'zig-global-cache'),
        ZIG_LOCAL_CACHE_DIR: process.env.ZIG_LOCAL_CACHE_DIR ?? path.join(ROOT, '_tools', 'zig-local-cache'),
      },
    });
    assert.equal(compile.status, 0, compile.stderr || compile.stdout);
    const run = spawnSync(executablePath, [badPath, goodPath], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, PATH: `${path.join(ROOT, 'native')};${process.env.PATH ?? ''}` },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout || run.error?.message);
    t.diagnostic(`linked ${path.basename(executablePath)} through native/rclvm.lib and loaded native/rclvm.dll`);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
