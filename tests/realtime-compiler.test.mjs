import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {performance} from 'node:perf_hooks';
import {createRealtimeCompilerTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('actual supplied complete compiler obeys native RCL soft scheduling, deadline/abort exits and healthy recovery',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const target=await createRealtimeCompilerTarget({host:linuxHost?'linux':'windows'});
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-realtime-compiler-test-'));
  try{
    const compiler=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost){fs.writeFileSync(source,readSelfHostedCompilerSource());assert.match(target.binding.runtimeOwner.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
    const aliasSource = path.join(directory, 'output-alias.rcl');
    const privateSeed = path.join(directory, 'compiler-input.rbc');
    const aliasSeed = path.join(directory, 'compiler-input-alias.rbc');
    const aliasText = 'reality AliasGuard { facet value : Number = 1 }';
    fs.writeFileSync(aliasSource, aliasText);
    fs.copyFileSync(compiler, privateSeed);
    fs.linkSync(privateSeed, aliasSeed);
    const ledgerLength = target.controllerLedger().length;
    await assert.rejects(() => target.compile(compiler, aliasSource, aliasSource), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    await assert.rejects(() => target.compile(privateSeed, aliasSource, aliasSeed), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(target.controllerLedger().length, ledgerLength);
    assert.equal(fs.readFileSync(aliasSource, 'utf8'), aliasText);
    assert.deepEqual(fs.readFileSync(aliasSeed), fs.readFileSync(compiler));
    assert.deepEqual(fs.readFileSync(privateSeed), fs.readFileSync(compiler));
    if (linuxHost) {
      const vmBinding = target.binding.runtimeOwner.binary;
      const vmPath = vmBinding.path;
      const vm = path.resolve(vmPath);
      const vmOutputAlias = path.join(directory, 'vm-output.rbc');
      fs.linkSync(vm, vmOutputAlias);
      vmBinding.path = 'incorrect-vm-path';
      try {
        await assert.rejects(target.compile(compiler, aliasSource, vmOutputAlias), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
        assert.equal(target.controllerLedger().length, ledgerLength);
        assert.equal(sha(fs.readFileSync(vmOutputAlias)), vmBinding.sha256);
      } finally { vmBinding.path = vmPath; }

      const delayedVmOutput = path.join(directory, 'queued-vm-output.rbc');
      const beforeVmAlias = target.snapshotController().state;
      const pendingVmAlias = target.compile(compiler, aliasSource, delayedVmOutput, { notBeforeMs: 35 });
      fs.linkSync(vm, delayedVmOutput);
      await assert.rejects(pendingVmAlias, error => {
        assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
        assert.equal(error.realtimeFailure.filePublished, false);
        assert.equal(error.realtimeFailure.settlement.status, 'realized');
        assert.equal(error.realtimeFailure.snapshot.state['job.completed'], beforeVmAlias['job.completed']);
        return true;
      });
      assert.equal(sha(fs.readFileSync(delayedVmOutput)), vmBinding.sha256);
      assert.equal(sha(fs.readFileSync(vm)), vmBinding.sha256);
    }
    const lateAlias = path.join(directory, 'queued-output.rbc');
    const beforeAlias = target.snapshotController().state;
    const pendingAlias = target.compile(compiler, aliasSource, lateAlias, { notBeforeMs: 35 });
    fs.linkSync(aliasSource, lateAlias);
    await assert.rejects(pendingAlias, error => {
      assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
      const failure = error.realtimeFailure;
      assert.equal(failure.nativeTrace.exitObserved, true);
      assert.equal(failure.completion, null);
      assert.equal(failure.settlement.status, 'realized');
      assert.equal(failure.snapshot.state['job.active'], false);
      assert.equal(failure.snapshot.state['job.completed'], beforeAlias['job.completed']);
      assert.equal(failure.snapshot.state['job.failed'], beforeAlias['job.failed'] + 1);
      return true;
    });
    assert.equal(fs.readFileSync(aliasSource, 'utf8'), aliasText);
    assert.equal(fs.readFileSync(lateAlias, 'utf8'), aliasText);
    const unavailableDirectory = path.join(directory, 'not-yet-created');
    const unavailableOutput = path.join(unavailableDirectory, 'result.rbc');
    const beforeStaging = target.snapshotController().state;
    await assert.rejects(target.compile(compiler, aliasSource, unavailableOutput), error => {
      assert.equal(error.code, 'ENOENT');
      const failure = error.realtimeFailure;
      assert.equal(failure.nativeTrace.exitObserved, true);
      assert.equal(failure.completion, null);
      assert.equal(failure.settlement.status, 'realized');
      assert.equal(failure.snapshot.state['job.active'], false);
      assert.equal(failure.snapshot.state['job.completed'], beforeStaging['job.completed']);
      assert.equal(failure.snapshot.state['job.failed'], beforeStaging['job.failed'] + 1);
      return true;
    });
    assert.equal(fs.existsSync(unavailableDirectory), false);
    fs.mkdirSync(unavailableDirectory);
    const stagedRecovery = await target.compile(compiler, aliasSource, unavailableOutput);
    assert.equal(stagedRecovery.realtimeTrace.completion.status, 'realized');
    assert.deepEqual(fs.readFileSync(unavailableOutput), compileRealityToBytecode(aliasText));
    assert.deepEqual(fs.readdirSync(unavailableDirectory), ['result.rbc']);
    const directoryOutput = path.join(directory, 'existing-output-directory');
    fs.mkdirSync(directoryOutput);
    fs.writeFileSync(path.join(directoryOutput, 'existing.txt'), 'retain this directory');
    const beforeDirectory = target.snapshotController().state;
    await assert.rejects(target.compile(compiler, aliasSource, directoryOutput), error => {
      assert.equal(error.code, 'EISDIR');
      const failure = error.realtimeFailure;
      assert.equal(failure.nativeTrace.exitObserved, true);
      assert.equal(failure.completion, null);
      assert.equal(failure.settlement.status, 'realized');
      assert.equal(failure.snapshot.state['job.completed'], beforeDirectory['job.completed']);
      assert.equal(failure.snapshot.state['job.failed'], beforeDirectory['job.failed'] + 1);
      return true;
    });
    assert.deepEqual(fs.readdirSync(directoryOutput), ['existing.txt']);
    assert.equal(fs.readFileSync(path.join(directoryOutput, 'existing.txt'), 'utf8'), 'retain this directory');
    assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
    const out=path.join(directory,'c1.rbc');const pending=target.compile(compiler,source,out,{notBeforeMs:20});await assert.rejects(()=>target.compile(compiler,source),/RCLC_REALTIME_BACKPRESSURE/u);const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(compiler));assert.ok(first.realtimeTrace.timerCount>0);assert.equal(first.nativeTrace.exitObserved,true);assert.equal(first.nativeTrace.code,0);assert.equal(first.compilerTrace.metrics.executedInstructions,linuxHost?114464901:101897504);assert.equal(first.realtimeTrace.entry.status,'realized');assert.equal(first.realtimeTrace.completion.status,'realized');
    if (linuxHost) {
      const executableAlias = path.join(directory, 'timed-compiler-output.rbc');
      fs.linkSync(first.nativeTrace.command, executableAlias);
      await assert.rejects(target.compile(compiler, aliasSource, executableAlias), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      assert.equal(sha(fs.readFileSync(executableAlias)), target.binding.compiler.binary.sha256);
    }
    const file=path.join(directory,'case.rcl'),text='reality TimedCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);const compilePending=target.compile(out,file,file+'.rbc');fs.writeFileSync(out,Buffer.from('RCLB'));fs.writeFileSync(file,'realty Changed {}');const compiled=await compilePending;assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));fs.writeFileSync(out,first.bytecode);fs.writeFileSync(file,text);const executePending=target.execute(file+'.rbc',compileReality(text).programRoot);fs.writeFileSync(file+'.rbc',Buffer.from('RCLB'));const executed=await executePending;assert.equal(executed.result.state.value,11);assert.equal(executed.nativeTrace.exitObserved,true);fs.writeFileSync(file+'.rbc',compiled.bytecode);
    const denied=path.join(directory,'denied.rbc');let timeout,cancelled,requestedAt;const heartbeat=[];const pulse=setInterval(()=>heartbeat.push(performance.now()),5);try{await assert.rejects(()=>target.compile(compiler,source,out,{notBeforeMs:0,deadlineMs:500}),error=>{assert.equal(error.code,'RCL_REALTIME_DEADLINE_EXPIRED');timeout=error.realtimeFailure;return true;});}finally{clearInterval(pulse);}assert.ok(heartbeat.length>0);assert.equal(timeout.nativeTrace.exitObserved,true);assert.equal(timeout.nativeTrace.stopSignalSent,true);assert.ok(timeout.nativeTrace.frameSentAt);assert.ok(timeout.nativeTrace.stopRequestedAt>=timeout.deadline);assert.equal(timeout.settlement.status,'realized');assert.equal(timeout.snapshot.state['job.active'],false);assert.equal(timeout.snapshot.state['job.completed'],timeout.before.state['job.completed']);assert.deepEqual(fs.readFileSync(out),first.bytecode);
    const cancellation=new AbortController(),abort=setTimeout(()=>{requestedAt=performance.now();cancellation.abort();},300);try{await assert.rejects(()=>target.compile(compiler,source,denied,{notBeforeMs:0,deadlineMs:50000,signal:cancellation.signal}),error=>{assert.equal(error.code,'RCL_REALTIME_CANCELLED');cancelled=error.realtimeFailure;return true;});}finally{clearTimeout(abort);}assert.ok(cancelled.nativeTrace.frameSentAt);assert.equal(cancelled.nativeTrace.exitObserved,true);assert.equal(cancelled.nativeTrace.stopSignalSent,true);assert.ok(cancelled.nativeTrace.stopRequestedAt>=requestedAt);assert.equal(cancelled.snapshot.state['job.completed'],cancelled.before.state['job.completed']);assert.equal(cancelled.snapshot.state['job.active'],false);assert.equal(fs.existsSync(denied),false);
    const expired=error=>{assert.equal(error.code,'RCL_REALTIME_NOT_RELEASED_OR_EXPIRED');assert.equal(error.realtimeFailure.nativeCalled,false);assert.equal(error.realtimeFailure.nativeTrace,null);return true;};
    await assert.rejects(()=>target.compile(compiler,source,denied,{notBeforeMs:0,deadlineMs:-1}),expired);
    await assert.rejects(()=>target.compile(compiler,source,denied,{notBeforeMs:60_000,deadlineMs:30,signal:AbortSignal.timeout(2000)}),expired);
    const pausing=target.pause();await assert.rejects(()=>target.compile(compiler,source,denied),/RCLC_REALTIME_BACKPRESSURE/u);await pausing;
    const paused=target.snapshotController();const rejected=error=>{assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal(error.realtimeFailure.nativeCalled,false);assert.equal(error.realtimeFailure.nativeTrace,null);return true;};await assert.rejects(()=>target.compile(compiler,source,denied),rejected);await assert.rejects(()=>target.execute(file+'.rbc',compileReality(text).programRoot),rejected);assert.equal(target.snapshotController().stateRoot,paused.stateRoot);await target.resume();
    fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(compiler,file,denied),error=>{assert.equal(error.realtimeFailure.nativeTrace.code,0);assert.equal(error.realtimeFailure.settlement.status,'realized');return /RCL_SEMANTIC_ASSERT/u.test(error.message);});fs.writeFileSync(file,text);await assert.rejects(()=>target.execute(file+'.rbc','0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);assert.equal(target.snapshotController().state['job.active'],false);
    const recovered=await target.compile(compiler,source);assert.deepEqual(recovered.bytecode,first.bytecode);assert.notEqual(recovered.nativeTrace.processPid,timeout.nativeTrace.processPid);assert.notEqual(recovered.nativeTrace.processPid,cancelled.nativeTrace.processPid);const replay=await target.execute(file+'.rbc',compileReality(text).programRoot);assert.deepEqual(replay.result,executed.result);
    const largeText='🧪中国😀𐐷'.repeat(30_000),largeSource=`reality TimedUnicode { facet text : Text = "${largeText}" }`;
    const largeArtifact=path.join(directory,'unicode.rbc');fs.writeFileSync(largeArtifact,compileRealityToBytecode(largeSource));
    const unicode=await target.execute(largeArtifact,compileReality(largeSource).programRoot,{deadlineMs:8000});
    assert.equal(unicode.result.state.text,largeText);
    assert.equal(unicode.result.stateRootVerified,true);
    const waiting=target.compile(compiler,source,denied,{notBeforeMs:1000});
    const stopped=assert.rejects(waiting,{code:'RCL_REALTIME_CANCELLED'}),closing=target.dispose();
    assert.equal(target.dispose(),closing);
    const ended=await closing;await stopped;assert.equal(ended.controller.terminationObserved,true);
    if(linuxHost){for(const trace of [timeout.nativeTrace,cancelled.nativeTrace]){assert.equal(trace.signal,'SIGTERM');assert.throws(()=>process.kill(trace.processPid,0),{code:'ESRCH'});}assert.equal(fs.existsSync(recovered.nativeTrace.command),false);}
    fs.mkdirSync('output/realtime-selfhost-probe',{recursive:true});fs.writeFileSync('output/realtime-selfhost-probe/report.json',JSON.stringify({status:'PASS_REALTIME_FULL_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,runtime:{environment:'realtime-runtime',compiler:target.binding.compiler.binary,vm:{...target.binding.runtimeOwner.binary,bytes:fs.statSync(target.binding.runtimeOwner.binary.path).size}},generation:{outputHash:sha(first.bytecode),trace:first.realtimeTrace,compilerTrace:first.compilerTrace},timeout,cancelled,heartbeat,requestedAt,ended},null,2)+'\n');
  }finally{
    try{await target.dispose();}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});

test('complete realtime compiler settles file publication only after the actual replacement',{
  skip:!linuxHost&&process.platform!=='win32',
}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-realtime-compiler-test-'));
  const compiler = linuxHost ? DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH : path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
  const source = path.join(directory, 'source.rcl');
  const destination = path.join(directory, 'output.rbc');
  const text = 'reality TimedPublication { facet value : Number = 72 }';
  const retained = Buffer.from('previous artifact');
  const spawn = childProcess.spawn;
  let target, onPublicationAuthorization, stopCompletion = false;
  try {
    fs.writeFileSync(source, text);
    fs.writeFileSync(destination, retained);
    t.mock.method(childProcess, 'spawn', function (command, args, options) {
      const child = spawn.call(this, command, args, options);
      if (!/^rclvmd(?:\.exe)?$/iu.test(path.basename(command))) return child;
      const write = child.stdin.write;
      child.stdin.write = function (frame, ...args) {
        if (stopCompletion && typeof frame === 'string' && frame.startsWith('STEP 1 publish ')) {
          assert.equal(child.kill('SIGKILL'), true);
          return false;
        }
        const written = write.call(this, frame, ...args);
        if (typeof frame === 'string' && frame.startsWith('STEP 0 publish ')) onPublicationAuthorization?.();
        return written;
      };
      return child;
    });
    syncBuiltinESMExports();
    target = await createRealtimeCompilerTarget({ host: linuxHost ? 'linux' : 'windows' });

    await t.test('filesystem rejects the final replacement', async subtest => {
      const rename = fs.renameSync;
      const before = target.snapshotController().state;
      subtest.mock.method(fs, 'renameSync', function (from, to) {
        if (to === destination) throw Object.assign(new Error('destination write failed'), { code: 'EIO' });
        return rename.call(this, from, to);
      });
      try {
        await assert.rejects(target.compile(compiler, source, destination), error => {
          assert.equal(error.code, 'EIO');
          const failure = error.realtimeFailure;
          assert.equal(failure.completion, null);
          assert.equal(failure.publicationAuthorization.status, 'projected');
          assert.equal(failure.filePublished, false);
          assert.equal(failure.settlement.status, 'realized');
          assert.equal(failure.snapshot.state['job.completed'], before['job.completed']);
          assert.equal(failure.snapshot.state['job.failed'], before['job.failed'] + 1);
          return true;
        });
      } finally { subtest.mock.restoreAll(); }
      assert.deepEqual(fs.readFileSync(destination), retained);
      assert.deepEqual(fs.readdirSync(directory).sort(), ['output.rbc', 'source.rcl']);
    });

    await t.test('cancellation arrives while publication is being authorized', async () => {
      const cancellation = new AbortController();
      onPublicationAuthorization = () => cancellation.abort();
      const before = target.snapshotController().state;
      try {
        await assert.rejects(target.compile(compiler, source, destination, { signal: cancellation.signal }), error => {
          assert.equal(error.code, 'RCL_REALTIME_CANCELLED');
          const failure = error.realtimeFailure;
          assert.equal(failure.publicationAuthorization.status, 'projected');
          assert.equal(failure.completion, null);
          assert.equal(failure.filePublished, false);
          assert.equal(failure.settlement.status, 'realized');
          assert.equal(failure.snapshot.state['job.completed'], before['job.completed']);
          assert.equal(failure.snapshot.state['job.cancelled'], before['job.cancelled'] + 1);
          return true;
        });
      } finally { onPublicationAuthorization = undefined; }
      assert.equal(cancellation.signal.aborted, true);
      assert.deepEqual(fs.readFileSync(destination), retained);
      assert.deepEqual(fs.readdirSync(directory).sort(), ['output.rbc', 'source.rcl']);
    });

    const compiled = await target.compile(compiler, source, destination);
    const trace = compiled.realtimeTrace;
    assert.equal(trace.publicationAuthorization.status, 'projected');
    assert.equal(trace.publicationAuthorization.transition.afterRoot, trace.completion.afterRoot);
    assert.equal(trace.completion.status, 'realized');
    assert.equal(trace.filePublished, true);
    assert.deepEqual(fs.readFileSync(destination), compileRealityToBytecode(text));
    assert.deepEqual(fs.readdirSync(directory).sort(), ['output.rbc', 'source.rcl']);

    await t.test('relative paths survive a working directory change during authorization', async () => {
      const originalDirectory = process.cwd();
      const otherDirectory = path.join(directory, 'other-directory');
      fs.mkdirSync(otherDirectory);
      const otherOutput = path.join(otherDirectory, 'output.rbc');
      fs.writeFileSync(otherOutput, retained);
      const localCompiler = path.join(directory, 'compiler.rbc');
      fs.copyFileSync(compiler, localCompiler);
      try {
        process.chdir(directory);
        onPublicationAuthorization = () => process.chdir(otherDirectory);
        const result = await target.compile('compiler.rbc', 'source.rcl', 'output.rbc');
        assert.equal(result.realtimeTrace.filePublished, true);
        assert.equal(process.cwd(), fs.realpathSync(otherDirectory));
      } finally {
        onPublicationAuthorization = undefined;
        process.chdir(originalDirectory);
      }
      assert.deepEqual(fs.readFileSync(destination), compileRealityToBytecode(text));
      assert.deepEqual(fs.readFileSync(otherOutput), retained);
      assert.deepEqual(fs.readdirSync(directory).sort(), ['compiler.rbc', 'other-directory', 'output.rbc', 'source.rcl']);
      assert.deepEqual(fs.readdirSync(otherDirectory), ['output.rbc']);
      fs.rmSync(otherDirectory, { recursive: true });
      fs.unlinkSync(localCompiler);
    });

    await t.test('the owner disconnects after the file was replaced', async () => {
      const newText = text.replace('72', '96');
      fs.writeFileSync(source, newText);
      stopCompletion = true;
      await assert.rejects(target.compile(compiler, source, destination), error => {
        assert.equal(error.code, 'RCL_SESSION_NATIVE_CLOSED');
        const failure = error.realtimeFailure;
        assert.equal(failure.publicationAuthorization.status, 'projected');
        assert.equal(failure.filePublished, true);
        assert.equal(failure.completion, null);
        assert.equal(failure.settlement, null);
        assert.equal(failure.settlementError.code, 'RCL_SESSION_NATIVE_CLOSED');
        assert.equal(failure.nativeTrace.exitObserved, true);
        assert.equal(failure.snapshot.native.peerStatus, 'CLOSED');
        assert.equal(failure.snapshot.state['job.active'], true);
        return true;
      });
      const ledger = target.controllerLedger().slice(-3);
      assert.deepEqual(ledger.map(item => item.command.rule), ['admit', 'publish', 'fail']);
      assert.deepEqual(ledger.slice(1).map(item => item.error.code), ['RCL_SESSION_NATIVE_CLOSED', 'RCL_SESSION_NATIVE_CLOSED']);
      assert.deepEqual(fs.readFileSync(destination), compileRealityToBytecode(newText));
      assert.deepEqual(fs.readdirSync(directory).sort(), ['output.rbc', 'source.rcl']);
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
