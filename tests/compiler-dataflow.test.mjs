import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import childProcess, {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import workerThreads, {Worker} from 'node:worker_threads';
import {syncBuiltinESMExports} from 'node:module';
import {createCompilerDataflowTarget,compileReality,compileRealityToBytecode} from '../src/index.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
import {pauseResidentCompiler} from './fixtures/resident-compiler-pause-probe.mjs';
import {observeBoundNativeVm} from './fixtures/bound-native-vm-probe.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('actual compiler and VM workers transfer complete generations and linked programs with bounded recovery and graceful exits',{skip:process.platform!=='win32'&&!linuxHost},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-flow-compiler-test-'));let target,exited;
  let changeNextState = false;
  let changeNextTrace;
  let omitNextTrace = false;
  const on = Worker.prototype.on;
  t.mock.method(Worker.prototype, 'on', function (event, listener) {
    if (event !== 'message') return on.call(this, event, listener);
    return on.call(this, event, message => {
      if (changeNextState && message.ok && message.trace?.operation === 'execute') {
        changeNextState = false;
        message.result.state.value = 12;
      }
      if (changeNextTrace && message.ok && message.trace?.operation === 'execute') {
        const edit = changeNextTrace;
        changeNextTrace = undefined;
        edit(message.trace, message.result);
      }
      if (omitNextTrace && message.ok && message.trace?.operation === 'execute') {
        omitNextTrace = false;
        message.trace = null;
      }
      listener(message);
    });
  });
  const previousTmp=process.env.TMPDIR;
  if(linuxHost)process.env.TMPDIR=directory;
  function checkRequestCleanup(){
    if(!linuxHost)return;
    const scopes=fs.readdirSync(directory).filter(name=>name.startsWith('rcl-compiler-flow-'));
    assert.equal(scopes.length,2);
    for(const name of scopes)assert.deepEqual(fs.readdirSync(path.join(directory,name)),[]);
  }
  try{
    target=await createCompilerDataflowTarget(linuxHost?{host:'linux'}:undefined);
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'current-compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost)fs.writeFileSync(source,readSelfHostedCompilerSource());
    const pending=target.compile(seed,source,path.join(directory,'c1.rbc'));await assert.rejects(()=>target.execute('unused.rbc','0'.repeat(64)),/RCLC_FLOW_BACKPRESSURE/u);
    const first=await pending;assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    const next=await target.compile(path.join(directory,'c1.rbc'),source);assert.deepEqual(next.bytecode,first.bytecode);assert.equal(next.stageTrace.nativeCompilerTrace.nativePid,first.stageTrace.nativeCompilerTrace.nativePid);
    const file=path.join(directory,'case.rcl'),text='\uFEFFreality DataflowCompiler {\r\n facet value : Number = 9 + 2 facet label : Text = "中国😀"\r\n}';fs.writeFileSync(file,text);
    const alias = path.join(directory, 'input-alias.rbc');
    fs.linkSync(file, alias);
    await assert.rejects(() => target.compile(seed, file, alias), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    await assert.rejects(() => target.compileAndExecute(seed, file, compileReality(text).programRoot, file), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(alias, 'utf8'), text);
    const publicCompiler = target.binding.stages.find(stage => stage.role === 'compile').compiler;
    const compilerPid = publicCompiler.pid;
    publicCompiler.pid = -1;
    try {
      const checked = await target.compile(seed, file);
      assert.equal(checked.stageTrace.nativeCompilerTrace.nativePid, compilerPid);
      assert.deepEqual(checked.bytecode, compileRealityToBytecode(text));
    } finally { publicCompiler.pid = compilerPid; }
    if (linuxHost) {
      const publicVm = target.binding.stages.find(stage => stage.role === 'execute').vm;
      const vmPath = publicVm.path, vm = path.resolve(vmPath);
      const vmOutput = path.join(directory, 'vm-output.rbc');
      fs.linkSync(vm, vmOutput);
      publicVm.path = 'other-caller-path';
      try {
        await assert.rejects(target.compile(seed, file, vmOutput), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
        await assert.rejects(target.compileAndExecute(seed, file, compileReality(text).programRoot, vmOutput),
          { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
        assert.equal(fs.statSync(vmOutput).ino, fs.statSync(vm).ino);
        assert.equal(sha(fs.readFileSync(vm)), publicVm.sha256);
      } finally { publicVm.path = vmPath; }
      const executable = fs.readlinkSync('/proc/' + compilerPid + '/exe');
      const executableAlias = path.join(directory, 'rclcd-alias');
      fs.linkSync(executable, executableAlias);
      for (const output of [executable, executableAlias]) {
        await assert.rejects(target.compile(seed, file, output), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
        await assert.rejects(target.compileAndExecute(seed, file, compileReality(text).programRoot, output),
          { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      }
      assert.equal(fs.statSync(executableAlias).ino, fs.statSync(executable).ino);
      assert.equal(sha(fs.readFileSync(executable)), publicCompiler.binary.sha256);
    }
    const linked=await target.compileAndExecute(path.join(directory,'c1.rbc'),file,compileReality(text).programRoot);assert.deepEqual(linked.compiled.bytecode,compileRealityToBytecode(text));assert.equal(linked.executed.result.state.value,11);
    assert.equal(linked.compiled.stageTrace.sourceHash,sha(fs.readFileSync(file)));
    assert.equal(linked.executed.result.state.label,'中国😀');
    const missingOutput = path.join(directory, 'uncreated', 'result.rbc');
    await assert.rejects(target.compile(seed, file, missingOutput), error => {
      assert.equal(error.code, 'ENOENT');
      assert.equal(error.stageTrace.outputHash, sha(linked.compiled.bytecode));
      assert.equal(error.stageTrace.nativeCompilerTrace.metrics.status, 'ok');
      return true;
    });
    assert.equal(fs.existsSync(missingOutput), false);
    const failedOutput = path.join(directory, 'c1.rbc');
    const rename = fs.renameSync;
    const failRename = t.mock.method(fs, 'renameSync', function (from, to) {
      if (to === failedOutput) throw Object.assign(new Error('output replacement failed'), { code: 'EIO' });
      return rename.call(this, from, to);
    });
    try {
      await assert.rejects(target.compileAndExecute(seed, file, compileReality(text).programRoot, failedOutput), error => {
        assert.equal(error.code, 'EIO');
        assert.equal(error.stageTrace.outputHash, error.edge.artifactHash);
        assert.equal(error.stageTrace.flowId, error.edge.flowId);
        assert.equal(error.executionStageTrace.inputHash, error.edge.artifactHash);
        assert.deepEqual(error.executionStageTrace.fromCompile, error.edge);
        assert.equal(error.executionStageTrace.nativeExecutionTrace.status, 0);
        return true;
      });
    } finally { failRename.mock.restore(); }
    assert.deepEqual(fs.readFileSync(failedOutput), first.bytecode);
    assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
    const { stdout, stderr, stdoutHash, stderrHash } = linked.executed.stageTrace.nativeExecutionTrace;
    assert.equal(stdoutHash, sha(Buffer.from(stdout, 'utf8')));
    assert.equal(stderrHash, sha(Buffer.from(stderr, 'utf8')));
    const published = path.join(directory, 'c1.rbc');
    changeNextState = true;
    await assert.rejects(() => target.compileAndExecute(seed, file, compileReality(text).programRoot, published), error => {
      assert.equal(error.code, 'RCL_NATIVE_STATE_ROOT_MISMATCH');
      assert.equal(error.stageTrace.nativeExecutionTrace.status, 0);
      assert.equal(error.compilerStageTrace.outputHash, error.edge.artifactHash);
      assert.deepEqual(error.stageTrace.fromCompile, error.edge);
      return true;
    });
    const expectedSourceRoot = compileReality(text).programRoot;
    for (const [edit, mismatch] of [
      [trace => { trace.fromCompile.id++; }, error => error.stageTrace.fromCompile.id !== error.edge.id],
      [trace => { trace.sourceRoot = '0'.repeat(64); }, error => error.stageTrace.sourceRoot !== expectedSourceRoot],
    ]) {
      changeNextTrace = edit;
      await assert.rejects(target.compileAndExecute(seed, file, expectedSourceRoot, published), error => {
        assert.equal(error.code, 'RCLC_FLOW_EXECUTE_BINDING');
        assert.equal(error.stageTrace.nativeExecutionTrace.status, 0);
        assert.equal(error.compilerStageTrace.outputHash, error.edge.artifactHash);
        assert.equal(mismatch(error), true);
        return true;
      });
      assert.equal(changeNextTrace, undefined);
    }
    assert.deepEqual(fs.readFileSync(published), first.bytecode);
    const replayArtifact = path.join(directory, 'replay.rbc');
    fs.writeFileSync(replayArtifact, linked.compiled.bytecode);
    for (const edit of [
      trace => { trace.nativeExecutionTrace.pid++; },
      trace => {
        trace.nativeExecutionTrace.stdout += ' ';
        trace.nativeExecutionTrace.stdoutHash = sha(Buffer.from(trace.nativeExecutionTrace.stdout));
      },
      (_trace, result) => { result.metrics.instructions++; },
    ]) {
      changeNextTrace = edit;
      await assert.rejects(target.execute(replayArtifact, expectedSourceRoot), { code: 'RCLC_FLOW_VM_PROCESS_BINDING' });
      assert.equal(changeNextTrace, undefined);
    }
    await assert.rejects(target.execute(replayArtifact, Symbol('uncloneable')), { name: 'DataCloneError' });
    assert.equal((await target.execute(replayArtifact, expectedSourceRoot)).result.state.value, 11);
    omitNextTrace = true;
    await assert.rejects(target.execute(replayArtifact, expectedSourceRoot), { code: 'RCLC_FLOW_REPLY_BINDING' });
    assert.equal(omitNextTrace, false);
    assert.equal((await target.execute(replayArtifact, expectedSourceRoot)).result.state.value, 11);
    checkRequestCleanup();
    assert.notEqual(linked.compiled.stageTrace.threadId,linked.executed.stageTrace.threadId);assert.equal(linked.compiled.stageTrace.flowId,linked.executed.stageTrace.flowId);assert.deepEqual(linked.executed.stageTrace.fromCompile,linked.edge);assert.equal(linked.edge.artifactHash,sha(linked.compiled.bytecode));
    const rejection=await target.verifyInputRejection(seed,file);assert.equal(rejection.stageTrace.nativeCalled,false);
    fs.appendFileSync(file,Buffer.from([0x80]));
    await assert.rejects(()=>target.compile(seed,file,path.join(directory,'c1.rbc')),/RCLC_FLOW_SOURCE_UTF8/u);
    assert.deepEqual(fs.readFileSync(path.join(directory,'c1.rbc')),first.bytecode);
    fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(seed,file),/RCL_SEMANTIC_ASSERT/u);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(()=>target.compile(corrupt,source),/RCL_NATIVE_TRUNCATED/u);
    fs.writeFileSync(file,text);
    await assert.rejects(()=>target.compileAndExecute(seed,file,'0'.repeat(64),path.join(directory,'c1.rbc')),/RCLC_FLOW_SOURCE_ROOT_MISMATCH/u);
    assert.deepEqual(fs.readFileSync(path.join(directory,'c1.rbc')),first.bytecode);
    checkRequestCleanup();
    const recovered=await target.compile(seed,source);assert.deepEqual(recovered.bytecode,first.bytecode);
    const closing=target.dispose();assert.equal(target.dispose(),closing);
    exited=await closing;assert.deepEqual(exited.exits.map(e=>e.code),[0,0]);const compilerExit=exited.shutdown.find(t=>t.role==='compile').compilerExit;assert.equal(compilerExit.code,0);assert.equal(compilerExit.signal,null);assert.throws(()=>process.kill(compilerExit.pid,0),e=>e.code==='ESRCH');
    await assert.rejects(()=>target.compile(seed,source),/RCLC_FLOW_CLOSED/u);
    if(linuxHost){
      const compileWorker=target.binding.stages.find(stage=>stage.role==='compile');
      const executionWorker=target.binding.stages.find(stage=>stage.role==='execute');
      assert.equal(compileWorker.compiler.platform,'linux');
      assert.equal(executionWorker.vm.path,'native/linux/rclvm');
      assert.match(executionWorker.vm.sourceRoot,/^[0-9a-f]{64}$/u);
      assert.equal(linked.executed.result.stateRootVerified,true);
      return;
    }
    fs.mkdirSync('output/dataflow-selfhost-probe',{recursive:true});fs.writeFileSync('output/dataflow-selfhost-probe/report.json',JSON.stringify({status:'PASS_DATAFLOW_FULL_COMPILER_DIAGNOSTIC_NOT_K400',binding:target.binding,
      runtime:{environment:'dataflow-runtime',compiler:target.binding.stages.find(s=>s.role==='compile').compiler.binary,vm:target.binding.stages.find(s=>s.role==='execute').vm},generation:{outputHash:sha(first.bytecode),bytes:first.bytecode.length,stageTrace:first.stageTrace},linked:{compiled:linked.compiled.stageTrace,executed:linked.executed.stageTrace,edge:linked.edge,result:linked.executed.result},rejection,exited},null,2)+'\n');
  }finally{
    try{await target?.dispose();}
    finally{
      if(linuxHost){
        if(previousTmp===undefined)delete process.env.TMPDIR;
        else process.env.TMPDIR=previousTmp;
      }
      fs.rmSync(directory,{recursive:true,force:true});
    }
  }
});

test('dataflow VM checks the bound executable and retains rejected process evidence', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-vm-binding-'));
  const mode = path.join(directory, 'mode');
  const dispatch = path.join(directory, 'dispatch');
  const artifact = path.join(directory, 'program.rbc');
  const preload = new URL('./fixtures/bound-native-vm-probe.mjs', import.meta.url).href;
  const vm = path.resolve(import.meta.dirname, '../native/linux/rclvm');
  const source = 'reality FlowBoundVm { facet value : Number = 23 }';
  const root = compileReality(source).programRoot;
  const originalWorker = Worker;
  let target;
  try {
    fs.writeFileSync(mode, 'normal');
    fs.writeFileSync(dispatch, '');
    const bytecode = compileRealityToBytecode(source);
    fs.writeFileSync(artifact, bytecode);
    const read = fs.readFileSync;
    const stagedFileName = sha(bytecode) + '.rbc';
    t.mock.method(fs, 'readFileSync', (file, ...options) => {
      if (typeof file === 'string' && path.basename(file) === stagedFileName && read(mode, 'utf8') === 'staged-input') {
        fs.writeFileSync(file, 'RCLB');
      }
      return read(file, ...options);
    });
    t.mock.method(childProcess, 'execFile', observeBoundNativeVm(childProcess.execFile, vm, mode, dispatch));
    workerThreads.Worker = class ProbedWorker extends originalWorker {
      constructor(file, options) {
        super(file, options.workerData?.role !== 'execute' ? options : {
          ...options, execArgv: ['--import', preload], env: {
            ...process.env,
            RCL_TEST_BOUND_VM_PATH: vm,
            RCL_TEST_BOUND_VM_MODE: mode,
            RCL_TEST_BOUND_VM_DISPATCH: dispatch,
            RCL_TEST_BOUND_VM_HOST_OWNED: '1',
          },
        });
      }
    };
    syncBuiltinESMExports();
    target = await createCompilerDataflowTarget({ host: 'linux' });
    fs.writeFileSync(mode, 'before');
    await assert.rejects(target.execute(artifact, root), error => {
      assert.equal(error.code, 'RCLC_FLOW_VM_BINARY_BINDING');
      assert.equal(error.stageTrace.nativeCalled, false);
      assert.equal(error.stageTrace.nativeExecutionTrace, undefined);
      return true;
    });
    assert.equal(fs.readFileSync(dispatch, 'utf8'), '');

    for (const [fault, code] of [
      ['after', 'RCLC_FLOW_VM_BINARY_BINDING'],
      ['invalid-utf8', 'RCLC_FLOW_VM_UTF8_INVALID'],
      ['state-root', 'RCL_NATIVE_STATE_ROOT_MISMATCH'],
    ]) {
      fs.writeFileSync(mode, fault);
      await assert.rejects(target.execute(artifact, root), error => {
        assert.equal(error.code, code);
        assert.equal(error.stageTrace.nativeCalled, true);
        const native = error.stageTrace.nativeExecutionTrace;
        assert.equal(native.status, 0);
        assert.ok(native.pid > 0);
        assert.match(native.stdoutHash, /^[0-9a-f]{64}$/u);
        assert.equal(fs.existsSync(native.args[0]), false);
        return true;
      });
    }
    for (const [fault, expectedCode, attempted] of [
      ['staged-input', 'RCLC_FLOW_VM_PROCESS_BINDING', false],
      ['spawn-error', 'ENOENT', true],
    ]) {
      fs.writeFileSync(mode, fault);
      await assert.rejects(target.execute(artifact, root), error => {
        assert.equal(error.code, expectedCode);
        assert.equal(error.stageTrace.nativeCalled, attempted);
        const native = error.stageTrace.nativeExecutionTrace;
        assert.equal(native.status, null);
        assert.equal(native.pid, undefined);
        assert.equal(fs.existsSync(native.args[0]), false);
        return true;
      });
    }
    fs.writeFileSync(mode, 'normal');
    assert.equal((await target.execute(artifact, root)).result.state.value, 23);
    assert.equal(fs.readFileSync(dispatch, 'utf8'), 'xxxx');
  } finally {
    t.mock.restoreAll();
    workerThreads.Worker = originalWorker;
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});

for (const fault of ['lost', 'misrouted']) test(`dataflow closes the native compiler when its reply is ${fault}`, { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-lost-reply-'));
  const previousTmp = process.env.TMPDIR;
  const on = Worker.prototype.on;
  const schedule = setTimeout;
  let target, compilerPid, compilerToken, changed = false;
  try {
    process.env.TMPDIR = directory;
    t.mock.method(Worker.prototype, 'on', function (event, listener) {
      if (event !== 'message') return on.call(this, event, listener);
      return on.call(this, event, message => {
        if (message.ok && message.trace?.operation === 'compile' && !changed) {
          changed = true;
          if (fault === 'lost') return;
          message.id += 99;
        }
        listener(message);
      });
    });
    const source = path.join(directory, 'source.rcl');
    fs.writeFileSync(source, 'reality FlowLostReply { facet value : Number = 34 }');
    target = await createCompilerDataflowTarget({ host: 'linux' });
    const compiler = target.binding.stages.find(stage => stage.role === 'compile');
    compilerPid = compiler.compiler.pid;
    compilerToken = compiler.compiler.token;
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      schedule(callback, delay === 300_000 ? 1000 : delay, ...args));
    await assert.rejects(target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, source), error => {
      assert.equal(error.code, fault === 'lost' ? 'RCLC_FLOW_STAGE_TIMEOUT' : 'RCLC_FLOW_REPLY_BINDING');
      assert.equal(changed, true);
      assert.deepEqual(error.shutdownTrace.compilerExit, { pid: compilerPid, code: 0, signal: null });
      assert.deepEqual(error.workerExit, { role: 'compile', threadId: compiler.threadId, code: 0 });
      return true;
    });
    assert.throws(() => process.kill(compilerPid, 0), { code: 'ESRCH' });
    const ended = await target.dispose();
    assert.deepEqual(ended.exits.map(exit => exit.code), [0, 0]);
    assert.deepEqual(fs.readdirSync(directory), ['source.rcl']);
  } finally {
    t.mock.restoreAll();
    await target?.dispose().catch(() => {});
    if (compilerPid) {
      try {
        const args = fs.readFileSync(`/proc/${compilerPid}/cmdline`, 'utf8').split('\0');
        if (args.includes(compilerToken)) process.kill(compilerPid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('dataflow shutdown has a deadline even if a worker acknowledges without exiting', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-shutdown-timeout-'));
  const previousTmp = process.env.TMPDIR;
  const originalWorker = Worker;
  const schedule = setTimeout;
  const exits = new Map();
  let target, compilerWorker, watchdog;
  try {
    process.env.TMPDIR = directory;
    workerThreads.Worker = class UnclosedCompiler extends originalWorker {
      constructor(file, options) {
        const role = options.workerData.role;
        const source = `
          const { parentPort, threadId, workerData: { role, session } } = require('node:worker_threads');
          const stage = { role, session, threadId, hostPid: process.pid };
          parentPort.postMessage({ ready: true, binding: { ...stage, compiler: { pid: 1, binary: { sha256: '0'.repeat(64) }, sourceBindings: [] } } });
          parentPort.on('message', ({ id, flowId, operation }) => {
            parentPort.postMessage({ ok: true, id, trace: { ...stage, id, flowId, operation } });
          });
        `;
        super(role === 'compile' ? source : file, role === 'compile' ? { ...options, eval: true } : options);
        if (role === 'compile') compilerWorker = this;
        exits.set(role, new Promise(resolve => this.once('exit', resolve)));
      }
    };
    syncBuiltinESMExports();
    target = await createCompilerDataflowTarget({ host: 'linux' });
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      schedule(callback, delay === 10_000 ? 1000 : delay, ...args));
    watchdog = schedule(() => { compilerWorker?.terminate(); }, 5000);
    await assert.rejects(target.dispose(), { code: 'RCLC_FLOW_SHUTDOWN_TIMEOUT' });
    assert.notEqual(await exits.get('compile'), 0);
    assert.equal(await exits.get('execute'), 0);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    clearTimeout(watchdog);
    t.mock.restoreAll();
    workerThreads.Worker = originalWorker;
    syncBuiltinESMExports();
    await target?.dispose().catch(() => {});
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('dataflow timeout stops native work before removing the stage workspaces', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-active-timeout-'));
  const previousTmp = process.env.TMPDIR;
  const schedule = setTimeout;
  const source = path.join(directory, 'source.rcl');
  const artifact = path.join(directory, 'program.rbc');
  const compilerPid = path.join(directory, 'compiler.pid');
  const vmPid = path.join(directory, 'vm.pid');
  const vmMode = path.join(directory, 'vm-mode');
  const vmSource = fs.readFileSync(new URL('../examples/runtime-hosts/realtime-spin-control.rcl', import.meta.url), 'utf8');
  let target;
  try {
    process.env.TMPDIR = directory;
    fs.writeFileSync(source, 'reality FlowPausedNative { facet value : Number = 12 }');
    fs.writeFileSync(artifact, compileRealityToBytecode(vmSource));
    fs.writeFileSync(vmMode, 'pause');
    t.mock.method(childProcess, 'spawn', pauseResidentCompiler(childProcess.spawn, compilerPid));
    t.mock.method(childProcess, 'execFile', observeBoundNativeVm(childProcess.execFile,
      path.resolve(import.meta.dirname, '../native/linux/rclvm'), vmMode, vmPid));
    syncBuiltinESMExports();
    target = await createCompilerDataflowTarget({ host: 'linux' });
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      schedule(callback, delay === 300_000 ? 1000 : delay, ...args));
    await assert.rejects(target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, source), error => {
      assert.equal(error.code, 'RCLC_FLOW_STAGE_TIMEOUT');
      const pid = Number(fs.readFileSync(compilerPid, 'utf8'));
      assert.deepEqual(error.shutdownTrace.compilerExit, { pid, code: null, signal: 'SIGKILL' });
      assert.equal(error.shutdownTrace.interruptedStage.operation, 'compile');
      assert.equal(error.shutdownTrace.interruptedStage.nativeCalled, true);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      return true;
    });
    await assert.rejects(target.execute(artifact, compileReality(vmSource).programRoot), error => {
      assert.equal(error.code, 'RCLC_FLOW_STAGE_TIMEOUT');
      const pid = Number(fs.readFileSync(vmPid, 'utf8'));
      const trace = error.shutdownTrace.interruptedStage.nativeExecutionTrace;
      assert.equal(trace.pid, pid);
      assert.equal(trace.signal, 'SIGKILL');
      assert.equal(fs.existsSync(trace.args[0]), false);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      return true;
    });
    assert.deepEqual((await target.dispose()).exits.map(exit => exit.code), [0, 0]);
    assert.deepEqual(fs.readdirSync(directory).sort(), ['compiler.pid', 'program.rbc', 'source.rcl', 'vm-mode', 'vm.pid']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await target?.dispose().catch(() => {});
    for (const marker of [compilerPid, vmPid]) {
      if (!fs.existsSync(marker)) continue;
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      try {
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        if (args.some(arg => arg.startsWith(directory + path.sep))) process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const role of ['compile', 'execute']) test(`the host reaps the native ${role} process after forced worker termination`, { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-forced-cleanup-'));
  const previousTmp = process.env.TMPDIR;
  const originalWorker = Worker;
  const schedule = setTimeout;
  const marker = path.join(directory, 'native.pid');
  const source = path.join(directory, 'source.rcl');
  const artifact = path.join(directory, 'program.rbc');
  const vmMode = path.join(directory, 'vm-mode');
  const vm = path.resolve(import.meta.dirname, '../native/linux/rclvm');
  const preload = new URL('./fixtures/dataflow-thread-block-probe.mjs', import.meta.url).href;
  let target, compiler;
  try {
    process.env.TMPDIR = directory;
    const text = role === 'compile' ? 'reality FlowForcedCleanup { facet value : Number = 12 }'
      : fs.readFileSync(new URL('../examples/runtime-hosts/realtime-spin-control.rcl', import.meta.url), 'utf8');
    if (role === 'compile') {
      fs.writeFileSync(source, text);
      t.mock.method(childProcess, 'spawn', pauseResidentCompiler(childProcess.spawn, marker));
    } else {
      fs.writeFileSync(artifact, compileRealityToBytecode(text));
      fs.writeFileSync(vmMode, 'pause');
      t.mock.method(childProcess, 'execFile', observeBoundNativeVm(childProcess.execFile, vm, vmMode, marker));
    }
    workerThreads.Worker = class BlockedCompilerWorker extends originalWorker {
      constructor(file, options) {
        super(file, options.workerData.role === role ? { ...options, execArgv: ['--import', preload] } : options);
      }
    };
    syncBuiltinESMExports();
    target = await createCompilerDataflowTarget({ host: 'linux' });
    compiler = target.binding.stages.find(stage => stage.role === 'compile').compiler;
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      schedule(callback, delay === 300_000 ? 1000 : delay === 10_000 ? 750 : delay, ...args));
    const pending = role === 'compile' ? target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, source)
      : target.execute(artifact, compileReality(text).programRoot);
    await assert.rejects(pending, error => {
      assert.equal(error.code, 'RCLC_FLOW_STAGE_TIMEOUT');
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      if (role === 'compile') assert.equal(pid, compiler.pid);
      assert.equal(error.cleanupError.code, 'RCLC_FLOW_SHUTDOWN_TIMEOUT');
      assert.equal(error.cleanupError.workerExit.code, 1);
      assert.deepEqual(error.cleanupError.workerExit[role === 'compile' ? 'compilerExit' : 'vmExit'], { pid, code: null, signal: 'SIGKILL' });
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      return true;
    });
    await assert.rejects(target.dispose(), { code: 'RCLC_FLOW_SHUTDOWN_TIMEOUT' });
    assert.deepEqual(fs.readdirSync(directory).sort(), role === 'compile'
      ? ['native.pid', 'source.rcl'] : ['native.pid', 'program.rbc', 'vm-mode']);
  } finally {
    t.mock.restoreAll();
    workerThreads.Worker = originalWorker;
    syncBuiltinESMExports();
    await target?.dispose().catch(() => {});
    if (compiler && fs.existsSync(marker)) {
      try {
        const pid = Number(fs.readFileSync(marker, 'utf8'));
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        if (args.includes(compiler.token) || (args[0] === vm && args[1]?.startsWith(directory + path.sep))) process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('dataflow startup timeout reaps its native build process', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-build-timeout-'));
  const compiler = path.join(directory, 'cc');
  const marker = path.join(directory, 'cc.pid');
  const previous = Object.fromEntries(['TMPDIR', 'PATH', 'RCL_TEST_CC_MARKER'].map(key => [key, process.env[key]]));
  const schedule = setTimeout;
  try {
    fs.writeFileSync(compiler, '#!/bin/sh\nprintf "%s\\n" "$$" > "$RCL_TEST_CC_MARKER"\nkill -STOP "$$"\nexit 0\n', { mode: 0o700 });
    process.env.TMPDIR = directory;
    process.env.PATH = [directory, previous.PATH].filter(Boolean).join(path.delimiter);
    process.env.RCL_TEST_CC_MARKER = marker;
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      schedule(callback, delay === 135_000 ? 1000 : delay, ...args));
    await assert.rejects(createCompilerDataflowTarget({ host: 'linux' }), { code: 'RCLC_FLOW_STARTUP_TIMEOUT' });
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['cc', 'cc.pid']);

    fs.writeFileSync(compiler, '#!/bin/sh\nprintf "C compiler diagnostic\\n" >&2\nexit 1\n');
    await assert.rejects(createCompilerDataflowTarget({ host: 'linux' }),
      { code: 'RCLC_LINUX_RESIDENT_BUILD', message: 'C compiler diagnostic\n' });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['cc', 'cc.pid']);
  } finally {
    t.mock.restoreAll();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (fs.existsSync(marker)) {
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      try {
        const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        if (args.includes(compiler)) process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const route of ['dataflow', 'resident']) test(`Linux ${route} timeout stops build tools after their driver exits`, { skip: !linuxHost }, t => {
  // Adopt and reap the fixture's orphan so the test also works under a minimal container init.
  const subreaper = `
import ctypes, os, subprocess, sys
PR_SET_CHILD_SUBREAPER = 36
if ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
    sys.exit('cannot register the Linux probe as a child subreaper')
probe = subprocess.run(sys.argv[1:], timeout=13)
try:
    while True:
        os.waitpid(-1, 0)
except ChildProcessError:
    pass
sys.exit(probe.returncode)
`;
  const fixture = fileURLToPath(new URL('./fixtures/linux-build-group-probe.mjs', import.meta.url));
  const probe = spawnSync(process.env.RCL_PYTHON ?? 'python3', ['-c', subreaper, process.execPath, fixture, route],
    { encoding: 'utf8', timeout: 15_000 });
  if (probe.error?.code === 'ENOENT') return t.skip('Python is unavailable for the Linux child-reaping fixture');
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});

test('dataflow startup times out an unresponsive worker and shuts down its ready peer', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-timeout-'));
  const previousTmp = process.env.TMPDIR;
  const originalWorker = Worker;
  const setTimer = setTimeout;
  const exits = new Map();
  let silent, watchdog;
  try {
    process.env.TMPDIR = directory;
    workerThreads.Worker = class SilentCompiler extends originalWorker {
      constructor(file, options) {
        const role = options.workerData.role;
        super(role === 'compile' ? 'setInterval(() => {}, 10_000)' : file,
          role === 'compile' ? { ...options, eval: true } : options);
        if (role === 'compile') silent = this;
        exits.set(role, new Promise(resolve => this.once('exit', resolve)));
      }
    };
    syncBuiltinESMExports();
    t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
      setTimer(callback, delay === 135_000 ? 1000 : delay, ...args));
    watchdog = setTimer(() => { silent?.terminate(); }, 5000);
    await assert.rejects(createCompilerDataflowTarget({ host: 'linux' }), { code: 'RCLC_FLOW_STARTUP_TIMEOUT' });
    assert.notEqual(await exits.get('compile'), 0);
    assert.equal(await exits.get('execute'), 0);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    clearTimeout(watchdog);
    t.mock.restoreAll();
    workerThreads.Worker = originalWorker;
    syncBuiltinESMExports();
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

for (const [fault, cleanupFault] of [['worker', false], ['constructor', false], ['worker', true], ['constructor', true]]) {
  const name = cleanupFault ? `dataflow reports ${fault} cleanup failure and removes the other workspaces`
    : `dataflow cancels a silent peer after ${fault} startup fails`;
  test(name, { skip: !linuxHost }, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-peer-startup-'));
    const previousTmp = process.env.TMPDIR;
    const schedule = setTimeout;
    const originalWorker = Worker;
    const workers = [];
    const exited = new Set();
    const cleanupError = Object.assign(new Error('injected stage cleanup failure'), { code: 'EIO' });
    const cleanupRole = fault === 'constructor' ? 'execute' : 'compile';
    let failedWorkspace;
    let startupDeadlineReached = false;
    try {
      process.env.TMPDIR = directory;
      workerThreads.Worker = class StartupWorker extends originalWorker {
        constructor(_file, options) {
          const { role } = options.workerData;
          if (role === cleanupRole) failedWorkspace = options.workerData.directory;
          if (role === 'execute' && fault === 'constructor') {
            throw Object.assign(new Error('injected execute constructor failure'), { code: 'RCLC_TEST_EXECUTE_STARTUP' });
          }
          const source = role === 'compile' ? 'require("node:worker_threads").parentPort.on("message", () => {});'
            : 'throw Object.assign(new Error("injected execute startup failure"), { code: "RCLC_TEST_EXECUTE_STARTUP" });';
          super(source, { ...options, eval: true });
          workers.push(this);
          this.once('exit', () => exited.add(role));
        }
      };
      syncBuiltinESMExports();
      if (cleanupFault) {
        const remove = fs.rmSync;
        t.mock.method(fs, 'rmSync', (target, options) => {
          if (target === failedWorkspace) throw cleanupError;
          return remove(target, options);
        });
      }
      t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => delay !== 135_000
        ? schedule(callback, delay, ...args)
        : schedule(() => { startupDeadlineReached = true; callback(...args); }, 1500));
      await assert.rejects(createCompilerDataflowTarget({ host: 'linux' }), error => {
        assert.equal(error.code, 'RCLC_TEST_EXECUTE_STARTUP');
        assert.deepEqual(error.cleanupErrors, cleanupFault ? [{ role: cleanupRole, error: cleanupError }] : undefined);
        return true;
      });
      assert.equal(startupDeadlineReached, false);
      assert.deepEqual(exited, new Set(fault === 'worker' ? ['compile', 'execute'] : ['compile']));
      assert.deepEqual(fs.readdirSync(directory), cleanupFault ? [path.basename(failedWorkspace)] : []);
    } finally {
      t.mock.restoreAll();
      workerThreads.Worker = originalWorker;
      syncBuiltinESMExports();
      await Promise.allSettled(workers.map(worker => worker.terminate()));
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('dataflow closes both workers when a greeting omits the compiler binding', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-invalid-greeting-'));
  const previousTmp = process.env.TMPDIR;
  const originalWorker = Worker;
  const on = originalWorker.prototype.on;
  const workers = [];
  const exits = [];
  let native;
  try {
    process.env.TMPDIR = directory;
    workerThreads.Worker = class ObservedWorker extends originalWorker {
      constructor(file, options) {
        super(file, options);
        workers.push(this);
        exits.push(new Promise(resolve => this.once('exit', resolve)));
      }
    };
    syncBuiltinESMExports();
    t.mock.method(originalWorker.prototype, 'on', function (event, listener) {
      if (event !== 'message') return on.call(this, event, listener);
      return on.call(this, event, message => {
        if (message.ready && message.binding.role === 'compile') {
          native = message.binding.compiler;
          delete message.binding.compiler;
        }
        listener(message);
      });
    });
    await assert.rejects(createCompilerDataflowTarget({ host: 'linux' }), { code: 'RCLC_FLOW_READY_BINDING' });
    assert.deepEqual(await Promise.all(exits), [0, 0]);
    assert.ok(native.pid > 0);
    assert.throws(() => process.kill(native.pid, 0), { code: 'ESRCH' });
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    t.mock.restoreAll();
    workerThreads.Worker = originalWorker;
    syncBuiltinESMExports();
    await Promise.allSettled(workers.map(worker => worker.terminate()));
    if (native) {
      try {
        const args = fs.readFileSync(`/proc/${native.pid}/cmdline`, 'utf8').split('\0');
        if (args.includes(native.token)) process.kill(native.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    }
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Linux compiler dataflow releases a ready peer when the compiler cannot start',{skip:!linuxHost},()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-flow-missing-cc-'));
  const entry=new URL('../src/compiler-dataflow-target.mjs',import.meta.url).href;
  try{
    const script=`
      import assert from 'node:assert/strict';
      import {createCompilerDataflowTarget} from ${JSON.stringify(entry)};
      await assert.rejects(() => createCompilerDataflowTarget({host:'linux'}),/spawn cc ENOENT/u);
    `;
    const result=spawnSync(process.execPath,['--input-type=module','--eval',script],{
      encoding:'utf8',timeout:8000,env:{...process.env,PATH:directory,TMPDIR:directory},
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(fs.readdirSync(directory),[]);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('Linux compiler dataflow releases both workspaces after an unclean native exit',{skip:!linuxHost},()=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-flow-unclean-exit-'));
  const entry=new URL('../src/compiler-dataflow-target.mjs',import.meta.url).href;
  try{
    const script=`
      import assert from 'node:assert/strict';
      import {createCompilerDataflowTarget} from ${JSON.stringify(entry)};
      const target=await createCompilerDataflowTarget({host:'linux'});
      const pid=target.binding.stages.find(stage=>stage.role==='compile').compiler.pid;
      process.kill(pid,'SIGKILL');
      await assert.rejects(()=>target.dispose(),{code:'RCLC_RESIDENT_UNCLEAN_EXIT'});
      assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
    `;
    const result=spawnSync(process.execPath,['--input-type=module','--eval',script],{
      encoding:'utf8',timeout:15000,env:{...process.env,TMPDIR:directory},
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(fs.readdirSync(directory),[]);
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
