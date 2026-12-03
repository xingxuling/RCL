import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import workerThreads, { Worker } from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { createCompilerDataflowTarget, createResidentCompilerHttpTarget } from '../src/index.mjs';
import { withCompilerRequestFilesSync } from '../src/compiler-request-files.mjs';
import { DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH } from '../src/selfhost-compiler.mjs';

test('synchronous request staging preserves an earlier native cleanup error', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-request-cleanup-sync-'));
  const remove = fs.rmSync;
  const prior = new Error('native output cleanup failed');
  const cleanup = new Error('request directory cleanup failed');
  const failure = Object.assign(new Error('compilation failed'), { cleanupError: prior });
  try {
    t.mock.method(fs, 'rmSync', file => {
      assert.ok(path.basename(file).startsWith('request-'));
      throw cleanup;
    });
    assert.throws(() => withCompilerRequestFilesSync(directory, [['input.rcl', 'source']], () => { throw failure; }), error => {
      assert.equal(error, failure);
      assert.deepEqual(error.cleanupError.errors, [prior, cleanup]);
      return true;
    });
  } finally {
    t.mock.restoreAll();
    remove(directory, { recursive: true, force: true });
  }
});

const linuxHost = process.platform === 'linux' && process.arch === 'x64';
const preload = new URL('./fixtures/compiler-request-cleanup-probe.mjs', import.meta.url).href;
for (const [name, create] of [['HTTP', createResidentCompilerHttpTarget], ['dataflow', createCompilerDataflowTarget]]) {
  test(`${name} keeps the compiler rejection when its request directory cannot be removed`, { skip: !linuxHost }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-request-cleanup-worker-'));
    const marker = path.join(directory, 'cleanup-fault');
    const source = path.join(directory, 'input.rcl');
    const env = ['TMPDIR', 'NODE_OPTIONS', 'RCL_TEST_REQUEST_CLEANUP_MARKER'];
    const previous = Object.fromEntries(env.map(key => [key, process.env[key]]));
    let target;
    try {
      process.env.TMPDIR = directory;
      process.env.NODE_OPTIONS = [previous.NODE_OPTIONS, '--import=' + preload].filter(Boolean).join(' ');
      process.env.RCL_TEST_REQUEST_CLEANUP_MARKER = marker;
      if (name === 'dataflow') {
        workerThreads.Worker = class extends Worker {
          constructor(file, options) { super(file, { ...options, execArgv: ['--import', preload] }); }
        };
        syncBuiltinESMExports();
      }
      fs.writeFileSync(source, 'realty Invalid {}');
      target = await create({ host: 'linux' });
      fs.writeFileSync(marker, '');
      await assert.rejects(target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, source), error => {
        assert.equal(error.code, 'RCLC_COMPILER_FAILURE');
        assert.match(error.message, /RCL_SEMANTIC_ASSERT/u);
        const receipt = error.httpTrace?.reply.nativeCompilerTrace ?? error.stageTrace?.nativeCompilerTrace;
        assert.equal(receipt.metrics.status, 'error');
        assert.equal(error.cleanupError.code, 'EIO');
        assert.ok(error.cleanupError.path.startsWith(directory + path.sep));
        assert.ok(fs.existsSync(error.cleanupError.path));
        return true;
      });
      fs.rmSync(marker, { force: true });
      fs.writeFileSync(source, 'reality Recovered { facet value : Number = 11 }');
      assert.ok((await target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, source)).bytecode.length > 0);
      await target.dispose();
      assert.deepEqual(fs.readdirSync(directory), ['input.rcl']);
    } finally {
      fs.rmSync(marker, { force: true });
      try { await target?.dispose().catch(() => {}); }
      finally {
        workerThreads.Worker = Worker;
        syncBuiltinESMExports();
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  });
}
