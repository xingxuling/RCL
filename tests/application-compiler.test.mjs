import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createApplicationCompilerTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
for(const environment of ['ai-runtime','scientific-runtime'])test('complete compiler artifacts enter actual '+environment+' with source-owned publication and failure settlement',{
  skip:!linuxHost&&process.platform!=='win32',
},async t=>{
  const target=await createApplicationCompilerTarget(environment,{host:linuxHost?'linux':'windows'}),ai=environment==='ai-runtime',active=ai?'request.active':'experiment.active',failed=ai?'request.failed':'experiment.failed';
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-application-compiler-test-'));
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost){fs.writeFileSync(source,readSelfHostedCompilerSource());assert.equal(target.binding.compiler.platform,'linux');assert.match(target.binding.workflow.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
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
    const completed = ai ? 'request.completed' : 'experiment.completed';
    const missingOutput = path.join(directory, 'uncreated', 'output.rbc');
    const retainedOutput = path.join(directory, 'retained.rbc');
    const lateAlias = path.join(directory, 'late-alias.rbc');
    const retained = Buffer.from('existing output');
    fs.writeFileSync(retainedOutput, retained);
    for (const [destination, code] of [[missingOutput, 'ENOENT'], [retainedOutput, 'EIO'],
      [lateAlias, 'RCL_NATIVE_COMPILER_INPUT_COLLISION']]) {
      const before = target.snapshotController().state;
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
          const trace = error.workflowFailure;
          assert.equal(trace.publicationAuthorization.status, 'projected');
          assert.equal(trace.filePublished, false);
          assert.equal(trace.completion, null);
          assert.equal(trace.settlement.status, 'realized');
          assert.equal(trace.snapshot.state[active], false);
          assert.equal(trace.snapshot.state[completed], before[completed]);
          assert.equal(trace.snapshot.state[failed], before[failed] + 1);
          assert.equal(error.compilerTrace.metrics.status, 'ok');
          return true;
        });
      } finally { t.mock.restoreAll(); }
      assert.equal(fs.existsSync(missingOutput), false);
      assert.deepEqual(fs.readFileSync(retainedOutput), retained);
      if (destination === lateAlias) assert.equal(fs.readFileSync(lateAlias, 'utf8'), aliasText);
      assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
    }
    const firstOutput=path.join(directory,'c1.rbc'),pending=target.compile(seed,source,firstOutput);await assert.rejects(()=>target.compile(seed,source),/RCLC_APPLICATION_BACKPRESSURE/u);const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(seed));assert.deepEqual(first.workflowTrace.observation.samples,first.workflowTrace.features);assert.equal(first.workflowTrace.completion.status,'realized');
    assert.equal(first.workflowTrace.filePublished, true);
    assert.equal(first.workflowTrace.publicationAuthorization.transition.afterRoot, first.workflowTrace.completion.afterRoot);
    const file=path.join(directory,'case.rcl'),text='reality ApplicationCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);const compiledPending=target.compile(firstOutput,file,file+'.rbc');fs.writeFileSync(file,'realty Replaced {}');fs.writeFileSync(firstOutput,Buffer.from('RCLB'));const compiled=await compiledPending;assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));fs.writeFileSync(firstOutput,first.bytecode);fs.writeFileSync(file,text);
    const runPending=target.execute(file+'.rbc',compileReality(text).programRoot);fs.writeFileSync(file+'.rbc',Buffer.from('RCLB'));const run=await runPending;assert.equal(run.result.state.value,11);assert.equal(run.applicationTrace.preflight.status,'projected');fs.writeFileSync(file+'.rbc',compiled.bytecode);
    const beforeBad=target.snapshotController();fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(seed,file),error=>{assert.equal(error.workflowFailure.nativeCalled,true);assert.equal(error.workflowFailure.snapshot.state[active],false);assert.equal(error.workflowFailure.snapshot.state[failed],beforeBad.state[failed]+1);return /RCL_SEMANTIC_ASSERT/u.test(error.message);});fs.writeFileSync(file,text);
    const pausing=target.pause();await assert.rejects(()=>target.compile(seed,file),/RCLC_APPLICATION_BACKPRESSURE/u);await pausing;
    const paused=target.snapshotController(),deniedOutput=path.join(directory,'denied.rbc'),denied=error=>{const trace=error.workflowFailure??error.applicationFailure;assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal(trace.nativeCalled,false);assert.equal(trace.snapshot.stateRoot,paused.stateRoot);return true;};await assert.rejects(()=>target.compile(seed,source,deniedOutput),denied);await assert.rejects(()=>target.execute(file+'.rbc',compileReality(text).programRoot),denied);assert.equal(fs.existsSync(deniedOutput),false);await target.resume();
    if(ai){await assert.rejects(()=>target.compile(seed,file,deniedOutput,{expectedModelRoot:'0'.repeat(64)}),error=>{assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal(error.workflowFailure.nativeCalled,false);return true;});await assert.rejects(()=>target.compile(seed,file,deniedOutput,{requestsAuthority:true}),error=>{assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal(error.workflowFailure.nativeCalled,true);assert.equal(error.compilerTrace.metrics.status,'ok');assert.equal(error.workflowFailure.snapshot.state['result.authority_granted'],false);assert.equal(error.workflowFailure.snapshot.state[active],false);return true;});}
    else{const kernel=fs.readFileSync('examples/scientific/statistics.rcl','utf8'),bad=kernel.replace('sequence_get(internal.moments, 1) / result.count','sequence_get(internal.moments, 1) / result.count + 1');assert.notEqual(bad,kernel);await assert.rejects(()=>target.compile(seed,file,deniedOutput,{analysisSource:bad}),error=>{assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal(error.compilerTrace.metrics.status,'ok');assert.ok(error.workflowFailure.observation.maxError>1e-9);assert.equal(error.workflowFailure.snapshot.state[active],false);return true;});}
    assert.equal(fs.existsSync(deniedOutput),false);const recovered=await target.compile(seed,source);assert.deepEqual(recovered.bytecode,first.bytecode);const ended=await target.dispose();assert.deepEqual(ended.compiler,{code:0,signal:null,pid:target.binding.compiler.pid});assert.equal(ended.controller.terminationObserved,true);if(!ai){assert.equal(ended.observer.code,0);assert.equal(ended.observer.signal,null);assert.equal(ended.observer.exitObserved,true);}
    fs.mkdirSync('output/application-selfhost-probe',{recursive:true});fs.writeFileSync('output/application-selfhost-probe/'+environment+'.json',JSON.stringify({status:'PASS_APPLICATION_FULL_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,runtime:{environment,compiler:target.binding.compiler.binary,vm:target.binding.workflow.binary},generation:{outputHash:sha(first.bytecode),compilerTrace:first.compilerTrace,workflowTrace:first.workflowTrace},ended},null,2)+'\n');
  }finally{await target.dispose();fs.rmSync(directory,{recursive:true,force:true});}
});
