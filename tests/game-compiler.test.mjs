import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createGameCompilerTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('supplied complete compiler enters native game preview, commits rooted frames and preserves failed/paused scenes',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const target=await createGameCompilerTarget({host:linuxHost?'linux':'windows'});
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-game-compiler-test-'));
  try{
    const compiler=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost){fs.writeFileSync(source,readSelfHostedCompilerSource());assert.equal(target.binding.compiler.platform,'linux');assert.match(target.binding.game.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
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
    const out=path.join(directory,'c1.rbc'),pending=target.compile(compiler,source,out);await assert.rejects(()=>target.execute(compiler,'0'.repeat(64)),/RCLC_GAME_BACKPRESSURE/u);const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(compiler));assert.equal(first.gameCompilerTrace.preflight.status,'projected');assert.equal(first.gameCompilerTrace.publication.status,'projected');assert.equal(first.gameCompilerTrace.frames.length,3);for(const frame of first.gameCompilerTrace.frames){assert.equal(frame.snapshot.state['plugin.result_root'],sha(first.bytecode));assert.equal(frame.commit.transition.actor,'engine');assert.ok(frame.scene.svg.includes('<svg'));}
    const file=path.join(directory,'case.rcl'),text='reality GameCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);const compilePending=target.compile(out,file,file+'.rbc');fs.writeFileSync(out,Buffer.from('RCLB'));fs.writeFileSync(file,'realty Changed {}');const compiled=await compilePending;assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));fs.writeFileSync(out,first.bytecode);fs.writeFileSync(file,text);
    const executePending=target.execute(file+'.rbc',compileReality(text).programRoot);fs.writeFileSync(file+'.rbc',Buffer.from('RCLB'));const executed=await executePending;assert.equal(executed.result.state.value,11);assert.equal(executed.gameTrace.frames.length,3);assert.deepEqual(executed.gameTrace.frames.map(f=>f.snapshot.state['player.y']),[128,122,118]);fs.writeFileSync(file+'.rbc',compiled.bytecode);
    const before=target.snapshotController(),denied=path.join(directory,'denied.rbc');for(const [options,code]of [[{admissionRoot:'f'.repeat(64)},'RCL_AUTHORITY_DENIED'],[{invalidPublication:true},'RCLC_GAME_PUBLICATION_NOT_ADMITTED']]){await assert.rejects(()=>target.compile(compiler,file,denied,options),error=>{assert.equal(error.code,code);assert.equal(error.gameCompilerFailure.nativeCalled,!!options.invalidPublication);return true;});assert.equal(fs.existsSync(denied),false);assert.equal(target.snapshotController().stateRoot,before.stateRoot);}
    const pausing=target.pause();await assert.rejects(()=>target.compile(compiler,file),/RCLC_GAME_BACKPRESSURE/u);await pausing;
    const paused=target.snapshotController();const rejects=error=>{assert.equal(error.code,'RCL_AUTHORITY_DENIED');assert.equal((error.gameCompilerFailure??error.gameExecutionFailure).nativeCalled,false);return true;};await assert.rejects(()=>target.compile(compiler,source,denied),rejects);await assert.rejects(()=>target.execute(file+'.rbc',compileReality(text).programRoot),rejects);assert.equal(target.snapshotController().stateRoot,paused.stateRoot);await target.resume();
    const beforeBad=target.snapshotController();fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(compiler,file,denied),/RCL_SEMANTIC_ASSERT/u);assert.equal(target.snapshotController().stateRoot,beforeBad.stateRoot);fs.writeFileSync(file,text);await assert.rejects(()=>target.execute(file+'.rbc','0'.repeat(64)),/RCL_GAME_SOURCE_ROOT_MISMATCH/u);assert.equal(target.snapshotController().stateRoot,beforeBad.stateRoot);
    const recovered=await target.compile(compiler,source);assert.deepEqual(recovered.bytecode,first.bytecode);const replay=await target.execute(file+'.rbc',compileReality(text).programRoot);assert.deepEqual(replay.result,executed.result);const ended=await target.dispose();assert.equal(ended.compiler.code,0);assert.equal(ended.controller.terminationObserved,true);
    fs.mkdirSync('output/game-selfhost-probe',{recursive:true});fs.writeFileSync('output/game-selfhost-probe/report.json',JSON.stringify({status:'PASS_GAME_COMPLETE_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,runtime:{environment:'game-runtime',compiler:target.binding.compiler.binary,vm:target.binding.game.binary},generation:{outputHash:sha(first.bytecode),trace:first.gameCompilerTrace},ended},null,2)+'\n');
  }finally{
    try{await target.dispose();}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});
