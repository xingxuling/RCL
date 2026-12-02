import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileRealityToBytecode, createLinuxResidentCompiler, runNativeBytecode } from '../src/index.mjs';
import { DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, readSelfHostedCompilerSource } from '../src/selfhost-compiler.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('Linux resident compiler self-hosts and recovers while keeping one native process', { skip: process.platform !== 'linux' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-linux-resident-test-'));
  let compiler;
  try {
    compiler = await createLinuxResidentCompiler();
    const seed = DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
    const compilerSource = path.join(directory, 'compiler.rcl');
    fs.writeFileSync(compilerSource, readSelfHostedCompilerSource());
    const c1 = path.join(directory, 'c1.rbc');
    const first = await compiler.compile(seed, compilerSource, c1);
    const second = await compiler.compile(c1, compilerSource);
    const reference = fs.readFileSync(seed);
    assert.deepEqual(first.bytecode, reference);
    assert.deepEqual(second.bytecode, reference);
    assert.equal(first.compilerTrace.nativePid, compiler.binding.pid);
    assert.equal(second.compilerTrace.nativePid, first.compilerTrace.nativePid);
    assert.equal(second.compilerTrace.instance, first.compilerTrace.instance);
    assert.equal(second.compilerTrace.request, first.compilerTrace.request + 1);
    assert.equal(second.compilerTrace.artifactHash, sha256(reference));
    assert.equal(compiler.binding.referenceCompilationUsed, false);
    assert.equal(compiler.binding.platform, 'linux');
    assert.match(compiler.binding.binary.sha256, /^[0-9a-f]{64}$/u);
    for (const item of compiler.binding.sourceBindings) {
      assert.equal(item.sha256, sha256(fs.readFileSync(new URL(`../${item.path}`, import.meta.url))));
    }

    const malformed = path.join(directory, 'invalid.rcl');
    fs.writeFileSync(malformed, 'realty Invalid { facet value : Number = 1 }');
    await assert.rejects(() => compiler.compile(seed, malformed, c1), error => {
      assert.equal(error.code, 'RCLC_COMPILER_FAILURE');
      assert.equal(error.compilerTrace.metrics.status, 'error');
      return true;
    });
    assert.deepEqual(fs.readFileSync(c1), reference);

    const sourcePath = path.join(directory, 'simple.rcl');
    const source = 'reality ResidentLinux { facet result : Number = 9 + 33 }';
    fs.writeFileSync(sourcePath, source);
    const active = compiler.compile(seed, sourcePath);
    await assert.rejects(() => compiler.compile(seed, sourcePath), { code: 'RCLC_RESIDENT_BACKPRESSURE' });
    const exit = compiler.dispose();
    assert.equal(compiler.dispose(), exit);
    await assert.rejects(() => compiler.compile(seed, sourcePath), { code: 'RCLC_RESIDENT_CLOSED' });
    const result = await active;
    assert.equal(result.compilerTrace.instance, first.compilerTrace.instance);
    assert.deepEqual(result.bytecode, compileRealityToBytecode(source));
    assert.equal(runNativeBytecode(result.bytecode).state.result, 42);
    assert.deepEqual(await exit, { code: 0, signal: null, pid: compiler.binding.pid });
  } finally {
    try { await compiler?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
