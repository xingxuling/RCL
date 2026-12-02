import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinuxResidentCompiler,createResidentSequenceCompiler} from '../src/index.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';

const linuxHost=process.platform==='linux';
test('resident native compiler reuses its C ABI instance, self-compiles and recovers after rejected requests',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const compiler=await (linuxHost?createLinuxResidentCompiler():createResidentSequenceCompiler());
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-resident-test-'));
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost)fs.writeFileSync(source,readSelfHostedCompilerSource());
    const first=await compiler.compile(seed,source,path.join(directory,'c1.rbc'));assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    assert.deepEqual(JSON.parse(first.compilerTrace.replyLine),first.compilerTrace.metrics);
    assert.equal(JSON.parse(compiler.binding.readyReply).pid,first.compilerTrace.nativePid);
    const second=await compiler.compile(path.join(directory,'c1.rbc'),source);assert.deepEqual(second.bytecode,first.bytecode);assert.equal(second.compilerTrace.instance,first.compilerTrace.instance);assert.equal(second.compilerTrace.nativePid,first.compilerTrace.nativePid);
    const file=path.join(directory,'input.rcl'),text='reality ResidentArithmetic { facet value : Number = 9 + 2 facet label : Text = "😀" }';fs.writeFileSync(file,text);
    const active=compiler.compile(seed,file);await assert.rejects(()=>compiler.compile(seed,file),/RCLC_RESIDENT_BACKPRESSURE/u);assert.deepEqual((await active).bytecode,compileRealityToBytecode(text));
    const broken=path.join(directory,'broken.rcl');fs.writeFileSync(broken,'realty Invalid { facet value : Number = 1 }');await assert.rejects(()=>compiler.compile(seed,broken),/RCL_SEMANTIC_ASSERT/u);
    const scope=await compiler.verifyScopeRejection();assert.equal(scope.code,'RCLC_PROTOCOL_SCOPE');assert.equal(scope.pid,first.compilerTrace.nativePid);
    assert.equal(scope.token,compiler.binding.token);assert.equal(scope.request,second.compilerTrace.request+3);assert.equal(scope.instance,second.compilerTrace.instance);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(()=>compiler.compile(corrupt,file),/RCL_NATIVE_TRUNCATED/u);
    assert.deepEqual((await compiler.compile(seed,file)).bytecode,compileRealityToBytecode(text));
  }finally{
    try{const exit=await compiler.dispose();assert.equal(exit.code,0);assert.equal(exit.signal,null);}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});
