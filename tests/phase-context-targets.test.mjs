import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPhaseContextTarget} from '../src/phase-context-targets.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
const source='reality PhaseControl {\n  facet value : Number = 49\n}\n';
const linuxHost=process.platform==='linux'&&process.arch==='x64';
for(const environment of ['simulation-runtime','automation-runtime'])test(environment+' owns permission, result binding and rejection state in native RCL',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-phase-test-'));let target;
  try{
    target=await createPhaseContextTarget(environment,{host:linuxHost?'linux':'windows'});const file=path.join(directory,'kernel.rcl'),artifact=file+'.rbc',root=compileReality(source).programRoot;
    if(linuxHost)assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);
    fs.writeFileSync(file,source);target.compile(file,artifact);const first=await target.execute(artifact,root);assert.equal(first.result.state.value,49);
    assert.equal(first.controllerTrace.snapshot.native.sourceBound,true);assert.equal(first.controllerTrace.completion.status,'realized');
    if(environment==='simulation-runtime')assert.equal(first.controllerTrace.entry.transition.afterRoot,first.controllerTrace.completion.transition.afterRoot);
    const recorded = target.controllerLedger();
    first.controllerTrace.entry.transition.afterRoot = '0'.repeat(64);
    assert.deepEqual(target.controllerLedger(), recorded);
    const checking=target.verifyContextGuard(artifact,root),queued=target.execute(artifact,root);
    const changedSource = source.replace('49', '9');
    const changed = compileRealityToBytecode(changedSource);
    fs.writeFileSync(artifact, changed);
    const later = target.execute(artifact, compileReality(changedSource).programRoot);
    const guard=await checking;assert.equal(guard.sourceAuthorityDenied,true);assert.equal(guard.stateRoot,first.result.stateRoot);
    const original = await queued;
    const updated = await later;
    assert.equal(original.result.state.value, 49);
    assert.equal(updated.result.state.value, 9);
    assert.equal(original.controllerTrace.ledgerRange.start, guard.guardRange.end);
    assert.equal(updated.controllerTrace.ledgerRange.start, original.controllerTrace.ledgerRange.end);
    assert.deepEqual(fs.readFileSync(artifact), changed);
    if(environment==='simulation-runtime')assert.equal(guard.timeReversalRejected,true);
    const before=target.snapshotController().state;
    await assert.rejects(target.execute(artifact,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);
    if(environment==='simulation-runtime')assert.deepEqual(target.snapshotController().state,before);
    else{assert.equal(target.snapshotController().state['pipeline.active'],false);assert.equal(target.snapshotController().state['pipeline.failed'],before['pipeline.failed']+1);}
    const accepted=target.execute(artifact,compileReality(changedSource).programRoot),closing=target.dispose();
    assert.equal(target.dispose(),closing);
    await assert.rejects(()=>target.execute(artifact,root),/RCL_PHASE_CLOSED/u);
    assert.equal((await accepted).result.state.value,9);
    await closing;
    assert.throws(()=>process.kill(target.binding.controller.processId,0),{code:'ESRCH'});
  }finally{
    await target?.dispose();const resolved=path.resolve(directory);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith('rcl-phase-test-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  }
});
