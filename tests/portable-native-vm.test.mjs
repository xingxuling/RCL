import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPortableNativeTarget } from '../src/index.mjs';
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

test('portable Linux compiler replaces an artifact only after successful compilation', { skip: process.platform !== 'linux' || process.arch !== 'x64' }, () => {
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
  } finally { target.dispose(); fs.rmSync(directory, { recursive: true, force: true }); }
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
