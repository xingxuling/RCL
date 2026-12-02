import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {createPortableGameTarget} from '../src/portable-game-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {gamePhysicsOracle} from '../scripts/k400-game-traces.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';

test('each game frame uses the submitted bytecode if the original changes during dispatch', { skip: !linuxHost && process.platform !== 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-game-test-'));
  const artifact = path.join(directory, 'program.rbc');
  const source = 'reality GameSnapshot { facet value : Number = 49 }';
  const changed = compileRealityToBytecode(source.replace('49', '9'));
  const dispatched = [];
  let target;
  try {
    fs.writeFileSync(artifact, compileRealityToBytecode(source));
    target = await createPortableGameTarget({ host: linuxHost ? 'linux' : 'windows' });
    const spawn = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
      if (/^rclvm(?:\.exe)?$/iu.test(path.basename(command)) && args.length === 1) {
        dispatched.push(args[0]);
        if (dispatched.length === 2) fs.writeFileSync(artifact, changed);
      }
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();

    const executed = await target.execute(artifact, compileReality(source).programRoot);
    assert.equal(executed.result.state.value, 49);
    assert.deepEqual(executed.gameTrace.frames.map(frame => frame.hookStateRoot), Array(3).fill(executed.result.stateRoot));
    assert.equal(target.controllerLedger().length, 4);
    assert.equal(dispatched.length, 3);
    assert.equal(new Set(dispatched).size, 1);
    assert.notEqual(dispatched[0], artifact);
    assert.equal(fs.existsSync(path.dirname(dispatched[0])), false);
    assert.deepEqual(fs.readFileSync(artifact), changed);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('a malformed native game hook cannot load a scene', { skip: !linuxHost && process.platform !== 'win32' }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-game-test-'));
  const artifact = path.join(directory, 'program.rbc');
  const source = 'reality GameReceipt { facet label : Text = "�" }';
  const root = compileReality(source).programRoot;
  const replacement = Buffer.from('�');
  let injected = false;
  let target;
  try {
    fs.writeFileSync(artifact, compileRealityToBytecode(source));
    target = await createPortableGameTarget({ host: linuxHost ? 'linux' : 'windows' });
    const spawn = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', function (command, args, options) {
      const child = spawn.call(this, command, args, options);
      if (injected || !/^rclvm(?:\.exe)?$/iu.test(path.basename(command)) || args.length !== 1) return child;
      const stdout = Buffer.from(child.stdout);
      const index = stdout.indexOf(replacement);
      if (index === -1) return child;
      const corrupt = Buffer.concat([stdout.subarray(0, index), Buffer.from([0x80]), stdout.subarray(index + replacement.length)]);
      child.stdout = typeof child.stdout === 'string' ? corrupt.toString('utf8') : corrupt;
      injected = true;
      return child;
    });
    syncBuiltinESMExports();

    await assert.rejects(() => target.execute(artifact, root), { code: 'RCL_GAME_NATIVE_UTF8_INVALID' });
    assert.equal(injected, true);
    assert.equal(target.controllerLedger().length, 0);
    assert.equal((await target.execute(artifact, root)).result.state.label, '�');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

test('actual native hook drives native RCL jump, motion, landing, authority rollback and process reset',{
  skip:!linuxHost&&process.platform!=='win32',
},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-game-test-'));let target;
  try{
    target=await createPortableGameTarget({host:linuxHost?'linux':'windows'});const source='reality GameSignal { facet value : Number = 49 }',file=path.join(directory,'source.rcl'),artifact=file+'.rbc';fs.writeFileSync(file,source);
    const compilation=await target.compile(file,artifact);assert.ok(compilation.bytecode.equals(compileRealityToBytecode(source)));const root=compileReality(source).programRoot;
    if(linuxHost){assert.equal(compilation.gameCompileTrace.owner,'RCL_COMPILER_RBC_LINUX_NATIVE');assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);}
    const first=await target.execute(artifact,root);assert.equal(first.result.state.value,49);
    assert.deepEqual(first.gameTrace.frames.map(f=>f.snapshot.state['player.y']),[128,122,118]);
    for(const f of first.gameTrace.frames){assert.ok(f.hookTrace.processPid>0);assert.equal(f.hookTrace.status,0);assert.equal(f.commit.transition.actor,'engine');assert.ok(f.scene.svg.includes('<svg'));}
    const changed=source.replace('49','50'),other=path.join(directory,'changed.rcl');fs.writeFileSync(other,changed);await target.compile(other,other+'.rbc');
    const second=await target.execute(other+'.rbc',compileReality(changed).programRoot);assert.notEqual(first.gameTrace.snapshot.state['player.x'],second.gameTrace.snapshot.state['player.x']);
    const reset = target.reset();
    await assert.rejects(() => target.execute(artifact, root), { code: 'RCL_GAME_BACKPRESSURE' });
    await assert.rejects(() => target.reset(), { code: 'RCL_GAME_BACKPRESSURE' });
    const resetResult = await reset;
    assert.notEqual(resetResult.after.native.processId, resetResult.before.native.processId);
    const command = { rule: 'pause' };
    const pause = target.controlCommand(command);
    command.rule = 'resume';
    await assert.rejects(() => target.execute(artifact, root), { code: 'RCL_GAME_BACKPRESSURE' });
    const receipt = await pause;
    const recorded = target.controllerLedger().at(-1);
    assert.equal(recorded.command.rule, 'pause');
    receipt.transition.afterRoot = '0'.repeat(64);
    assert.deepEqual(target.controllerLedger().at(-1), recorded);
    await target.resume();
    const running = target.snapshotController();
    const spawn = childProcess.spawn;
    const failReplacement = t.mock.method(childProcess, 'spawn', function (command, args, options) {
      if (/^rclvmd(?:\.exe)?$/iu.test(path.basename(command))) command = path.join(directory, 'missing-controller');
      return spawn.call(this, command, args, options);
    });
    syncBuiltinESMExports();
    try { await assert.rejects(target.reset(), /ENOENT/u); }
    finally {
      failReplacement.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(target.snapshotController(), running);
    const controls=await target.verifyRuntimeControl(artifact,root);assert.equal(controls.status,'PASS');assert.equal(controls.landed.state['player.y'],136);assert.notEqual(controls.reset.before.native.processId,controls.reset.after.native.processId);
    // Drive both real native collision boundaries using the last verified hook.
    for(let frame=4;frame<=159;frame++){
      const input={'event.source_root':root,'event.result_root':first.result.stateRoot,'event.metric':15,'event.frame':frame,'event.horizontal':frame<=56?1:-1,'event.jump':false};
      assert.equal((await target.controlCommand({rule:'advanceFrame',inputs:input})).status,'realized');
      if(frame===56)assert.equal(target.snapshotController().state['player.x'],302);
    }
    assert.equal(target.snapshotController().state['player.x'],0);
    const before=target.snapshotController();await assert.rejects(target.execute(artifact,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);assert.equal(target.snapshotController().stateRoot,before.stateRoot);
    assert.equal((await target.execute(artifact,root)).gameTrace.snapshot.stateRoot,first.gameTrace.snapshot.stateRoot);
  }finally{
    await target?.dispose();assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('rcl-game-test-'));fs.rmSync(directory,{recursive:true,force:true});
  }
});
test('independent physics oracle keeps ground and both horizontal collision boundaries',()=>{
  const base={'player.x':301,'player.y':135,'player.vy':10,'player.grounded':false,'game.frame':9,'game.score':0,'game.ground_collisions':0};
  const right=gamePhysicsOracle(base,{horizontal:1,jump:false},16);assert.equal(right['player.x'],302);assert.equal(right['player.y'],136);assert.equal(right['player.vy'],0);assert.equal(right['game.ground_collisions'],1);
  assert.equal(gamePhysicsOracle({...base,'player.x':0},{horizontal:-1,jump:false},0)['player.x'],0);
});
