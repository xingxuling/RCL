import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRncsCompilerTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('RNCS executes the supplied complete compiler provider, binds local candidate publication and rolls back rejected work',{skip:process.platform!=='win32'&&!linuxHost},async t=>{
  const target=await createRncsCompilerTarget(linuxHost?{host:'linux'}:undefined);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-rncs-compiler-test-'));assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('rcl-rncs-compiler-test-'));
  try{
    const compiler=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'current-compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    const firstOutput=path.join(directory,'c1.rbc');
    if(linuxHost){
      fs.writeFileSync(source,readSelfHostedCompilerSource());
      assert.equal(target.binding.phase.graph.stages[0].compiler.platform,'linux');
      assert.match(target.binding.phase.controller.daemonSourceRoot,/^[0-9a-f]{64}$/u);
    }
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
    const lateAlias = path.join(directory, 'late-alias.rbc');
    const beforePublication = target.snapshotCandidate();
    const open = fs.openSync;
    t.mock.method(fs, 'openSync', function (file, ...args) {
      const descriptor = open.call(this, file, ...args);
      if (typeof file === 'string' && path.dirname(file) === directory && path.basename(file).startsWith('.rcl-output-')) {
        fs.linkSync(aliasSource, lateAlias);
      }
      return descriptor;
    });
    try {
      await assert.rejects(target.compile(compiler, aliasSource, lateAlias), error => {
        assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
        assert.equal(error.rncsFailure.executionReceipt.status, 'completed');
        assert.equal(error.rncsFailure.provider.stageTrace.nativeCalled, true);
        assert.deepEqual(error.rncsFailure.after, beforePublication);
        return true;
      });
    } finally { t.mock.restoreAll(); }
    assert.equal(fs.readFileSync(lateAlias, 'utf8'), aliasText);
    assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
    const pending=target.compile(compiler,source,firstOutput);await assert.rejects(()=>target.compile(compiler,source),/RCLC_RNCS_BACKPRESSURE/u);const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(compiler));assert.equal(first.rncsTrace.providerCalls,1);assert.equal(first.rncsTrace.rollbacks,0);assert.equal(first.rncsTrace.after.generation,1);assert.equal(first.rncsTrace.executionReceipt.status,'completed');assert.equal(first.rncsTrace.after.state.body.artifactHash,sha(first.bytecode));
    const file=path.join(directory,'case.rcl'),text='reality RncsCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);const compilePending=target.compile(firstOutput,file,file+'.rbc');fs.writeFileSync(firstOutput,Buffer.from('RCLB'));fs.writeFileSync(file,'realty Changed {}');const compiled=await compilePending;assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));fs.writeFileSync(firstOutput,first.bytecode);fs.writeFileSync(file,text);
    const executePending=target.execute(file+'.rbc',compileReality(text).programRoot);fs.writeFileSync(file+'.rbc',Buffer.from('RCLB'));const executed=await executePending;assert.equal(executed.result.state.value,11);assert.equal(executed.rncsTrace.providerCalls,1);fs.writeFileSync(file+'.rbc',compiled.bytecode);
    const beforeReject=target.snapshotCandidate(),deniedOutput=path.join(directory,'denied.rbc');
    for(const [options,code]of [[{failAtStep:'step:0002'},'RBF_EXECUTION_INJECTED_FAILURE'],[{denyMerge:true},'RBF_AUTHORITY_REQUIRED'],[{currentGenerationRoot:'f'.repeat(64)},'RBF_STALE_BASE']]){await assert.rejects(()=>target.compile(compiler,file,deniedOutput,options),error=>{assert.equal(error.code,code);assert.deepEqual(error.rncsFailure.after,beforeReject);assert.equal(error.rncsFailure.providerCalls,1);if(options.failAtStep){assert.equal(error.rncsFailure.executionReceipt.status,'rolled_back');assert.equal(error.rncsFailure.rollbacks,1);assert.equal(error.rncsFailure.executionReceipt.rollback.complete,true);}return true;});assert.equal(fs.existsSync(deniedOutput),false);assert.deepEqual(target.snapshotCandidate(),beforeReject);}
    await target.pause();const paused=target.snapshotController();const denied=error=>{assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal(error.rncsFailure.nativeCalled,false);assert.equal(error.rncsFailure.providerCalls,0);assert.deepEqual(error.rncsFailure.after,beforeReject);assert.equal(target.snapshotController().stateRoot,paused.stateRoot);return true;};await assert.rejects(()=>target.compile(compiler,source,deniedOutput),denied);await assert.rejects(()=>target.execute(file+'.rbc',compileReality(text).programRoot),denied);await target.resume();
    fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(compiler,file),error=>{assert.equal(error.rncsFailure.phaseFailure.nativeCalled,true);assert.equal(error.rncsFailure.phaseFailure.snapshot.state['pipeline.active'],false);assert.deepEqual(error.rncsFailure.after,beforeReject);return /RCL_SEMANTIC_ASSERT/u.test(error.message);});fs.writeFileSync(file,text);
    const recovered=await target.compile(compiler,source);assert.deepEqual(recovered.bytecode,first.bytecode);assert.equal(recovered.rncsTrace.after.generation,beforeReject.generation+1);
    if (linuxHost) {
      const previousDirectory = process.cwd();
      const later = fs.mkdtempSync(path.join(directory, 'later-'));
      const outputName = 'relative-output.rbc';
      const unrelated = path.join(later, outputName);
      fs.writeFileSync(unrelated, 'unrelated output');
      try {
        process.chdir(directory);
        const relative = target.compile(path.basename(privateSeed), path.basename(aliasSource), outputName);
        process.chdir(later);
        const result = await relative;
        assert.deepEqual(fs.readFileSync(path.join(directory, outputName)), result.bytecode);
        assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unrelated output');
      } finally { process.chdir(previousDirectory); }
    }
    const ended=await target.dispose();assert.deepEqual(ended.graph.exits.map(e=>e.code),[0,0]);assert.equal(ended.graph.shutdown[0].compilerExit.code,0);assert.equal(ended.controller.terminationObserved,true);
    if(linuxHost)return;
    fs.mkdirSync('output/rncs-selfhost-probe',{recursive:true});fs.writeFileSync('output/rncs-selfhost-probe/report.json',JSON.stringify({status:'PASS_RNCS_FULL_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,runtime:{environment:'rncs-runtime',compiler:target.binding.phase.graph.stages[0].compiler.binary,vm:target.binding.phase.graph.stages[1].vm},generation:{outputHash:sha(first.bytecode),rncsTrace:first.rncsTrace},ended},null,2)+'\n');
  }finally{await target.dispose();fs.rmSync(directory,{recursive:true,force:true});}
});
