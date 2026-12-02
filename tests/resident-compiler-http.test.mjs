import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createResidentCompilerHttpTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';

const linuxHost=process.platform==='linux'&&process.arch==='x64';

test('authenticated HTTP worker self-compiles dynamic generations, owns native execution and recovers after rejection',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const target=await createResidentCompilerHttpTarget({host:linuxHost?'linux':'windows'});
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-http-compiler-test-'));
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost){
      fs.writeFileSync(source,readSelfHostedCompilerSource());
      assert.equal(target.binding.compiler.platform,'linux');
      assert.equal(target.binding.vm.path,'native/linux/rclvm');
      assert.match(target.binding.vm.sourceRoot,/^[0-9a-f]{64}$/u);
    }
    const active=target.compile(seed,source,path.join(directory,'c1.rbc'));await assert.rejects(()=>target.compile(seed,source),/RCLC_HTTP_BACKPRESSURE/u);
    const first=await active;assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    const second=await target.compile(path.join(directory,'c1.rbc'),source);assert.deepEqual(second.bytecode,first.bytecode);assert.equal(second.nativeCompilerTrace.nativePid,first.nativeCompilerTrace.nativePid);assert.equal(second.nativeCompilerTrace.instance,first.nativeCompilerTrace.instance);
    const denied=await target.verifyUnauthorizedRejection();assert.equal(denied.status,403);
    const file=path.join(directory,'case.rcl'),text='reality HttpCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);
    const seedCopy = path.join(directory, 'seed.rbc');
    fs.copyFileSync(seed, seedCopy);
    for (const output of [file, seedCopy]) {
      await assert.rejects(() => target.compile(seedCopy, file, output), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    }
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(fs.readFileSync(seedCopy), fs.readFileSync(seed));
    const artifact=file+'.rbc',compiled=await target.compile(seed,file,artifact);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));
    const executed=await target.execute(artifact,compileReality(text).programRoot);assert.equal(executed.result.state.value,11);assert.equal(executed.nativeExecutionTrace.status,0);
    const staged=executed.nativeExecutionTrace.args[0],workspace=path.dirname(path.dirname(staged));
    assert.equal(fs.existsSync(path.dirname(staged)),false);
    assert.deepEqual(fs.readdirSync(workspace),[]);
    await assert.rejects(()=>target.execute(artifact,'0'.repeat(64)),{code:'RCLC_HTTP_REQUEST_FAILED'});
    fs.writeFileSync(file,Buffer.from([0xc0,0x80]));
    await assert.rejects(()=>target.compile(seed,file,artifact),/RCLC_HTTP_SOURCE_UTF8/u);
    assert.deepEqual(fs.readFileSync(artifact),compiled.bytecode);
    fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(seed,file),/RCL_SEMANTIC_ASSERT/u);
    fs.writeFileSync(file,text);assert.deepEqual((await target.compile(seed,file)).bytecode,compiled.bytecode);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(()=>target.compile(corrupt,file),/RCL_NATIVE_TRUNCATED/u);
    assert.deepEqual(fs.readdirSync(workspace),[]);
    const accepted=target.compile(seed,file),closing=target.dispose();
    assert.equal(target.dispose(),closing);
    await assert.rejects(()=>target.compile(seed,file),/RCLC_HTTP_CLOSED/u);
    assert.deepEqual((await accepted).bytecode,compiled.bytecode);
    const exit=await closing;
    assert.equal(exit.code,0);
    assert.equal(exit.compilerExit.code,0);
    assert.equal(exit.compilerExit.pid,target.binding.compiler.pid);
  }finally{
    try{await target.dispose();}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});
