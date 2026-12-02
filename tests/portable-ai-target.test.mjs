import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPortableAiTarget} from '../src/portable-ai-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('real trained native MLP, exact forward inputs, immutable model data and denied predictor authority',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-ai-test-'));let target;
  try{target=await createPortableAiTarget({host:linuxHost?'linux':'windows'});const source='reality NativeAiSample { facet value : Number = 49 }',file=path.join(directory,'p.rcl'),artifact=file+'.rbc';fs.writeFileSync(file,source);const compiled=await target.compile(file,artifact);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(source));
    if(linuxHost){assert.equal(compiled.aiCompileTrace.owner,'RCL_COMPILER_RBC_LINUX_NATIVE');assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
    const root = compileReality(source).programRoot;
    await assert.rejects(() => target.execute(path.join(directory, 'missing.rbc'), root), { code: 'ENOENT' });
    const execution=await target.execute(artifact,root);assert.equal(execution.result.state.value,49);assert.equal(execution.aiTrace.snapshot.state['result.authority_granted'],false);
    assert.equal(target.binding.training.result.state['evaluation.xor_accuracy'],1);assert.equal(target.binding.training.result.state['evaluation.majority_accuracy'],1);
    const positive=await target.infer([0,1]),negative=await target.infer([0,0]);assert.ok(positive.result.state['inference.output'][0]>.5);assert.ok(negative.result.state['inference.output'][0]<.5);
    const input = [-0, 1];
    const pending = target.infer(input);
    input[1] = 0;
    const snapshot = await pending;
    assert.deepEqual(snapshot.samples, [-0, 1]);
    assert.deepEqual(snapshot.result.state['inference.output'], positive.result.state['inference.output']);
    const maximum=await target.infer(Array.from({length:256},(_,i)=>i%2));assert.equal(maximum.samples.length,256);assert.equal(maximum.authorityGranted,false);
    // Public evidence copies cannot mutate the model actually used by inference.
    target.binding.training.model[1][4][1][0]=999;assert.deepEqual((await target.infer([0,1])).result.state['inference.output'],positive.result.state['inference.output']);
    const controls=await target.verifyRuntimeControl(artifact,root);assert.equal(controls.status,'PASS');assert.equal(controls.authorityDenied.snapshot.state['result.authority_granted'],false);assert.equal(controls.authorityDenied.snapshot.state['request.active'],false);assert.notEqual(controls.reset.before.native.processId,controls.reset.after.native.processId);
    await assert.rejects(target.infer([]),/MEASUREMENT_SIZE/u);await assert.rejects(target.infer([Infinity]),/MEASUREMENT_RANGE/u);
  }finally{await target?.dispose();assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('rcl-ai-test-'));fs.rmSync(directory,{recursive:true,force:true});}
});
