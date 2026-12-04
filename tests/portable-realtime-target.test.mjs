import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createPortableRealtimeTarget} from '../src/portable-realtime-target.mjs';
import {createRealtimeCompilerTarget} from '../src/realtime-compiler-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';
const realtimeTargets = [['portable', createPortableRealtimeTarget], ['complete compiler', createRealtimeCompilerTarget]];

async function verifyExecutableBinding(t, createTarget) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
  const source = 'reality TimedBinding { facet value : Number = 5 }';
  const artifact = path.join(directory, 'program.rbc');
  const root = compileReality(source).programRoot;
  let target;
  try {
    fs.writeFileSync(artifact, compileRealityToBytecode(source));
    target = await createTarget({ host: linuxHost ? 'linux' : 'windows' });
    const binding = (target.binding.runtimeOwner ?? target.binding).binary;
    const digest = binding.sha256;
    const binary = path.resolve(import.meta.dirname, '..', binding.path);
    const changed = Buffer.from('changed VM executable');
    const readFileSync = fs.readFileSync;
    const spawn = childProcess.spawn;
    for (const phase of ['before dispatch', 'after exit']) {
      await t.test(phase, async subtest => {
        let dispatched = false;
        let exited = false;
        const completed = target.snapshotController().state['job.completed'];
        subtest.mock.method(fs, 'readFileSync', function (file, ...options) {
          if (file === binary) {
            if (phase === 'before dispatch') return changed;
            if (exited) throw Object.assign(new Error('VM executable disappeared'), { code: 'ENOENT' });
          }
          return readFileSync.call(this, file, ...options);
        });
        subtest.mock.method(childProcess, 'spawn', function (command, args, options) {
          const child = spawn.call(this, command, args, options);
          if (command === binary) {
            dispatched = true;
            child.once('close', () => { exited = true; });
          }
          return child;
        });
        if (phase === 'before dispatch') binding.sha256 = createHash('sha256').update(changed).digest('hex');
        syncBuiltinESMExports();
        try {
          await assert.rejects(target.execute(artifact, root), error => {
            assert.equal(error.code, 'RCL_REALTIME_NATIVE_BINARY_BINDING');
            const trace = error.realtimeFailure.nativeTrace;
            if (phase === 'before dispatch') {
              assert.equal(trace ?? null, null);
              assert.equal(dispatched, false);
            } else {
              assert.equal(trace.exitObserved, true);
              assert.equal(trace.code, 0);
              assert.equal(error.cause.code, 'ENOENT');
            }
            return true;
          });
          assert.equal(target.snapshotController().state['job.active'], false);
          assert.equal(target.snapshotController().state['job.completed'], completed);
        } finally {
          binding.sha256 = digest;
          subtest.mock.restoreAll();
          syncBuiltinESMExports();
        }
        assert.equal((await target.execute(artifact, root)).result.state.value, 5);
      });
    }
  } finally {
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
}

for (const [name, createTarget] of realtimeTargets) {
  test(`${name} real-time VM binds the executable before dispatch and after exit`, { skip: !linuxHost && process.platform !== 'win32' }, t => verifyExecutableBinding(t, createTarget));

  test(`${name} real-time VM preserves exit evidence for invalid results`, { skip: !linuxHost && process.platform !== 'win32' }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
    const source = 'reality TimedRejectedReceipt { facet value : Number = 5 }';
    const artifact = path.join(directory, 'program.rbc');
    const root = compileReality(source).programRoot;
    let target;
    try {
      fs.writeFileSync(artifact, compileRealityToBytecode(source));
      target = await createTarget({ host: linuxHost ? 'linux' : 'windows' });
      const binding = (target.binding.runtimeOwner ?? target.binding).binary;
      const binary = path.resolve(import.meta.dirname, '..', binding.path);
      const spawn = childProcess.spawn;
      for (const [code, corrupt] of [
        ['RCL_REALTIME_NATIVE_OUTPUT', () => null],
        ['RCL_NATIVE_STATE_ROOT_MISMATCH', payload => ({ ...payload, stateRoot: '0'.repeat(64) })],
      ]) {
        await t.test(code, async subtest => {
          const completed = target.snapshotController().state['job.completed'];
          subtest.mock.method(childProcess, 'spawn', function (command, args, options) {
            const child = spawn.call(this, command, args, options);
            if (command !== binary) return child;
            const chunks = [];
            const push = child.stdout.push;
            child.stdout.push = function (chunk, encoding) {
              if (chunk !== null) {
                chunks.push(chunk);
                return true;
              }
              const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              push.call(this, Buffer.from(JSON.stringify(corrupt(payload))));
              return push.call(this, chunk, encoding);
            };
            return child;
          });
          syncBuiltinESMExports();
          try {
            await assert.rejects(target.execute(artifact, root), error => {
              assert.equal(error.code, code);
              const trace = error.realtimeFailure.nativeTrace;
              assert.equal(trace.exitObserved, true);
              assert.equal(trace.code, 0);
              assert.match(trace.stdoutHash, /^[0-9a-f]{64}$/u);
              return true;
            });
            assert.equal(target.snapshotController().state['job.active'], false);
            assert.equal(target.snapshotController().state['job.completed'], completed);
          } finally {
            subtest.mock.restoreAll();
            syncBuiltinESMExports();
          }
          assert.equal((await target.execute(artifact, root)).result.state.value, 5);
        });
      }
    } finally {
      try { await target?.dispose(); }
      finally { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });

  test(`${name} real-time VM keeps staging until a spawn failure closes`, { skip: !linuxHost && process.platform !== 'win32' }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
    const source = 'reality TimedSpawnFailure { facet value : Number = 5 }';
    const artifact = path.join(directory, 'program.rbc');
    const missing = path.join(directory, 'missing-vm');
    const root = compileReality(source).programRoot;
    let target;
    let staged;
    let stagedAtClose;
    try {
      fs.writeFileSync(artifact, compileRealityToBytecode(source));
      target = await createTarget({ host: linuxHost ? 'linux' : 'windows' });
      const binding = (target.binding.runtimeOwner ?? target.binding).binary;
      const binary = path.resolve(import.meta.dirname, '..', binding.path);
      const spawn = childProcess.spawn;
      t.mock.method(childProcess, 'spawn', function (command, args, options) {
        if (command !== binary) return spawn.call(this, command, args, options);
        staged = args[0];
        const child = spawn.call(this, missing, args, options);
        child.once('close', () => { stagedAtClose = fs.existsSync(staged); });
        return child;
      });
      syncBuiltinESMExports();
      const completed = target.snapshotController().state['job.completed'];
      await assert.rejects(target.execute(artifact, root), error => {
        assert.equal(error.code, 'ENOENT');
        const trace = error.realtimeFailure.nativeTrace;
        assert.equal(trace.closeObserved, true);
        assert.equal(trace.exitObserved, false);
        assert.notEqual(trace.code, 0);
        assert.equal(trace.processPid, undefined);
        return true;
      });
      assert.equal(stagedAtClose, true);
      assert.equal(fs.existsSync(staged), false);
      assert.equal(target.snapshotController().state['job.active'], false);
      assert.equal(target.snapshotController().state['job.completed'], completed);
      t.mock.restoreAll();
      syncBuiltinESMExports();
      assert.equal((await target.execute(artifact, root)).result.state.value, 5);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      try { await target?.dispose(); }
      finally { fs.rmSync(directory, { recursive: true, force: true }); }
    }
  });

  test(`${name} real-time VM rejects a malformed byte where a valid replacement character is expected`, { skip: !linuxHost && process.platform !== 'win32' }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
    const source = 'reality TimedReceipt { facet text : Text = "�" }';
    const artifact = path.join(directory, 'program.rbc');
    const root = compileReality(source).programRoot;
    let target;
    try {
      fs.writeFileSync(artifact, compileRealityToBytecode(source));
      target = await createTarget({ host: linuxHost ? 'linux' : 'windows' });
      assert.equal((await target.execute(artifact, root)).result.state.text, '�');

      const spawn = childProcess.spawn;
      const replacement = Buffer.from('�');
      let injected = false;
      t.mock.method(childProcess, 'spawn', function (command, args, options) {
        const child = spawn.call(this, command, args, options);
        if (!/^rclvm(?:\.exe)?$/iu.test(path.basename(command)) || args.length !== 1) return child;
        const push = child.stdout.push;
        child.stdout.push = function (chunk, encoding) {
          const index = Buffer.isBuffer(chunk) ? chunk.indexOf(replacement) : -1;
          if (!injected && index !== -1) {
            chunk = Buffer.concat([chunk.subarray(0, index), Buffer.from([0x80]), chunk.subarray(index + replacement.length)]);
            injected = true;
          }
          return push.call(this, chunk, encoding);
        };
        return child;
      });
      syncBuiltinESMExports();
      await assert.rejects(() => target.execute(artifact, root), { code: 'RCL_REALTIME_NATIVE_UTF8_INVALID' });
      assert.equal(injected, true);
      assert.equal(target.snapshotController().state['job.active'], false);
      assert.equal((await target.execute(artifact, root)).result.state.text, '�');
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await target?.dispose();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('portable real-time VM runs the captured artifact when its original file changes at dispatch', { skip: !linuxHost && process.platform !== 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
  const source = 'reality TimedSnapshot { facet value : Number = 7 * 7 }';
  const artifact = path.join(directory, 'program.rbc');
  const before = compileRealityToBytecode(source);
  const changed = compileRealityToBytecode(source.replace('7 * 7', '3 * 3'));
  let target;
  let snapshot;
  try {
    fs.writeFileSync(artifact, before);
    target = await createPortableRealtimeTarget({ host: linuxHost ? 'linux' : 'windows' });
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', function (command, args, options) {
      if (/^rclvm(?:\.exe)?$/iu.test(path.basename(command)) && args.length === 1) {
        snapshot = args[0];
        fs.writeFileSync(artifact, changed);
      }
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    const executed = await target.execute(artifact, compileReality(source).programRoot);
    assert.equal(executed.result.state.value, 49);
    assert.deepEqual(fs.readFileSync(artifact), changed);
    assert.ok(snapshot);
    assert.notEqual(snapshot, artifact);
    assert.equal(fs.existsSync(snapshot), false);
    assert.equal(fs.existsSync(path.dirname(snapshot)), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('portable real-time VM preserves execution evidence when its controller disconnects', { skip: !linuxHost && process.platform !== 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
  const source = 'reality TimedOwnerDisconnect { facet value : Number = 40 }';
  const artifact = path.join(directory, 'program.rbc');
  const root = compileReality(source).programRoot;
  const spawn = childProcess.spawn;
  let target;
  try {
    fs.writeFileSync(artifact, compileRealityToBytecode(source));
    t.mock.method(childProcess, 'spawn', function (command, args, options) {
      const child = spawn.call(this, command, args, options);
      if (!/^rclvmd(?:\.exe)?$/iu.test(path.basename(command))) return child;
      const write = child.stdin.write;
      child.stdin.write = function (frame, ...args) {
        if (typeof frame === 'string' && frame.startsWith('STEP 1 publish ')) {
          assert.equal(child.kill('SIGKILL'), true);
          return false;
        }
        return write.call(this, frame, ...args);
      };
      return child;
    });
    syncBuiltinESMExports();
    target = await createPortableRealtimeTarget({ host: linuxHost ? 'linux' : 'windows' });
    await assert.rejects(target.execute(artifact, root), error => {
      assert.equal(error.code, 'RCL_SESSION_NATIVE_CLOSED');
      const failure = error.realtimeFailure;
      assert.equal(failure.nativeTrace.exitObserved, true);
      assert.equal(failure.nativeTrace.code, 0);
      assert.equal(failure.settlement, undefined);
      assert.equal(failure.settlementError.code, 'RCL_SESSION_NATIVE_CLOSED');
      assert.equal(failure.snapshot.native.peerStatus, 'CLOSED');
      assert.equal(failure.snapshot.state['job.active'], true);
      assert.equal(failure.snapshot.state['job.completed'], 0);
      return true;
    });
    const ledger = target.controllerLedger();
    assert.deepEqual(ledger.map(item => item.command.rule), ['admit', 'publish', 'fail']);
    assert.deepEqual(ledger.slice(1).map(item => item.error.code), ['RCL_SESSION_NATIVE_CLOSED', 'RCL_SESSION_NATIVE_CLOSED']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('portable real-time VM keeps submitted bytecode through a delayed release', { skip: !linuxHost && process.platform !== 'win32' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-test-'));
  const source = 'reality TimedRelease { facet value : Number = 49 }';
  const replacement = source.replace('49', '9');
  const artifact = path.join(directory, 'program.rbc');
  const submitted = compileRealityToBytecode(source);
  const changed = compileRealityToBytecode(replacement);
  const root = compileReality(source).programRoot;
  let target;
  try {
    fs.writeFileSync(artifact, submitted);
    target = await createPortableRealtimeTarget({ host: linuxHost ? 'linux' : 'windows' });
    const queued = target.execute(artifact, root, { notBeforeMs: 25 });
    fs.writeFileSync(artifact, changed);
    const executed = await queued;
    assert.equal(executed.result.state.value, 49);
    assert.equal(executed.realtimeTrace.artifactHash, createHash('sha256').update(submitted).digest('hex'));
    assert.deepEqual(fs.readFileSync(artifact), changed);

    const latest = target.execute(artifact, compileReality(replacement).programRoot, { notBeforeMs: 25 });
    fs.unlinkSync(artifact);
    assert.equal((await latest).result.state.value, 9);
    assert.equal(fs.existsSync(artifact), false);
  } finally {
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('real monotonic release, child deadlines/cancellation, source-owned publication and recovery',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-realtime-test-'));let target;
  try{
    target=await createPortableRealtimeTarget({host:linuxHost?'linux':'windows'});const source='reality TimedResult {\n facet value : Number = 7 * 7\n}\n',file=path.join(directory,'source.rcl'),artifact=file+'.rbc';fs.writeFileSync(file,source);
    const compilation=await target.compile(file,artifact);assert.ok(compilation.bytecode.equals(compileRealityToBytecode(source)));const root=compileReality(source).programRoot;
    if(linuxHost){assert.equal(compilation.realtimeCompileTrace.owner,'RCL_COMPILER_RBC_LINUX_NATIVE');assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
    const first=await target.execute(artifact,root);assert.equal(first.result.state.value,49);assert.equal(first.realtimeTrace.nativeTrace.exitObserved,true);
    const spinFile=new URL('../examples/runtime-hosts/realtime-spin-control.rcl',import.meta.url),spin=path.join(directory,'spin.rbc'),spinText=fs.readFileSync(spinFile,'utf8');
    await target.compile(fileURLToPath(spinFile),spin);const controls=await target.verifyRuntimeControl(artifact,root,spin,compileReality(spinText).programRoot);
    assert.equal(controls.status,'PASS');assert.equal(controls.stateRoot,first.result.stateRoot);assert.equal(controls.timeout.nativeTrace.stopReason,'RCL_REALTIME_DEADLINE_EXPIRED');
    assert.equal(controls.cancelled.nativeTrace.stopReason,'RCL_REALTIME_CANCELLED');assert.ok(controls.heartbeat.length>0);
    if(linuxHost){for(const trace of [controls.timeout.nativeTrace,controls.cancelled.nativeTrace]){assert.equal(trace.signal,'SIGTERM');assert.throws(()=>process.kill(trace.processPid,0),{code:'ESRCH'});}}
    await assert.rejects(target.execute(artifact,root,{notBeforeMs:60_000,deadlineMs:30,signal:AbortSignal.timeout(2000)}),error=>{
      assert.equal(error.code,'RCL_REALTIME_NOT_RELEASED_OR_EXPIRED');
      assert.equal(error.realtimeFailure.nativeTrace,undefined);
      return true;
    });
    await assert.rejects(target.execute(artifact,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);assert.equal(target.snapshotController().state['job.active'],false);
    assert.equal((await target.execute(artifact,root)).result.stateRoot,first.result.stateRoot);
    const largeText='🧪中国😀𐐷'.repeat(30_000),largeSource=`reality TimedUnicode { facet text : Text = "${largeText}" }`;
    const largeArtifact=path.join(directory,'unicode.rbc');fs.writeFileSync(largeArtifact,compileRealityToBytecode(largeSource));
    const unicode=await target.execute(largeArtifact,compileReality(largeSource).programRoot,{deadlineMs:8000});
    assert.equal(unicode.result.state.text,largeText);
    assert.equal(unicode.result.stateRootVerified,true);
    const waiting=target.execute(artifact,root,{notBeforeMs:1000});const rejected=assert.rejects(waiting,/RCL_REALTIME_CANCELLED/u);await target.dispose();target=null;await rejected;
  }finally{
    await target?.dispose();assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('rcl-realtime-test-'));
    fs.rmSync(directory,{recursive:true,force:true});
  }
});
