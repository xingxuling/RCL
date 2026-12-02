import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  OPCODES,
  compileTypedRealityToBytecodeLayout,
  runTypedBytecodeLayoutDemo,
  compileTypedBytecodeFromFiles,
  compileTypedAccessPatternFromFiles,
  compileTypedHeapLayoutFromFiles,
  compileTypedReferenceAbiFromFiles,
  compileTypedGcSnapshotFromFiles,
  runNativeBytecode,
} from '../src/index.mjs';

const typeModuleSources = {
  'core.rcltype': `module core
export record User<T> {
  id: Text
  payload: T
}
export union LoginResult<T,E> {
  Ok(T)
  Err(E)
}
`,
};

const source = `reality TypedBytecodeDemo {
  facet app.user : core.User<Text> = { id: "u-1", payload: "seed" }
  facet app.login : core.LoginResult<Text, Text> = Ok("accepted")
}`;

function writeTypedFiles(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'types'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/app.rcl'), source);
  fs.writeFileSync(path.join(dir, 'types/core.rcltype'), typeModuleSources['core.rcltype']);
}

test('P3 typed bytecode lowering emits dedicated RBC object opcodes', () => {
  const result = compileTypedRealityToBytecodeLayout(source, { typeModuleSources });
  assert.equal(result.ok, true);
  assert.equal(result.layout.format, 'rcl.typed-bytecode-layout.v0.33');
  assert.equal(result.layout.typedInstructionCount, 2);
  assert.deepEqual(
    result.layout.typedInstructions.map(item => item.opcode),
    ['MAKE_TYPED_RECORD', 'MAKE_TYPED_UNION'],
  );
  const opcodes = result.decoded.instructions.map(item => item.op);
  assert.ok(opcodes.includes(OPCODES.MAKE_TYPED_RECORD));
  assert.ok(opcodes.includes(OPCODES.MAKE_TYPED_UNION));
  assert.equal(result.layout.layouts[0].fieldSlots[0].name, 'id');
  assert.match(result.layout.layoutRoot, /^[0-9a-f]{64}$/);
});

test('P3 typed bytecode runs through native VM with typed record and union state values', () => {
  const result = compileTypedRealityToBytecodeLayout(source, { typeModuleSources });
  const native = runNativeBytecode(result.bytecode);
  assert.equal(native.state['app.user'].__rclKind, 'Record');
  assert.equal(native.state['app.user'].__rclType, 'core::User<Text>');
  assert.equal(native.state['app.user'].id, 'u-1');
  assert.equal(native.state['app.user'].payload, 'seed');
  assert.equal(native.state['app.login'].__rclKind, 'Union');
  assert.equal(native.state['app.login'].variant, 'Ok');
  assert.deepEqual(native.state['app.login'].payload, ['accepted']);
});

test('P3 typed bytecode file build writes RBC and layout report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-bytecode-'));
  writeTypedFiles(dir);
  const outDir = path.join(dir, 'out');
  const result = compileTypedBytecodeFromFiles(path.join(dir, 'src/app.rcl'), path.join(dir, 'types'), { outputDir: outDir });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(result.bytecodePath), true);
  assert.equal(fs.existsSync(result.layoutPath), true);
  const layout = JSON.parse(fs.readFileSync(result.layoutPath, 'utf8'));
  assert.equal(layout.typedInstructionCount, 2);
  assert.equal(result.layoutRoot, layout.layoutRoot);
});

test('typed artifact builders reject invalid source bytes before writing outputs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-artifact-utf8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTypedFiles(dir);
  const sourcePath = path.join(dir, 'src/app.rcl');
  const typePath = path.join(dir, 'types/core.rcltype');
  const outputDir = path.join(dir, 'out');
  const builders = [
    compileTypedBytecodeFromFiles,
    compileTypedAccessPatternFromFiles,
    compileTypedHeapLayoutFromFiles,
    compileTypedReferenceAbiFromFiles,
    compileTypedGcSnapshotFromFiles,
  ];
  for (const invalidPath of [sourcePath, typePath]) {
    const original = fs.readFileSync(invalidPath);
    fs.appendFileSync(invalidPath, Buffer.from([0x0a, 0x23, 0x20, 0x80, 0x0a]));
    for (const build of builders) {
      assert.throws(() => build(sourcePath, typePath, { outputDir }), { code: 'RCL_SOURCE_UTF8_INVALID' }, build.name);
      assert.equal(fs.existsSync(outputDir), false);
    }
    fs.writeFileSync(invalidPath, original);
  }
});

test('native typed artifact builders reject VM error payloads before publishing', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-vm-output-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTypedFiles(dir);
  const sourcePath = path.join(dir, 'src/app.rcl');
  const typePath = path.join(dir, 'types/core.rcltype');
  const newOutput = path.join(dir, 'new');
  const oldOutput = path.join(dir, 'old');
  const oldBytecode = path.join(oldOutput, 'app.rbc');
  fs.mkdirSync(oldOutput);
  fs.writeFileSync(oldBytecode, 'previous bytecode');
  const vmPath = path.join(dir, 'test-vm');
  const builders = [compileTypedAccessPatternFromFiles, compileTypedHeapLayoutFromFiles, compileTypedReferenceAbiFromFiles, compileTypedGcSnapshotFromFiles];
  const bytecode = compileTypedRealityToBytecodeLayout(source, { typeModuleSources }).bytecode;

  for (const [stdout, code] of [
    ['not-json', 'RCL_NATIVE_OUTPUT'],
    ['{"code":"RCL_NATIVE_OUTPUT"}', 'RCL_NATIVE_OUTPUT'],
    ['{"status":"error","code":"RCL_TEST_VM_FAILED","message":"test VM failed"}', 'RCL_TEST_VM_FAILED'],
  ]) {
    fs.writeFileSync(vmPath, `#!/bin/sh\nprintf '%s' '${stdout}'\n`, { mode: 0o700 });
    const nativeRuntime = { vmPath };
    assert.equal(runNativeBytecode(bytecode, nativeRuntime).code, code);
    const demo = runTypedBytecodeLayoutDemo({ source, typeModuleSources, nativeRuntime });
    assert.equal(demo.ok, false);
    assert.equal(demo.diagnostics[0].code, code);
    assert.equal(demo.nativeState, undefined);
    for (const build of builders) {
      for (const outputDir of [newOutput, oldOutput]) {
        const result = build(sourcePath, typePath, { nativeRuntime, outputDir });
        assert.equal(result.ok, false, build.name);
        assert.equal(result.diagnostics[0].code, code);
      }
    }
    assert.equal(fs.existsSync(newOutput), false);
    assert.deepEqual(fs.readdirSync(oldOutput), ['app.rbc']);
    assert.equal(fs.readFileSync(oldBytecode, 'utf8'), 'previous bytecode');
  }
});

test('native typed build commands return failure for source diagnostics', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-build-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeTypedFiles(dir);
  const sourcePath = path.join(dir, 'src/app.rcl');
  const typePath = path.join(dir, 'types/core.rcltype');
  const output = path.join(dir, 'out');
  fs.writeFileSync(sourcePath, 'reality Broken { facet value : core.Missing = 1 }');
  for (const command of ['typed-access-build', 'typed-heap-build', 'typed-reference-build', 'typed-gc-build']) {
    const failure = spawnSync(process.execPath, ['src/cli.mjs', command, sourcePath, typePath, output], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8',
    });
    assert.equal(failure.status, 1, `${command}: ${failure.stderr}`);
    const report = JSON.parse(failure.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.diagnostics[0].code, 'RCL_TYPE_REFERENCE_MISSING');
    assert.equal(fs.existsSync(output), false);
  }
});

test('P3 typed bytecode demo and CLI expose native typed layout evidence', () => {
  const demo = runTypedBytecodeLayoutDemo();
  assert.equal(demo.ok, true);
  assert.equal(demo.typedInstructionCount, 2);
  assert.equal(demo.nativeState['app.user'].__rclKind, 'Record');

  const cwd = new URL('..', import.meta.url);
  const cliDemo = JSON.parse(execFileSync('node', ['src/cli.mjs', 'typed-bytecode-demo'], { cwd, encoding: 'utf8' }));
  assert.equal(cliDemo.ok, true);
  assert.equal(cliDemo.nativeState['app.login'].__rclKind, 'Union');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-typed-bytecode-cli-'));
  writeTypedFiles(dir);
  const cliBuild = JSON.parse(execFileSync('node', ['src/cli.mjs', 'typed-bytecode-build', path.join(dir, 'src/app.rcl'), path.join(dir, 'types'), path.join(dir, 'out')], { cwd, encoding: 'utf8' }));
  assert.equal(cliBuild.ok, true);
  assert.equal(cliBuild.typedInstructionCount, 2);
});
