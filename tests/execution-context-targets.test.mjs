import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createExecutionContextTarget} from '../src/execution-context-targets.mjs';
import {createPortableDataflowTarget} from '../src/portable-dataflow-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
const source='reality ContextControl {\n  facet value : Number = 7 * 7\n}\n';
const linuxEmbedded = process.platform === 'linux' && process.arch === 'x64';
const embeddedOptions = linuxEmbedded ? { host: 'linux' } : undefined;
const embeddedSupported = process.platform === 'win32' || linuxEmbedded;
const removeOwnedTemporary=directory=>{
  const resolved=path.resolve(directory);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith('rcl-context-test-'));
  fs.rmSync(resolved,{recursive:true,force:true});
};

test('portable dataflow preserves its source when the output aliases it', { skip: !embeddedSupported }, async () => {
  const target = await createPortableDataflowTarget(embeddedOptions);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-context-test-'));
  try {
    const input = path.join(directory, 'program.rcl');
    const alias = path.join(directory, 'source-alias.rbc');
    const output = path.join(directory, 'program.rbc');
    fs.writeFileSync(input, source);
    fs.linkSync(input, alias);
    await assert.rejects(() => target.compile(input, alias), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(input, 'utf8'), source);
    assert.equal(fs.readFileSync(alias, 'utf8'), source);
    const expected = compileRealityToBytecode(source);
    assert.deepEqual((await target.compile(input)).bytecode, expected);
    assert.deepEqual((await target.compile(input, output)).bytecode, expected);
    assert.equal((await target.execute(output, compileReality(source).programRoot)).result.state.value, 49);
  } finally {
    await target.dispose();
    removeOwnedTemporary(directory);
  }
});

test('embedded C ABI instance resets deterministically and rejects a mismatched program root', { skip: !embeddedSupported }, async()=>{
  const target=createExecutionContextTarget('embedded-runtime', embeddedOptions);
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-context-test-'));
  try{
    const input=path.join(temporary,'program.rcl'),output=input+'.rbc';fs.writeFileSync(input,source);await target.compile(input,output);
    const control=await target.verifyReset(output,compileReality(source).programRoot);assert.equal(control.sameInstance,true);assert.equal(control.nextRun,control.firstRun+1);
    assert.equal((await target.execute(output,compileReality(source).programRoot)).result.state.value,49);
    await assert.rejects(target.execute(output,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);
    if (linuxEmbedded) {
      assert.equal(target.binding.binary.path, 'native/linux/rclvmd');
      assert.match(target.binding.binary.sourceRoot, /^[0-9a-f]{64}$/u);
    }
  }finally{await target.dispose();removeOwnedTemporary(temporary);}
});

test('embedded execution keeps queued bytecode bound to the submitted bytes', { skip: !embeddedSupported }, async () => {
  const target = createExecutionContextTarget('embedded-runtime', embeddedOptions);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-context-test-'));
  try {
    const otherSource = source.replace('7 * 7', '3 * 3');
    const input = path.join(temporary, 'program.rcl');
    const original = path.join(temporary, 'first.rbc');
    const other = path.join(temporary, 'other.rbc');
    fs.writeFileSync(input, source);
    target.compile(input, original);
    fs.writeFileSync(input, otherSource);
    target.compile(input, other);

    const otherRoot = compileReality(otherSource).programRoot;
    const earlier = target.execute(other, otherRoot);
    const reset = target.verifyReset(other, otherRoot);
    fs.copyFileSync(original, other);
    const later = target.execute(other, compileReality(source).programRoot);
    const disposal = target.dispose();
    const [first, control, second] = await Promise.all([earlier, reset, later]);
    assert.equal(first.result.state.value, 9);
    assert.equal(second.result.state.value, 49);
    assert.notEqual(first.instancePid, second.instancePid);
    assert.equal(control.instancePid, first.instancePid);
    assert.equal(control.sourceRoot, otherRoot);
    assert.equal(control.firstRun, first.instanceRun + 1);
    assert.equal(control.nextRun, control.firstRun + 1);
    assert.equal(second.instanceRun, control.nextRun + 1);
    await disposal;
    assert.equal(target.inspectInstance().live, false);
    await assert.rejects(() => target.verifyReset(other, otherRoot), /RCL_EMBEDDED_TARGET_CLOSED/u);
  } finally { await target.dispose(); removeOwnedTemporary(temporary); }
});

test('two real HTTP workers recover a terminated peer with a fresh identity', { skip: !embeddedSupported }, async()=>{
  const target=createExecutionContextTarget('distributed-runtime',embeddedOptions);
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-context-test-'));
  try{
    const input=path.join(temporary,'program.rcl'),output=input+'.rbc';fs.writeFileSync(input,source);
    assert.throws(() => target.compile(input, input), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(input, 'utf8'), source);
    target.compile(input,output);
    const first=target.execute(output,compileReality(source).programRoot);assert.equal(first.replicaExecutions,2);assert.equal(new Set(first.replicaPids).size,2);
    const control=target.verifyPeerRecovery(output,compileReality(source).programRoot);assert.equal(control.terminalObserved,true);assert.notEqual(control.newPid,control.lostPid);
    assert.equal(control.stateRoot,first.result.stateRoot);assert.deepEqual(target.inspectReplicas().pids,control.replicaPids);
    assert.throws(()=>target.execute(output,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);
    const committed=fs.readFileSync(output);
    fs.writeFileSync(input,'realty Invalid {}');
    assert.throws(()=>target.compile(input,output),/RCLC_COMPILER_FAILURE/u);
    assert.deepEqual(fs.readFileSync(output),committed);
  }finally{target.dispose();removeOwnedTemporary(temporary);}
});
