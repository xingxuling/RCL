import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compileReality } from '../src/compiler.mjs';
import { compileRealityToBytecode } from '../src/bytecode.mjs';
import { createPortableAiTarget } from '../src/portable-ai-target.mjs';
import { createPortableScientificTarget } from '../src/portable-scientific-target.mjs';

const linux = process.platform === 'linux' && process.arch === 'x64';
const enabled = linux || process.platform === 'win32';
const targets = [
  ['AI', createPortableAiTarget, 'RCL_AI_NATIVE_UTF8_INVALID', 'RCL_AI_BACKPRESSURE'],
  ['scientific', createPortableScientificTarget, 'RCL_SCIENCE_NATIVE_UTF8_INVALID', 'RCL_SCIENCE_BACKPRESSURE'],
];

for (const [name, createTarget, encodingError, backpressure] of targets) {
  test(`${name} validates the bytes of the native VM receipt before publication`, { skip: !enabled }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-app-receipt-'));
    const source = 'reality Receipt { facet value : Number = 49 facet label : Text = "�" }';
    const root = compileReality(source).programRoot;
    const artifact = path.join(directory, 'program.rbc');
    const replacement = Buffer.from('�');
    let target;
    let injected = false;
    try {
      fs.writeFileSync(artifact, compileRealityToBytecode(source));
      target = await createTarget({ host: linux ? 'linux' : 'windows' });
      const ledgerLength = target.controllerLedger().length;
      const spawn = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
        const child = spawn.call(this, command, args, options);
        if (injected || !/^rclvm(?:\.exe)?$/iu.test(path.basename(command)) || args.length !== 1) return child;
        const stdout = Buffer.from(child.stdout);
        const index = stdout.indexOf(replacement);
        if (index === -1) return child;
        const corrupt = Buffer.concat([stdout.subarray(0, index), Buffer.from([0x80]), stdout.subarray(index + replacement.length)]);
        child.stdout = typeof child.stdout === 'string' ? corrupt.toString('utf8') : corrupt;
        injected = true;
        return child;
      });
      syncBuiltinESMExports();

      await assert.rejects(() => target.execute(artifact, root), { code: encodingError });
      assert.equal(injected, true);
      assert.equal(target.controllerLedger().length, ledgerLength);
      assert.equal((await target.execute(artifact, root)).result.state.label, '�');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      try { await target?.dispose(); }
      finally { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });

  test(`${name} executes the submitted artifact if its public path changes during dispatch`, { skip: !enabled }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-app-receipt-'));
    const source = 'reality InputSnapshot { facet value : Number = 49 }';
    const root = compileReality(source).programRoot;
    const artifact = path.join(directory, 'program.rbc');
    const original = compileRealityToBytecode(source);
    const changed = compileRealityToBytecode(source.replace('49', '9'));
    let target;
    let dispatched;
    try {
      fs.writeFileSync(artifact, original);
      target = await createTarget({ host: linux ? 'linux' : 'windows' });
      const spawn = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
        if (!dispatched && /^rclvm(?:\.exe)?$/iu.test(path.basename(command)) && args.length === 1) {
          dispatched = args[0];
          assert.deepEqual(fs.readFileSync(dispatched), original);
          fs.writeFileSync(artifact, changed);
        }
        return spawn.call(this, command, args, options);
      });
      syncBuiltinESMExports();

      assert.equal((await target.execute(artifact, root)).result.state.value, 49);
      assert.ok(dispatched);
      assert.notEqual(dispatched, artifact);
      assert.equal(fs.existsSync(path.dirname(dispatched)), false);
      assert.deepEqual(fs.readFileSync(artifact), changed);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      try { await target?.dispose(); }
      finally { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });

  test(`${name} cleans its generated source and bytecode after successful and failed measurement`, { skip: !enabled }, async t => {
    const target = await createTarget({ host: linux ? 'linux' : 'windows' });
    const measure = target.infer ?? target.analyse;
    const used = [];
    let corrupt = false;
    try {
      const spawn = childProcess.spawnSync;
      t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
        const child = spawn.call(this, command, args, options);
        if (args.length === 1 && /^rclvm(?:\.exe)?$/iu.test(path.basename(command)) && args[0].endsWith('.rcl.rbc')) {
          used.push(args[0]);
          if (corrupt) child.stdout = Buffer.from([0x80]);
        }
        return child;
      });
      syncBuiltinESMExports();

      assert.deepEqual((await measure([1, 2])).samples, [1, 2]);
      corrupt = true;
      await assert.rejects(() => measure([1, 2]), { code: encodingError });
      assert.equal(used.length, 2);
      for (const artifact of used) assert.equal(fs.existsSync(path.dirname(artifact)), false);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await target.dispose();
    }
  });

  test(`${name} serializes reset and preserves the active controller after a failed replacement`, { skip: !enabled }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-app-receipt-'));
    const source = 'reality Reset { facet value : Number = 49 }';
    const root = compileReality(source).programRoot;
    const artifact = path.join(directory, 'program.rbc');
    let target;
    try {
      fs.writeFileSync(artifact, compileRealityToBytecode(source));
      target = await createTarget({ host: linux ? 'linux' : 'windows' });
      const reset = target.reset();
      await assert.rejects(() => target.execute(artifact, root), { code: backpressure });
      await assert.rejects(() => target.reset(), { code: backpressure });
      const completed = await reset;
      assert.notEqual(completed.before.native.processId, completed.after.native.processId);
      const running = target.snapshotController();
      const ledger = target.controllerLedger();
      completed.before.stateRoot = '0'.repeat(64);
      completed.after.stateRoot = '0'.repeat(64);
      assert.deepEqual(target.controllerLedger(), ledger);

      const spawn = childProcess.spawn;
      const failedStart = t.mock.method(childProcess, 'spawn', function (command, args, options) {
        if (/^rclvmd(?:\.exe)?$/iu.test(path.basename(command))) command = path.join(directory, 'missing-controller');
        return spawn.call(this, command, args, options);
      });
      syncBuiltinESMExports();
      try { await assert.rejects(() => target.reset(), /ENOENT/u); }
      finally {
        failedStart.mock.restore();
        syncBuiltinESMExports();
      }

      assert.deepEqual(target.snapshotController(), running);
      assert.deepEqual(target.controllerLedger(), ledger);
      assert.equal((await target.execute(artifact, root)).result.state.value, 49);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      try { await target?.dispose(); }
      finally { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });
}
