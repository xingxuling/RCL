import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileReality, compileRealityToBytecode, createLinuxResidentCompiler } from '../src/index.mjs';
import { DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, readSelfHostedCompilerSource } from '../src/selfhost-compiler.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('Linux resident compiler self-hosts and recovers while keeping one native process', { skip: process.platform !== 'linux' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-linux-resident-test-'));
  let compiler;
  try {
    compiler = await createLinuxResidentCompiler();
    const seed = DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
    const compilerSource = path.join(directory, 'compiler.rcl');
    fs.writeFileSync(compilerSource, readSelfHostedCompilerSource());
    const c1 = path.join(directory, 'c1.rbc');
    const first = await compiler.compile(seed, compilerSource, c1);
    fs.chmodSync(c1, 0o400);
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
    fs.appendFileSync(malformed, Buffer.from([0x80]));
    await assert.rejects(() => compiler.compile(seed, malformed, c1), { code: 'RCLC_RESIDENT_SOURCE_UTF8' });
    assert.deepEqual(fs.readFileSync(c1), reference);

    const sourcePath = path.join(directory, 'simple.rcl');
    const source = 'reality ResidentLinux { facet result : Number = 9 + 33 }';
    fs.writeFileSync(sourcePath, source);
    const programRoot = compileReality(source).programRoot;
    await assert.rejects(() => compiler.compile(seed, sourcePath, sourcePath), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    await assert.rejects(() => compiler.compileAndExecute(seed, sourcePath, programRoot, sourcePath), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), source);
    await assert.rejects(() => compiler.compileAndExecute(seed, sourcePath, '0'.repeat(64), c1), {
      code: 'RCLC_RESIDENT_SOURCE_ROOT_MISMATCH',
    });
    assert.deepEqual(fs.readFileSync(c1), reference);
    const directoryOutput = path.join(directory, 'invalid-output');
    fs.mkdirSync(directoryOutput);
    await assert.rejects(() => compiler.compile(seed, sourcePath, directoryOutput), { code: 'EISDIR' });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['c1.rbc', 'compiler.rcl', 'invalid-output', 'invalid.rcl', 'simple.rcl']);
    for (const linked of [false, true]) {
      await t.test(`rejects an input alias during ${linked ? 'linked execution' : 'compile'} publication`, async t => {
        const destination = path.join(directory, `late-output-${linked}.rbc`);
        const open = fs.openSync;
        let created = false;
        t.mock.method(fs, 'openSync', (file, ...options) => {
          if (!created && typeof file === 'string' && path.dirname(file) === directory
            && path.basename(file).startsWith('.rcl-output-')) {
            fs.linkSync(sourcePath, destination);
            created = true;
          }
          return open(file, ...options);
        });
        try {
          const result = linked ? compiler.compileAndExecute(seed, sourcePath, programRoot, destination)
            : compiler.compile(seed, sourcePath, destination);
          await assert.rejects(result, error => {
            assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
            assert.equal(error.compilerTrace.metrics.status, 'ok');
            assert.equal(error.compilerTrace.nativePid, compiler.binding.pid);
            assert.equal(error.compilerTrace.artifactHash, sha256(compileRealityToBytecode(source)));
            if (linked) assert.equal(error.nativeVmExecutionAttestation.programSourceRoot, programRoot);
            return true;
          });
          assert.equal(created, true);
          assert.equal(fs.statSync(destination).ino, fs.statSync(sourcePath).ino);
          assert.equal(fs.readFileSync(destination, 'utf8'), source);
          assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
        } finally { t.mock.restoreAll(); }
      });
    }
    await t.test('publishes relative outputs in the working directory captured at invocation', async () => {
      const previous = process.cwd();
      const original = path.join(directory, 'original-cwd');
      const later = path.join(directory, 'later-cwd');
      fs.mkdirSync(original);
      fs.mkdirSync(later);
      fs.copyFileSync(seed, path.join(original, 'seed.rbc'));
      fs.copyFileSync(sourcePath, path.join(original, 'source.rcl'));
      try {
        for (const linked of [false, true]) {
          const output = `relative-${linked}.rbc`;
          fs.writeFileSync(path.join(later, output), 'unrelated existing file');
          process.chdir(original);
          const pending = linked ? compiler.compileAndExecute('seed.rbc', 'source.rcl', programRoot, output)
            : compiler.compile('seed.rbc', 'source.rcl', output);
          process.chdir(later);
          await pending;
          assert.deepEqual(fs.readFileSync(path.join(original, output)), compileRealityToBytecode(source));
          assert.equal(fs.readFileSync(path.join(later, output), 'utf8'), 'unrelated existing file');
        }
      } finally { process.chdir(previous); }
    });
    await t.test('preserves the validated native receipt when output staging cleanup fails', async t => {
      const executable = fs.readlinkSync('/proc/' + compiler.binding.pid + '/exe');
      const staged = path.resolve(executable, '../../output.rbc');
      const remove = fs.rmSync;
      t.mock.method(fs, 'rmSync', (file, options) => {
        if (file === staged) throw Object.assign(new Error('controlled native cleanup failure'), { code: 'EIO' });
        return remove(file, options);
      });
      try {
        await assert.rejects(compiler.compile(seed, sourcePath, c1), error => {
          assert.equal(error.code, 'RCLC_RESIDENT_NATIVE_STAGING_CLEANUP');
          assert.equal(error.errors[0].code, 'EIO');
          assert.equal(error.compilerTrace.metrics.status, 'ok');
          assert.equal(error.compilerTrace.artifactHash, sha256(compileRealityToBytecode(source)));
          assert.equal(error.compilerTrace.nativePid, compiler.binding.pid);
          return true;
        });
        assert.ok(fs.existsSync(staged));
        assert.deepEqual(fs.readFileSync(c1), reference);
      } finally {
        t.mock.restoreAll();
        remove(staged, { force: true });
      }
    });
    const active = compiler.compileAndExecute(seed, sourcePath, programRoot, c1);
    await assert.rejects(() => compiler.compile(seed, sourcePath), { code: 'RCLC_RESIDENT_BACKPRESSURE' });
    const exit = compiler.dispose();
    assert.equal(compiler.dispose(), exit);
    await assert.rejects(() => compiler.compile(seed, sourcePath), { code: 'RCLC_RESIDENT_CLOSED' });
    const { compiled, executed } = await active;
    assert.equal(compiled.compilerTrace.instance, first.compilerTrace.instance);
    assert.deepEqual(compiled.bytecode, compileRealityToBytecode(source));
    assert.deepEqual(fs.readFileSync(c1), compiled.bytecode);
    assert.equal(fs.statSync(c1).mode & 0o777, 0o400);
    assert.equal(executed.state.result, 42);
    assert.equal(executed.stateRootVerified, true);
    assert.equal(executed.sourceRoot, programRoot);
    assert.equal(executed.nativeVmExecutionAttestation.programSourceRoot, programRoot);
    if (process.arch === 'x64') {
      const proof = executed.nativeVmExecutionAttestation.materialization;
      assert.match(proof.sourceRoot, /^[0-9a-f]{64}$/u);
      assert.equal(proof.binarySha256, sha256(fs.readFileSync(new URL('../native/linux/rclvm', import.meta.url))));
    }
    assert.deepEqual(await exit, { code: 0, signal: null, pid: compiler.binding.pid });
  } finally {
    try { await compiler?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
