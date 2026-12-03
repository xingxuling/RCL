import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReplicatedCompilerTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('two actual HTTP/native peers self-compile, agree on execution and fail closed before peer recovery',{
  skip:!linuxHost&&process.platform!=='win32',
},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-replica-test-'));
  const previousTmp=process.env.TMPDIR;
  if(linuxHost)process.env.TMPDIR=directory;
  let target;
  function checkRequestCleanup(){
    if(!linuxHost)return;
    const scopes=fs.readdirSync(directory).filter(name=>name.startsWith('rcl-replica-compiler-'));
    assert.equal(scopes.length,1);
    assert.deepEqual(fs.readdirSync(path.join(directory,scopes[0])),[]);
  }
  try{
    target=await createReplicatedCompilerTarget({host:linuxHost?'linux':'windows'});
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost)fs.writeFileSync(source,readSelfHostedCompilerSource());
    const pending=target.compile(seed,source,path.join(directory,'c1.rbc'));await assert.rejects(()=>target.compile(seed,source),/RCLC_REPLICA_BACKPRESSURE/u);
    const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(seed));assert.deepEqual(first.replicaTrace.peers.map(p=>p.artifactHash),[sha(first.bytecode),sha(first.bytecode)]);
    const second=await target.compile(path.join(directory,'c1.rbc'),source);assert.deepEqual(second.bytecode,first.bytecode);
    const file=path.join(directory,'case.rcl'),text='reality ReplicaCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);
    await assert.rejects(() => target.compile(seed, file, file), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    if (linuxHost) {
      const vm = path.resolve(target.binding.peers[0].vm.path);
      const vmOutput = path.join(directory, 'vm-output.rbc');
      fs.linkSync(vm, vmOutput);
      await assert.rejects(target.compile(seed, file, vmOutput), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      assert.equal(fs.statSync(vmOutput).ino, fs.statSync(vm).ino);
      const native = target.binding.peers[0].compiler;
      const executable = fs.readlinkSync('/proc/' + native.pid + '/exe');
      const executableAlias = path.join(directory, 'rclcd-alias');
      fs.linkSync(executable, executableAlias);
      for (const output of [executable, executableAlias]) {
        await assert.rejects(target.compile(seed, file, output), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      }
      assert.equal(fs.statSync(executableAlias).ino, fs.statSync(executable).ino);
      assert.equal(sha(fs.readFileSync(executable)), native.binary.sha256);
    }
    const artifact=file+'.rbc',compiled=await target.compile(seed,file,artifact);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));const run=await target.execute(artifact,compileReality(text).programRoot);assert.equal(run.result.state.value,11);assert.deepEqual(run.replicaTrace.peers[0].result,run.replicaTrace.peers[1].result);
    const originalPid = compiled.replicaTrace.peers[0].nativeCompilerTrace.nativePid;
    compiled.replicaTrace.peers[0].binding.compiler.pid = -1;
    assert.equal(target.binding.peers[0].compiler.pid, originalPid);
    compiled.replicaTrace.peers[0].binding.compiler.pid = originalPid;
    target.binding.peers[0].compiler.pid = -2;
    try {
      const checked = await target.compile(seed, file);
      assert.equal(checked.replicaTrace.peers[0].binding.compiler.pid, originalPid);
      assert.equal(checked.replicaTrace.peers[0].nativeCompilerTrace.nativePid, originalPid);
    } finally { target.binding.peers[0].compiler.pid = originalPid; }
    const unavailableOutput = path.join(directory, 'uncreated', 'output.rbc');
    await assert.rejects(target.compile(seed, file, unavailableOutput), error => {
      assert.equal(error.code, 'ENOENT');
      const trace = error.replicaTrace;
      assert.equal(trace.quorum, 2);
      assert.deepEqual(trace.peers.map(peer => peer.status), ['OK', 'OK']);
      assert.deepEqual(trace.peers.map(peer => peer.artifactHash), [sha(compiled.bytecode), sha(compiled.bytecode)]);
      assert.notEqual(trace.peers[0].nativeCompilerTrace.nativePid, trace.peers[1].nativeCompilerTrace.nativePid);
      return true;
    });
    assert.equal(fs.existsSync(unavailableOutput), false);
    if (linuxHost) await t.test('keeps both replica receipts when request cleanup fails', async t => {
      const input = path.join(directory, 'cleanup-source.rcl');
      const output = path.join(directory, 'cleanup-output.rbc');
      const remove = fs.rmSync;
      const failedDirectories = [];
      fs.writeFileSync(output, 'existing output');
      try {
        t.mock.method(fs, 'rmSync', (candidate, options) => {
          if (typeof candidate === 'string' && candidate.startsWith(directory + path.sep)
            && path.basename(candidate).startsWith('request-')
            && path.basename(path.dirname(candidate)).startsWith('rcl-replica-compiler-')) {
            failedDirectories.push(candidate);
            throw Object.assign(new Error('controlled replica request cleanup failure'), { code: 'EIO', path: candidate });
          }
          return remove(candidate, options);
        });
        for (const [sourceText, code, status] of [
          ['realty Invalid {}', 'RCLC_COMPILER_FAILURE', 'error'],
          [text, 'EIO', 'ok'],
        ]) {
          fs.writeFileSync(input, sourceText);
          await assert.rejects(target.compile(seed, input, output), error => {
            assert.equal(error.code, code);
            assert.deepEqual(error.replicaTrace.peers.map(peer => peer.nativeCompilerTrace.metrics.status), [status, status]);
            if (status === 'error') assert.equal(error.cleanupError.code, 'EIO');
            return true;
          });
          assert.equal(fs.readFileSync(output, 'utf8'), 'existing output');
        }
        await assert.rejects(target.execute(artifact, compileReality(text).programRoot), error => {
          assert.equal(error.code, 'EIO');
          assert.deepEqual(error.replicaTrace.peers.map(peer => peer.result.state.value), [11, 11]);
          assert.deepEqual(error.replicaTrace.peers.map(peer => peer.nativeExecutionTrace.status), [0, 0]);
          return true;
        });
      } finally {
        t.mock.restoreAll();
        for (const failed of failedDirectories) remove(failed, { recursive: true, force: true });
      }
    });
    checkRequestCleanup();
    fs.writeFileSync(file,Buffer.from([0xc0,0x80]));
    await assert.rejects(()=>target.compile(seed,file,artifact),/RCLC_HTTP_SOURCE_UTF8/u);
    assert.deepEqual(fs.readFileSync(artifact),compiled.bytecode);
    fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(seed,file),/RCL_SEMANTIC_ASSERT/u);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(()=>target.compile(corrupt,source),/RCL_NATIVE_TRUNCATED/u);
    const recovery=await target.verifyPeerRecovery(seed,source);assert.equal(recovery.artifactPublished,false);assert.deepEqual(recovery.partialFailure.replicaTrace.peers.map(p=>p.status),['OK','ERROR']);assert.equal(recovery.exit.code,0);assert.equal(recovery.exit.compilerExit.code,0);
    checkRequestCleanup();
    assert.notEqual(recovery.lost.compiler.token,recovery.replacement.compiler.token);
    if(linuxHost){
      assert.equal(recovery.replacement.compiler.platform,'linux');
      assert.equal(recovery.replacement.vm.sourceRoot,target.binding.peers[0].vm.sourceRoot);
      const executable = fs.readlinkSync('/proc/' + recovery.replacement.compiler.pid + '/exe');
      await assert.rejects(target.compile(seed, source, executable), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      assert.equal(sha(fs.readFileSync(executable)), recovery.replacement.compiler.binary.sha256);
    }
    const replacementPid = recovery.replacement.compiler.pid;
    recovery.replacement.compiler.pid = -3;
    try {
      const recovered=await target.compile(seed,source);assert.deepEqual(recovered.bytecode,first.bytecode);
      assert.equal(recovered.replicaTrace.peers[1].binding.compiler.pid, replacementPid);
      assert.equal(recovered.replicaTrace.peers[1].nativeCompilerTrace.nativePid, replacementPid);
    } finally { recovery.replacement.compiler.pid = replacementPid; }
    const ended=await target.dispose();for(const exit of [...ended,recovery.exit]){assert.equal(exit.code,0);assert.equal(exit.compilerExit.code,0);assert.throws(()=>process.kill(exit.pid,0),e=>e.code==='ESRCH');assert.throws(()=>process.kill(exit.compilerExit.pid,0),e=>e.code==='ESRCH');}
    fs.mkdirSync('output/replica-selfhost-probe',{recursive:true});fs.writeFileSync('output/replica-selfhost-probe/report.json',JSON.stringify({status:'PASS_REPLICA_FULL_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,runtime:{environment:'distributed-runtime',compiler:target.binding.peers[0].compiler.binary,vm:target.binding.peers[0].vm},generation:{outputHash:sha(first.bytecode),replicaTrace:first.replicaTrace},recovery,ended},null,2)+'\n');
  }finally{
    try{await target?.dispose();}
    finally{
      if(linuxHost){
        if(previousTmp===undefined)delete process.env.TMPDIR;
        else process.env.TMPDIR=previousTmp;
      }
      fs.rmSync(directory,{recursive:true,force:true});
    }
  }
});
