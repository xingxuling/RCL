import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {createColdCompilerHttpTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';

const linuxHost=process.platform==='linux'&&process.arch==='x64';

test('cold HTTP compiler uses actual supplied generations and closes every worker on success and failure',{
  skip:!linuxHost&&process.platform!=='win32',
},async t=>{
  const target=await createColdCompilerHttpTarget({host:linuxHost?'linux':'windows'}),invocations=[];
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-cold-compiler-test-'));
  const ended=r=>{
    const c=r.coldInvocation;invocations.push(c);
    assert.equal(c.exitObservedBeforeResult,true);
    assert.equal(c.exit.pid,c.service.serverPid);assert.equal(c.exit.code,0);assert.equal(c.exit.signal,null);
    assert.equal(c.exit.compilerExit.pid,c.service.compiler.pid);assert.equal(c.exit.compilerExit.code,0);assert.equal(c.exit.compilerExit.signal,null);
    assert.deepEqual(c.service.compiler.binary,target.binding.compiler);
    assert.deepEqual(c.service.vm,target.binding.vm);
    if(linuxHost){
      assert.equal(c.service.compiler.platform,'linux');
      assert.deepEqual(c.service.compiler.sourceBindings,target.binding.compilerSourceBindings);
    }
    for(const pid of [c.exit.pid,c.exit.compilerExit.pid])assert.throws(()=>process.kill(pid,0),e=>e.code==='ESRCH');
  };
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost)fs.writeFileSync(source,readSelfHostedCompilerSource());
    const pending=target.compile(seed,source,path.join(directory,'c1.rbc'));
    await assert.rejects(()=>target.compile(seed,source),/RCLC_COLD_BACKPRESSURE/u);
    const first=await pending;ended(first);assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    const next=await target.compile(path.join(directory,'c1.rbc'),source);ended(next);assert.deepEqual(next.bytecode,first.bytecode);
    assert.notEqual(first.coldInvocation.service.serverPid,next.coldInvocation.service.serverPid);
    assert.notEqual(first.nativeCompilerTrace.nativePid,next.nativeCompilerTrace.nativePid);
    const denied=await target.verifyUnauthorizedRejection();ended(denied);assert.equal(denied.unauthorized.status,403);
    const file=path.join(directory,'case.rcl'),text='reality ColdCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);
    await assert.rejects(() => target.compile(seed, file, file), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    if (linuxHost) {
      const vm = path.resolve(target.binding.vm.path);
      const vmOutput = path.join(directory, 'vm-output.rbc');
      fs.linkSync(vm, vmOutput);
      await assert.rejects(target.compile(seed, file, vmOutput), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      assert.equal(fs.statSync(vmOutput).ino, fs.statSync(vm).ino);

      await t.test('protects a compiler hard link created while the cold worker shuts down', async t => {
        const destination = path.join(directory, 'shutdown-compiler-alias.rbc');
        const spawn = childProcess.spawn;
        const fetchResponse = globalThis.fetch;
        let executable, original;
        t.mock.method(childProcess, 'spawn', (command, args, options) => {
          if (path.basename(command) === 'rclcd') executable = command;
          return spawn(command, args, options);
        });
        syncBuiltinESMExports();
        t.mock.method(globalThis, 'fetch', (url, options) => {
          if (String(url).endsWith('/shutdown')) {
            original = fs.readFileSync(executable);
            fs.linkSync(executable, destination);
          }
          return fetchResponse(url, options);
        });
        try {
          await assert.rejects(target.compile(seed, file, destination), error => {
            assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
            ended(error);
            assert.equal(error.httpTrace.status, 200);
            assert.equal(error.nativeCompilerTrace.nativePid, error.coldInvocation.exit.compilerExit.pid);
            return true;
          });
          assert.equal(fs.existsSync(executable), false);
          assert.deepEqual(fs.readFileSync(destination), original);
          for (const name of fs.readdirSync('/proc/self/fd')) {
            try {
              assert.notEqual(fs.readlinkSync('/proc/self/fd/' + name), executable + ' (deleted)');
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
      });

      await t.test('keeps compilation and shutdown evidence when cold input cleanup fails', async t => {
        const previousTmp = process.env.TMPDIR;
        const remove = fs.rmSync;
        const input = path.join(directory, 'cleanup-source.rcl');
        const output = path.join(directory, 'cleanup-output.rbc');
        fs.writeFileSync(output, 'existing output');
        try {
          process.env.TMPDIR = directory;
          t.mock.method(fs, 'rmSync', (file, options) => {
            if (typeof file === 'string' && path.dirname(file) === directory
              && path.basename(file).startsWith('rcl-cold-compiler-input-')) {
              throw Object.assign(new Error('controlled cold input cleanup failure'), { code: 'EIO', path: file });
            }
            return remove(file, options);
          });
          for (const [sourceText, code, status] of [
            ['realty Invalid {}', 'RCLC_COMPILER_FAILURE', 'error'],
            [text, 'EIO', 'ok'],
          ]) {
            fs.writeFileSync(input, sourceText);
            await assert.rejects(target.compile(seed, input, output), error => {
              assert.equal(error.code, code);
              ended(error);
              const receipt = error.nativeCompilerTrace ?? error.httpTrace.reply.nativeCompilerTrace;
              assert.equal(receipt.metrics.status, status);
              assert.equal(receipt.metrics.pid, error.coldInvocation.exit.compilerExit.pid);
              if (status === 'error') assert.equal(error.cleanupError.code, 'EIO');
              return true;
            });
            assert.equal(fs.readFileSync(output, 'utf8'), 'existing output');
          }
        } finally {
          t.mock.restoreAll();
          if (previousTmp === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = previousTmp;
        }
      });
    }
    const artifact=file+'.rbc',pendingCompile=target.compile(seed,file,artifact);
    fs.writeFileSync(file,'realty Invalid {}');
    const compiled=await pendingCompile;ended(compiled);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));
    const runInput=path.join(directory,'run-input.rbc');fs.copyFileSync(artifact,runInput);
    const pendingRun=target.execute(runInput,compileReality(text).programRoot);
    fs.writeFileSync(runInput,'RCLB');
    const run=await pendingRun;ended(run);assert.equal(run.result.state.value,11);
    await assert.rejects(()=>target.compile(seed,file,artifact),e=>{ended(e);return /RCL_SEMANTIC_ASSERT/u.test(e.message);});
    assert.deepEqual(fs.readFileSync(artifact),compiled.bytecode);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');fs.writeFileSync(file,text);
    await assert.rejects(()=>target.compile(corrupt,file),e=>{ended(e);return /RCL_NATIVE_TRUNCATED/u.test(e.message);});
    const missingOutput = path.join(directory, 'uncreated', 'output.rbc');
    await assert.rejects(target.compile(seed, file, missingOutput), error => {
      assert.equal(error.code, 'ENOENT');
      ended(error);
      assert.equal(error.httpTrace.status, 200);
      assert.equal(error.nativeCompilerTrace.metrics.status, 'ok');
      assert.equal(error.nativeCompilerTrace.nativePid, error.coldInvocation.exit.compilerExit.pid);
      return true;
    });
    assert.equal(fs.existsSync(missingOutput), false);
    const pendingRecovery=target.compile(seed,file),closing=target.dispose();
    assert.equal(target.dispose(),closing);
    await assert.rejects(()=>target.compile(seed,file),/RCLC_COLD_CLOSED/u);
    const recovered=await pendingRecovery;ended(recovered);assert.deepEqual(recovered.bytecode,compiled.bytecode);
    await closing;
    assert.equal(new Set(invocations.map(c=>c.id)).size,invocations.length);
    assert.equal(new Set(invocations.map(c=>c.service.compiler.token)).size,invocations.length);
  }finally{
    try{await target.dispose();}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});
