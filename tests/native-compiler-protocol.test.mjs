import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { compileRealityToBytecode } from '../src/bytecode.mjs';
import { createLinuxResidentCompiler } from '../src/linux-resident-compiler.mjs';
import { createTimedSequenceCompiler } from '../src/timed-sequence-compiler.mjs';
import { DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH } from '../src/selfhost-compiler.mjs';

for (const kind of ['resident', 'timed']) {
  test(`${kind} native compiler rejects malformed wire and same-length corrupt bytecode`, { skip: process.platform !== 'linux' }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-compiler-wire-�-'));
    const originalTmp = process.env.TMPDIR;
    const source = 'reality CompilerProtocol { facet value : Number = 49 }';
    const file = path.join(directory, 'input.rcl');
    const output = path.join(directory, 'published.rbc');
    const expected = compileRealityToBytecode(source);
    const replacement = Buffer.from('�');
    const seed = DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
    const prefix = kind === 'resident' ? 'RCLC_RESIDENT' : 'RCLC_TIMED';
    let action;
    let altered = false;
    let target;
    try {
      process.env.TMPDIR = directory;
      fs.writeFileSync(file, source);
      fs.writeFileSync(output, 'keep existing output');
      const spawn = childProcess.spawn;
      t.mock.method(childProcess, 'spawn', function (command, args, options) {
        const child = spawn.call(this, command, args, options);
        if (path.basename(command) !== 'rclcd') return child;
        const push = child.stdout.push;
        child.stdout.push = function (chunk, encoding) {
          if (!action || altered || !Buffer.isBuffer(chunk)) return push.call(this, chunk, encoding);
          let reply;
          try { reply = JSON.parse(chunk.toString()); } catch { return push.call(this, chunk, encoding); }
          if (reply?.status !== 'ok' || !reply.output) return push.call(this, chunk, encoding);
          if (action === 'artifact') {
            const corrupt = fs.readFileSync(reply.output);
            corrupt[0] = 0;
            fs.writeFileSync(reply.output, corrupt);
          } else {
            const index = chunk.indexOf(replacement);
            assert.ok(index >= 0);
            chunk = Buffer.concat([chunk.subarray(0, index), Buffer.from([0x80]), chunk.subarray(index + replacement.length)]);
          }
          altered = true;
          return push.call(this, chunk, encoding);
        };
        return child;
      });
      syncBuiltinESMExports();
      target = kind === 'resident' ? await createLinuxResidentCompiler() : await createTimedSequenceCompiler({ host: 'linux' });
      const compile = () => kind === 'resident' ? target.compile(seed, file, output) : target.compile(seed, file, { deadline: performance.now() + 20_000 });

      action = 'artifact';
      await assert.rejects(compile, { code: `${prefix}_OUTPUT_INVALID` });
      assert.equal(altered, true);
      assert.equal(fs.readFileSync(output, 'utf8'), 'keep existing output');

      action = undefined;
      assert.deepEqual((await compile()).bytecode, expected);
      altered = false;
      action = 'wire';
      await assert.rejects(compile, { code: `${prefix}_REPLY_UTF8_INVALID` });
      assert.equal(altered, true);
      if (kind === 'resident') assert.deepEqual(fs.readFileSync(output), expected);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      try {
        if (target) await target.dispose().catch(error => assert.equal(error.code, 'RCLC_RESIDENT_UNCLEAN_EXIT'));
      } finally {
        if (originalTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = originalTmp;
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  });
}
