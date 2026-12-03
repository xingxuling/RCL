import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPhaseCompilerTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
for(const environment of ['automation-runtime','simulation-runtime'])test('native RCL '+environment+' owns full compilation, denied dispatch and failure settlement',{skip:process.platform!=='win32'&&!linuxHost},async t=>{
  const target=await createPhaseCompilerTarget(environment,linuxHost?{host:'linux'}:undefined);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-phase-compiler-test-'));
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'current-compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost){
      fs.writeFileSync(source,readSelfHostedCompilerSource());
      assert.match(target.binding.controller.daemonSourceRoot,/^[0-9a-f]{64}$/u);
      assert.equal(target.binding.graph.stages[0].compiler.platform,'linux');
      assert.equal(target.binding.graph.stages[1].vm.path,'native/linux/rclvm');
    }
    const aliasSource = path.join(directory, 'output-alias.rcl');
    const privateSeed = path.join(directory, 'compiler-input.rbc');
    const aliasSeed = path.join(directory, 'compiler-input-alias.rbc');
    const aliasText = 'reality AliasGuard { facet value : Number = 1 }';
    fs.writeFileSync(aliasSource, aliasText);
    fs.copyFileSync(seed, privateSeed);
    fs.linkSync(privateSeed, aliasSeed);
    const ledgerLength = target.controllerLedger().length;
    await assert.rejects(() => target.compile(seed, aliasSource, aliasSource), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    await assert.rejects(() => target.compile(privateSeed, aliasSource, aliasSeed), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(target.controllerLedger().length, ledgerLength);
    assert.equal(fs.readFileSync(aliasSource, 'utf8'), aliasText);
    assert.deepEqual(fs.readFileSync(aliasSeed), fs.readFileSync(seed));
    assert.deepEqual(fs.readFileSync(privateSeed), fs.readFileSync(seed));
    const missingOutput = path.join(directory, 'uncreated', 'output.rbc');
    const retainedOutput = path.join(directory, 'retained.rbc');
    const lateAlias = path.join(directory, 'late-alias.rbc');
    const retained = Buffer.from('existing bytecode');
    fs.writeFileSync(retainedOutput, retained);
    for (const [destination, code] of [[missingOutput, 'ENOENT'], [retainedOutput, 'EIO'],
      [lateAlias, 'RCL_NATIVE_COMPILER_INPUT_COLLISION']]) {
      const before = target.snapshotController();
      const rename = fs.renameSync;
      if (code === 'EIO') {
        t.mock.method(fs, 'renameSync', function (from, to) {
          if (to === destination) throw Object.assign(new Error('output replacement failed'), { code });
          return rename.call(this, from, to);
        });
      }
      if (destination === lateAlias) {
        const open = fs.openSync;
        t.mock.method(fs, 'openSync', function (file, ...args) {
          const descriptor = open.call(this, file, ...args);
          if (typeof file === 'string' && path.dirname(file) === directory && path.basename(file).startsWith('.rcl-output-')) {
            fs.linkSync(aliasSource, lateAlias);
          }
          return descriptor;
        });
      }
      try {
        await assert.rejects(target.compile(seed, aliasSource, destination), error => {
          assert.equal(error.code, code);
          const trace = error.phaseTrace;
          assert.equal(error.stageTrace.nativeCalled, true);
          assert.equal(trace.publicationAuthorization.status, 'projected');
          assert.equal(trace.filePublished, false);
          assert.equal(trace.completion, null);
          if (environment === 'simulation-runtime') {
            assert.equal(trace.snapshot.stateRoot, before.stateRoot);
            assert.equal(trace.settlement, null);
          } else {
            assert.equal(trace.settlement.status, 'realized');
            assert.equal(trace.snapshot.state['pipeline.active'], false);
            assert.equal(trace.snapshot.state['pipeline.completed'], before.state['pipeline.completed']);
            assert.equal(trace.snapshot.state['pipeline.failed'], before.state['pipeline.failed'] + 1);
          }
          return true;
        });
      } finally { t.mock.restoreAll(); }
      assert.equal(fs.existsSync(missingOutput), false);
      assert.deepEqual(fs.readFileSync(retainedOutput), retained);
      if (destination === lateAlias) assert.equal(fs.readFileSync(lateAlias, 'utf8'), aliasText);
      assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
    }
    const pending=target.compile(seed,source,path.join(directory,'c1.rbc'));await assert.rejects(()=>target.compile(seed,source),/RCLC_PHASE_BACKPRESSURE/u);const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    assert.equal(first.phaseTrace.filePublished, true);
    assert.equal(first.phaseTrace.publicationAuthorization.transition.afterRoot, first.phaseTrace.completion.afterRoot);
    const file=path.join(directory,'case.rcl'),text='reality PhaseCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);const compilePending=target.compile(path.join(directory,'c1.rbc'),file,file+'.rbc');fs.writeFileSync(file,'realty ChangedAfterCall {}');fs.writeFileSync(path.join(directory,'c1.rbc'),Buffer.from('RCLB'));const compiled=await compilePending;assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));fs.writeFileSync(path.join(directory,'c1.rbc'),first.bytecode);fs.writeFileSync(file,text);const runPending=target.execute(file+'.rbc',compileReality(text).programRoot);fs.writeFileSync(file+'.rbc',Buffer.from('RCLB'));const run=await runPending;assert.equal(run.result.state.value,11);fs.writeFileSync(file+'.rbc',compiled.bytecode);
    fs.writeFileSync(file,'realty Invalid {}');const beforeFailure=target.snapshotController();await assert.rejects(()=>target.compile(seed,file),e=>{assert.equal(e.phaseTrace.nativeCalled,true);if(environment==='simulation-runtime')assert.equal(e.phaseTrace.snapshot.stateRoot,beforeFailure.stateRoot);else{assert.equal(e.phaseTrace.snapshot.state['pipeline.active'],false);assert.equal(e.phaseTrace.snapshot.state['pipeline.failed'],beforeFailure.state['pipeline.failed']+1);}return /RCL_SEMANTIC_ASSERT/u.test(e.message);});
    const pause=target.pause();await assert.rejects(()=>target.resume(),/RCLC_PHASE_BACKPRESSURE/u);await pause;
    const paused=target.snapshotController(),deniedOutput=path.join(directory,'denied.rbc');const denied=e=>{assert.equal(e.code,'RCL_AUTHORITY_DENIED');assert.equal(e.phaseTrace.nativeCalled,false);assert.equal(e.phaseTrace.snapshot.stateRoot,paused.stateRoot);return true;};await assert.rejects(()=>target.compile(seed,source,deniedOutput),denied);assert.equal(fs.existsSync(deniedOutput),false);await assert.rejects(()=>target.execute(file+'.rbc',compileReality(text).programRoot),denied);await target.resume();
    const reversal=await target.verifyTimeReversal(sha(fs.readFileSync(source))),recovered=await target.compile(seed,source);assert.deepEqual(recovered.bytecode,first.bytecode);const ended=await target.dispose();assert.equal(ended.controller.terminationObserved,true);assert.deepEqual(ended.graph.exits.map(e=>e.code),[0,0]);
    if(linuxHost)return;
    fs.mkdirSync('output/phase-selfhost-probe',{recursive:true});fs.writeFileSync('output/phase-selfhost-probe/'+environment+'.json',JSON.stringify({status:'PASS_PHASE_FULL_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,runtime:{environment,compiler:target.binding.graph.stages[0].compiler.binary,vm:target.binding.graph.stages[1].vm},generation:{outputHash:sha(first.bytecode),stageTrace:first.stageTrace,phaseTrace:first.phaseTrace},reversal,ended},null,2)+'\n');
  }finally{await target.dispose();assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('rcl-phase-compiler-test-'));fs.rmSync(directory,{recursive:true,force:true});}
});
