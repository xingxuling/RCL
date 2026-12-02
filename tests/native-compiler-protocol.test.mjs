import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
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

test('Linux resident compiler cannot use prior bytecode for a receipt with no new output', { skip: process.platform !== 'linux' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-resident-fresh-output-'));
  const input = path.join(directory, 'source.rcl'), output = path.join(directory, 'compiled.rbc');
  const before = 'reality FreshOutput { facet value : Number = 49 }';
  const after = before.replace('49', '17');
  fs.writeFileSync(input, before);
  let previousReceipt, missingOutput = false, scopeObserved = false, work;
  let target;
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = spawn(command, args, options);
    if (path.basename(command) !== 'rclcd') return child;
    work = args[0];
    const write = child.stdin.write;
    child.stdin.write = function (input, ...args) {
      if (missingOutput && typeof input === 'string' && input.startsWith('COMPILE\t')) {
        input = 'COMPILE\t../escape.rbc\tsource.rcl\toutput.rbc\n';
      }
      return write.call(this, input, ...args);
    };
    const push = child.stdout.push;
    child.stdout.push = function (chunk, encoding) {
      if (!missingOutput || !Buffer.isBuffer(chunk)) return push.call(this, chunk, encoding);
      let receipt;
      try { receipt = JSON.parse(chunk.toString('utf8')); }
      catch { return push.call(this, chunk, encoding); }
      if (receipt.code !== 'RCLC_PROTOCOL_SCOPE') return push.call(this, chunk, encoding);
      scopeObserved = true;
      const reported = { ...previousReceipt, request: receipt.request };
      return push.call(this, Buffer.from(JSON.stringify(reported) + '\n'), encoding);
    };
    return child;
  });
  syncBuiltinESMExports();
  try {
    target = await createLinuxResidentCompiler();
    const compile = () => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, input, output);
    const first = await compile();
    previousReceipt = first.compilerTrace.metrics;
    fs.writeFileSync(input, after);
    const occupied = path.join(work, 'output.rbc');
    fs.writeFileSync(occupied, 'existing staged output');
    await assert.rejects(compile, { code: 'EEXIST', path: occupied });
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'existing staged output');
    fs.rmSync(occupied);
    missingOutput = true;
    await assert.rejects(compile, { code: 'RCLC_RESIDENT_OUTPUT_MISSING' });
    assert.equal(scopeObserved, true);
    assert.deepEqual(fs.readFileSync(output), first.bytecode);
    assert.equal(fs.existsSync(path.join(work, 'output.rbc')), false);

    missingOutput = false;
    const recovered = await compile();
    assert.equal(recovered.compilerTrace.request, 3);
    assert.deepEqual(recovered.bytecode, compileRealityToBytecode(after));
    assert.deepEqual(fs.readdirSync(work).filter(name => /\.(?:rbc|rcl)$/u.test(name)), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('timed compiler rejects already-cancelled, expired and non-UTF-8 jobs before dispatch', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const target = await createTimedSequenceCompiler({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-timed-preflight-test-'));
  const source = 'reality TimedPreflight { facet value : Text = "�" }\n';
  const input = path.join(directory, 'source.rcl');
  const absent = path.join(directory, 'absent.rcl');
  const spawn = childProcess.spawn;
  const writeFile = fs.writeFileSync;
  let dispatched = 0, abortDuringStaging, stagedDirectory;
  t.mock.method(childProcess, 'spawn', (executable, args, options) => {
    if (path.basename(executable) === 'rclcd') dispatched += 1;
    return spawn(executable, args, options);
  });
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    const result = writeFile(file, ...args);
    if (abortDuringStaging && typeof file === 'string' && file.endsWith('.rcl') && file !== input) {
      stagedDirectory = path.dirname(file);
      abortDuringStaging.abort();
    }
    return result;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  const seed = DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(() => target.compile(seed, absent, { deadline: performance.now() + 10_000, signal: cancelled.signal }), {
    code: 'RCL_REALTIME_CANCELLED',
  });
  await assert.rejects(() => target.compile(seed, absent, { deadline: performance.now() - 1 }), { code: 'RCL_REALTIME_DEADLINE_EXPIRED' });
  fs.writeFileSync(input, Buffer.concat([Buffer.from(source + '# bytes '), Buffer.from([0x80])]));
  await assert.rejects(() => target.compile(seed, input, { deadline: performance.now() + 10_000 }), {
    code: 'RCLC_TIMED_SOURCE_UTF8', filePath: input,
  });
  fs.writeFileSync(input, source);
  abortDuringStaging = new AbortController();
  await assert.rejects(() => target.compile(seed, input, { deadline: performance.now() + 10_000, signal: abortDuringStaging.signal }), {
    code: 'RCL_REALTIME_CANCELLED',
  });
  assert.ok(stagedDirectory);
  assert.equal(fs.existsSync(stagedDirectory), false);
  assert.equal(dispatched, 0);
  abortDuringStaging = undefined;
  assert.deepEqual((await target.compile(seed, input, { deadline: performance.now() + 10_000 })).bytecode, compileRealityToBytecode(source));
  assert.equal(dispatched, 1);
});

test('timed compiler rechecks the captured executable before and after each native job', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const target = await createTimedSequenceCompiler({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-timed-binary-test-'));
  const input = path.join(directory, 'source.rcl');
  const source = 'reality TimedBinary { facet value : Number = 5 }';
  const expected = compileRealityToBytecode(source);
  fs.writeFileSync(input, source);
  const compile = () => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, input, { deadline: performance.now() + 10_000 });
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const initial = await compile();
  const binary = initial.nativeTrace.command;
  const originalDigest = target.binding.binary.sha256;
  const changed = Buffer.from('changed executable');
  const readFile = fs.readFileSync;
  const spawn = childProcess.spawn;
  let mode, dispatched = 0, exited = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === binary && mode === 'before') return changed;
    if (file === binary && mode === 'after' && exited) throw Object.assign(new Error('fixture executable vanished'), { code: 'ENOENT' });
    return readFile(file, ...args);
  });
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    const child = spawn(file, args, options);
    if (file === binary) {
      dispatched += 1;
      child.once('close', () => { exited = true; });
    }
    return child;
  });
  syncBuiltinESMExports();
  await t.test('refuses a changed binary before launch despite a modified public descriptor', async () => {
    mode = 'before';
    target.binding.binary.sha256 = createHash('sha256').update(changed).digest('hex');
    try {
      await assert.rejects(compile, { code: 'RCLC_TIMED_BINARY_BINDING' });
      assert.equal(dispatched, 0);
    } finally { target.binding.binary.sha256 = originalDigest; }
  });
  await t.test('rejects a successful receipt if the executable cannot be verified after exit', async () => {
    mode = 'after';
    exited = false;
    await assert.rejects(compile, error => {
      assert.equal(error.code, 'RCLC_TIMED_BINARY_BINDING');
      assert.equal(error.cause.code, 'ENOENT');
      assert.equal(error.nativeTrace.exitObserved, true);
      assert.equal(error.nativeTrace.code, 0);
      assert.equal(fs.existsSync(error.nativeTrace.args[0]), false);
      return true;
    });
    assert.equal(exited, true);
  });
  mode = undefined;
  assert.deepEqual((await compile()).bytecode, expected);
});

test('timed compiler validates startup and checks the deadline before sending work', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const target = await createTimedSequenceCompiler({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-timed-ready-test-'));
  const input = path.join(directory, 'source.rcl');
  const missingExecutable = path.join(directory, 'missing-rclcd');
  const source = 'reality TimedReady { facet value : Number = 5 }';
  fs.writeFileSync(input, source);
  const spawn = childProcess.spawn;
  const waitWord = new Int32Array(new SharedArrayBuffer(4));
  let delayedDeadline, receivedLate, failSpawn, stagedAtClose, sentFrames = 0;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command === target.executablePath && failSpawn) {
      const child = spawn(missingExecutable, args, options);
      child.once('close', () => { stagedAtClose = fs.existsSync(args[0]); });
      return child;
    }
    const child = spawn(command, args, options);
    if (command !== target.executablePath) return child;
    const push = child.stdout.push;
    child.stdout.push = function (chunk, encoding) {
      if (delayedDeadline && Buffer.isBuffer(chunk) && chunk.toString('utf8').startsWith('{"status":"ready"')) {
        Atomics.wait(waitWord, 0, 0, Math.max(0, delayedDeadline - performance.now()) + 30);
        receivedLate = performance.now() > delayedDeadline;
      }
      return push.call(this, chunk, encoding);
    };
    const write = child.stdin.write;
    child.stdin.write = function (frame, ...args) {
      if (typeof frame === 'string' && frame.startsWith('COMPILE\t')) sentFrames += 1;
      return write.call(this, frame, ...args);
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  const seed = DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH;
  await t.test('ready arrives after the deadline before the timer can run', async () => {
    delayedDeadline = performance.now() + 1000;
    await assert.rejects(target.compile(seed, input, { deadline: delayedDeadline }), error => {
      assert.equal(error.code, 'RCL_REALTIME_DEADLINE_EXPIRED');
      assert.equal(receivedLate, true);
      assert.equal(error.nativeTrace.frameSentAt, null);
      assert.equal(error.nativeTrace.exitObserved, true);
      assert.equal(error.nativeTrace.stopSignalSent, true);
      assert.equal(fs.existsSync(error.nativeTrace.args[0]), false);
      return true;
    });
    assert.equal(sentFrames, 0);
  });
  await t.test('the public protocol descriptor cannot change the wire protocol', async () => {
    delayedDeadline = undefined;
    const protocol = target.binding.protocol;
    target.binding.protocol = 'changed caller descriptor';
    try {
      const result = await target.compile(seed, input, { deadline: performance.now() + 10_000 });
      assert.equal(JSON.parse(result.nativeTrace.readyReply).protocol, protocol);
      assert.deepEqual(result.bytecode, compileRealityToBytecode(source));
    } finally { target.binding.protocol = protocol; }
  });
  await t.test('a spawn failure has closure evidence without an observed exit', async () => {
    failSpawn = true;
    try {
      await assert.rejects(target.compile(seed, input, { deadline: performance.now() + 10_000 }), error => {
        assert.equal(error.code, 'ENOENT');
        assert.equal(error.path, missingExecutable);
        const trace = error.nativeTrace;
        assert.equal(trace.closeObserved, true);
        assert.equal(trace.exitObserved, false);
        assert.equal(trace.frameSentAt, null);
        assert.equal(trace.stopRequestedAt, null);
        assert.equal(trace.processPid, undefined);
        assert.equal(fs.existsSync(trace.args[0]), false);
        return true;
      });
      assert.equal(stagedAtClose, true);
    } finally { failSpawn = false; }
    const recovered = await target.compile(seed, input, { deadline: performance.now() + 10_000 });
    assert.equal(recovered.nativeTrace.exitObserved, true);
    assert.deepEqual(recovered.bytecode, compileRealityToBytecode(source));
  });
});

test('timed compiler rejects malformed success metrics and preserves the received evidence', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const target = await createTimedSequenceCompiler({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-timed-metrics-test-'));
  const input = path.join(directory, 'source.rcl');
  const source = 'reality TimedMetrics { facet value : Number = 5 }';
  fs.writeFileSync(input, source);
  const compile = () => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, input, { deadline: performance.now() + 10_000 });
  const spawn = childProcess.spawn;
  let metric, replacement, injected;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = spawn(command, args, options);
    if (path.basename(command) !== 'rclcd') return child;
    const push = child.stdout.push;
    child.stdout.push = function (chunk, encoding) {
      if (!metric || !Buffer.isBuffer(chunk)) return push.call(this, chunk, encoding);
      let receipt;
      try { receipt = JSON.parse(chunk.toString('utf8')); }
      catch { return push.call(this, chunk, encoding); }
      if (receipt.status !== 'ok') return push.call(this, chunk, encoding);
      injected = true;
      return push.call(this, Buffer.from(JSON.stringify({ ...receipt, [metric]: replacement }) + '\n'), encoding);
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });
  for (const [field, value] of [
    ['executedInstructions', '10'], ['executedInstructions', 300_000_001], ['instance', 1.25], ['status', 'partial'],
  ]) {
    await t.test(`rejects ${field} set to ${JSON.stringify(value)}`, async () => {
      metric = field;
      replacement = value;
      injected = false;
      await assert.rejects(compile, error => {
        assert.equal(error.code, 'RCLC_TIMED_METRICS_BINDING');
        assert.equal(error.compilerTrace.metrics[field], value);
        assert.equal(error.nativeTrace.exitObserved, true);
        assert.equal(error.nativeTrace.code, 0);
        assert.equal(fs.existsSync(error.nativeTrace.args[0]), false);
        return true;
      });
      assert.equal(injected, true);
    });
  }
  metric = undefined;
  assert.deepEqual((await compile()).bytecode, compileRealityToBytecode(source));
});
