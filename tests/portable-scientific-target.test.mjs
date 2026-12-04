import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPortableScientificTarget} from '../src/portable-scientific-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';

test('observer exit rejects pending and subsequent requests with the same terminal error', { skip: !linuxHost }, async () => {
  const target = await createPortableScientificTarget({ host: 'linux' });
  const observer = target.binding.observer.processPid;
  try {
    process.kill(observer, 'SIGSTOP');
    const pending = target.analyse([1, 2, 4]);
    process.kill(observer, 'SIGKILL');
    let firstError;
    await assert.rejects(pending, error => {
      firstError = error;
      return error.code === 'RCL_SCIENCE_OBSERVER_EXIT';
    });
    await assert.rejects(() => target.analyse([1, 2, 4]), error => error !== firstError && error.code === firstError.code);
    const exit = await target.dispose();
    assert.equal(exit.processPid, observer);
    assert.equal(exit.exitObserved, true);
    assert.equal(exit.signal, 'SIGKILL');
  } finally {
    await target.dispose();
  }
});

test('actual native statistics, independent NumPy/SciPy, large-offset accuracy and source-owned mismatch rejection',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-scientific-test-'));let target;
  try{target=await createPortableScientificTarget({host:linuxHost?'linux':'windows'});const file=path.join(dir,'p.rcl'),source='reality ScientificSample { facet value : Number = 49 }',artifact=file+'.rbc';fs.writeFileSync(file,source);
    const compiled=await target.compile(file,artifact);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(source));const sourceRoot=compileReality(source).programRoot;
    if(linuxHost){assert.equal(compiled.scientificCompileTrace.owner,'RCL_COMPILER_RBC_LINUX_NATIVE');assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
    await assert.rejects(() => target.execute(path.join(dir, 'missing.rbc'), sourceRoot), { code: 'ENOENT' });
    const result=await target.execute(artifact,sourceRoot);assert.equal(result.result.state.value,49);assert.equal(result.scientificTrace.analysis.independent.processPid,target.binding.observer.processPid);
    const large=await target.analyse(Array.from({length:8},(_,i)=>1e12+i*.125));assert.equal(large.result.state['result.variance'],.08203125);assert.equal(large.maxError,0);
    const arbitrary=await target.analyse([1,2,4,8]);assert.equal(arbitrary.result.state['result.mean'],3.75);assert.equal(arbitrary.result.state['result.variance'],7.1875);assert.equal(arbitrary.result.state['result.slope'],2.3);
    const input = [-0, 1];
    const pending = target.analyse(input);
    input[1] = 100;
    const signedZero = await pending;
    assert.deepEqual(signedZero.samples, [-0, 1]);
    assert.ok(Object.is(signedZero.samples[0],-0));
    assert.equal(signedZero.independent.vectorHash,signedZero.vectorHash);
    assert.equal(signedZero.result.state['result.mean'],.5);
    assert.equal(signedZero.maxError,0);
    signedZero.independent.result.mean = 99;
    assert.equal(target.observerRecords().at(-1).result.mean, .5);
    const maximum=await target.analyse(Array.from({length:256},(_,i)=>i%7));assert.ok(maximum.maxError<=1e-9);assert.equal(maximum.result.state['result.count'],256);
    const controls=await target.verifyRuntimeControl(artifact,sourceRoot);assert.equal(controls.status,'PASS');assert.equal(controls.mismatch.code,'RCL_AUTHORITY_DENIED');assert.equal(controls.mismatch.snapshot.state['experiment.active'],false);
    assert.notEqual(controls.reset.before.native.processId,controls.reset.after.native.processId);await assert.rejects(target.analyse([]),/MEASUREMENT_SIZE/u);await assert.rejects(target.analyse([NaN]),/MEASUREMENT_RANGE/u);
    const exit=await target.dispose();assert.equal(exit.exitObserved,true);assert.equal(exit.code,0);assert.equal(exit.processPid,target.binding.observer.processPid);target=null;
  }finally{await target?.dispose();assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('rcl-scientific-test-'));fs.rmSync(dir,{recursive:true,force:true});}
});
