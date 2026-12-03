import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';
import {createResidentCompilerHttpTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
import {pauseResidentCompiler} from './fixtures/resident-compiler-pause-probe.mjs';
import {observeBoundNativeVm} from './fixtures/bound-native-vm-probe.mjs';

const linuxHost=process.platform==='linux'&&process.arch==='x64';

test('resident HTTP binds shutdown cancellation to the timed-out compiler request', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-cancel-compile-'));
  const previousTmp = process.env.TMPDIR;
  const source = path.join(directory, 'source.rcl');
  const marker = path.join(directory, 'compiler.pid');
  const fetchResponse = globalThis.fetch;
  const timeout = AbortSignal.timeout;
  let target, sent;
  try {
    process.env.TMPDIR = directory;
    fs.writeFileSync(source, 'reality TerminatedCompile { facet value : Number = 11 }');
    t.mock.method(childProcess, 'spawn', pauseResidentCompiler(childProcess.spawn, marker));
    syncBuiltinESMExports();
    target = await createResidentCompilerHttpTarget({ host: 'linux' });
    t.mock.method(AbortSignal, 'timeout', milliseconds => timeout(milliseconds === 300_000 ? 1500 : milliseconds));
    t.mock.method(globalThis, 'fetch', (url, options) => {
      if (url === target.binding.endpoint + '/compile') {
        sent = { requestId: JSON.parse(options.body).requestId,
          requestHash: createHash('sha256').update(options.body).digest('hex') };
      }
      return fetchResponse(url, options);
    });
    await assert.rejects(target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, source), { name: 'TimeoutError' });
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    assert.equal(pid, target.binding.compiler.pid);
    const ended = await target.dispose();
    assert.deepEqual(ended.compilerExit, { code: null, signal: 'SIGKILL', pid });
    assert.deepEqual(ended.interruptedCompile, sent);
    assert.equal(ended.code, 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['compiler.pid', 'source.rcl']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose().catch(() => {}); }
    finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('resident HTTP startup removes its owned directory when process creation throws', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-startup-test-'));
  const previous = process.env.TMPDIR;
  const spawn = childProcess.spawn;
  const spawnError = Object.assign(new Error('worker process unavailable'), { code: 'EAGAIN' });
  let owned;
  try {
    process.env.TMPDIR = directory;
    t.mock.method(childProcess, 'spawn', (command, args, options) => {
      if (Array.isArray(args) && path.basename(args[0] ?? '') === 'resident-compiler-http-worker.mjs') {
        owned = args[1];
        assert.equal(path.dirname(owned), directory);
        assert.equal(fs.existsSync(owned), true);
        throw spawnError;
      }
      return spawn(command, args, options);
    });
    syncBuiltinESMExports();
    await assert.rejects(createResidentCompilerHttpTarget({ host: 'linux' }), error => error === spawnError);
    assert.ok(owned);
    assert.equal(fs.existsSync(owned), false);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('resident HTTP startup timeout reaps the host-owned C compiler', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-startup-build-timeout-'));
  const compiler = path.join(directory, 'cc');
  const marker = path.join(directory, 'cc.pid');
  const previous = Object.fromEntries(['TMPDIR', 'PATH', 'RCL_TEST_HTTP_CC_MARKER'].map(key => [key, process.env[key]]));
  const schedule = setTimeout;
  try {
    fs.writeFileSync(compiler, '#!/bin/sh\nprintf "%s\\n" "$$" > "$RCL_TEST_HTTP_CC_MARKER"\nkill -STOP "$$"\n', { mode: 0o700 });
    process.env.TMPDIR = directory;
    process.env.PATH = [directory, previous.PATH].filter(Boolean).join(path.delimiter);
    process.env.RCL_TEST_HTTP_CC_MARKER = marker;
    t.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) =>
      schedule(callback, milliseconds === 135_000 ? 1500 : milliseconds, ...args));
    await assert.rejects(createResidentCompilerHttpTarget({ host: 'linux' }), error => {
      assert.equal(error.message, 'RCLC_HTTP_READY_TIMEOUT');
      const pid = Number(fs.readFileSync(marker, 'utf8'));
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.deepEqual(error.buildExit, { pid, code: null, signal: 'SIGKILL' });
      assert.equal(error.workerExit.signal, 'SIGKILL');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      return true;
    });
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
        const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
        if (args.includes(compiler)) process.kill(pid, 'SIGKILL');
      } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('resident HTTP shutdown keeps the acknowledgement and bounds worker exit', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-shutdown-timeout-'));
  const previousTmp = process.env.TMPDIR;
  const preload = path.join(directory, 'stay-open.mjs');
  const spawn = childProcess.spawn;
  const schedule = setTimeout;
  let target;
  try {
    process.env.TMPDIR = directory;
    fs.writeFileSync(preload, "import http from 'node:http';\nhttp.Server.prototype.close = function () { return this; };\n");
    t.mock.method(childProcess, 'spawn', (program, args, options) => {
      if (path.basename(args?.[0] ?? '') !== 'resident-compiler-http-worker.mjs') return spawn(program, args, options);
      return spawn(program, ['--import', preload, ...args], options);
    });
    syncBuiltinESMExports();
    target = await createResidentCompilerHttpTarget({ host: 'linux' });
    t.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) =>
      schedule(callback, milliseconds === 10_000 ? 1000 : milliseconds, ...args));
    const serverPid = target.binding.serverPid, compilerPid = target.binding.compiler.pid;
    await assert.rejects(target.dispose(), error => {
      assert.equal(error.code, 'RCLC_HTTP_SHUTDOWN_TIMEOUT');
      assert.deepEqual(error.workerExit, { pid: serverPid, code: null, signal: 'SIGKILL' });
      assert.deepEqual(error.httpTrace.reply.compilerExit, { pid: compilerPid, code: 0, signal: null });
      assert.deepEqual(error.compilerExit, error.httpTrace.reply.compilerExit);
      return true;
    });
    for (const pid of [serverPid, compilerPid]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.deepEqual(fs.readdirSync(directory), ['stay-open.mjs']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose().catch(() => {}); }
    finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('resident HTTP host reaps the compiler and VM after forcing a paused worker to exit', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-paused-worker-'));
  const previousTmp = process.env.TMPDIR;
  const mode = path.join(directory, 'mode');
  const marker = path.join(directory, 'vm.pid');
  const artifact = path.join(directory, 'spin.rbc');
  const vm = path.resolve(import.meta.dirname, '../native/linux/rclvm');
  const schedule = setTimeout;
  const timeout = AbortSignal.timeout;
  let target;
  try {
    process.env.TMPDIR = directory;
    const source = fs.readFileSync(new URL('../examples/runtime-hosts/realtime-spin-control.rcl', import.meta.url), 'utf8');
    fs.writeFileSync(artifact, compileRealityToBytecode(source));
    fs.writeFileSync(mode, 'pause');
    t.mock.method(childProcess, 'execFile', observeBoundNativeVm(childProcess.execFile, vm, mode, marker));
    syncBuiltinESMExports();
    target = await createResidentCompilerHttpTarget({ host: 'linux' });
    const server = target.binding.serverPid, compiler = target.binding.compiler.pid;
    const stat = fs.readFileSync('/proc/' + compiler + '/stat', 'utf8').split(') ').at(-1).split(' ');
    assert.equal(Number(stat[1]), process.pid);
    t.mock.method(globalThis, 'setTimeout', (callback, milliseconds, ...args) =>
      schedule(callback, milliseconds === 10_000 ? 1000 : milliseconds, ...args));
    t.mock.method(AbortSignal, 'timeout', milliseconds => timeout(milliseconds === 300_000 ? 1800 : milliseconds));
    const executing = target.execute(artifact, compileReality(source).programRoot);
    void executing.catch(() => {});
    const dispatched = performance.now() + 1500;
    while (!fs.existsSync(marker) && performance.now() < dispatched) await delay(20);
    const pid = Number(fs.readFileSync(marker, 'utf8'));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    process.kill(server, 'SIGSTOP');
    await assert.rejects(executing, { name: 'TimeoutError' });
    await assert.rejects(target.dispose(), error => {
      assert.equal(error.code, 'RCLC_HTTP_SHUTDOWN_TIMEOUT');
      assert.deepEqual(error.workerExit, { pid: server, code: null, signal: 'SIGKILL' });
      assert.deepEqual(error.compilerExit, { pid: compiler, code: null, signal: 'SIGKILL' });
      assert.deepEqual(error.vmExit, { pid, code: null, signal: 'SIGKILL' });
      return true;
    });
    for (const exited of [server, compiler, pid]) assert.throws(() => process.kill(exited, 0), { code: 'ESRCH' });
    assert.deepEqual(fs.readdirSync(directory).sort(), ['mode', 'spin.rbc', 'vm.pid']);
  } finally {
    try { await target?.dispose().catch(() => {}); }
    finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('authenticated HTTP worker self-compiles dynamic generations, owns native execution and recovers after rejection',{
  skip:!linuxHost&&process.platform!=='win32',
},async(t)=>{
  const target=await createResidentCompilerHttpTarget({host:linuxHost?'linux':'windows'});
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-http-compiler-test-'));
  const compilerPid = target.binding.compiler.pid;
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost){
      fs.writeFileSync(source,readSelfHostedCompilerSource());
      assert.equal(target.binding.compiler.platform,'linux');
      assert.equal(target.binding.vm.path,'native/linux/rclvm');
      assert.match(target.binding.vm.sourceRoot,/^[0-9a-f]{64}$/u);
    }
    const active=target.compile(seed,source,path.join(directory,'c1.rbc'));await assert.rejects(()=>target.compile(seed,source),/RCLC_HTTP_BACKPRESSURE/u);
    const first=await active;assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    const second=await target.compile(path.join(directory,'c1.rbc'),source);assert.deepEqual(second.bytecode,first.bytecode);assert.equal(second.nativeCompilerTrace.nativePid,first.nativeCompilerTrace.nativePid);assert.equal(second.nativeCompilerTrace.instance,first.nativeCompilerTrace.instance);
    const denied=await target.verifyUnauthorizedRejection();assert.equal(denied.status,403);
    const file=path.join(directory,'case.rcl'),text='reality HttpCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);
    const seedCopy = path.join(directory, 'seed.rbc');
    fs.copyFileSync(seed, seedCopy);
    for (const output of [file, seedCopy]) {
      await assert.rejects(() => target.compile(seedCopy, file, output), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    }
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(fs.readFileSync(seedCopy), fs.readFileSync(seed));
    if (linuxHost) {
      await t.test('rejects an input hard link created during bytecode staging', async t => {
        const output = path.join(directory, 'late-output.rbc');
        const open = fs.openSync;
        let linked = false;
        t.mock.method(fs, 'openSync', (filename, ...options) => {
          if (!linked && typeof filename === 'string' && path.dirname(filename) === directory
            && path.basename(filename).startsWith('.rcl-output-')) {
            fs.linkSync(file, output);
            linked = true;
          }
          return open(filename, ...options);
        });
        try {
          await assert.rejects(target.compile(seed, file, output), error => {
            assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
            assert.equal(error.nativeCompilerTrace.metrics.status, 'ok');
            assert.equal(error.httpTrace.status, 200);
            return true;
          });
          assert.equal(linked, true);
          assert.equal(fs.statSync(output).ino, fs.statSync(file).ino);
          assert.equal(fs.readFileSync(output, 'utf8'), text);
          assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
        } finally { t.mock.restoreAll(); }
      });
      const vm = target.binding.vm;
      const vmPath = vm.path;
      const vmOutput = path.join(directory, 'vm-output.rbc');
      fs.linkSync(path.resolve(vmPath), vmOutput);
      vm.path = 'different-caller-path';
      try {
        await assert.rejects(target.compile(seed, file, vmOutput), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
        assert.equal(fs.statSync(vmOutput).ino, fs.statSync(path.resolve(vmPath)).ino);
      } finally { vm.path = vmPath; }
      const executable = fs.readlinkSync('/proc/' + compilerPid + '/exe');
      const executableAlias = path.join(directory, 'rclcd-alias');
      fs.linkSync(executable, executableAlias);
      for (const output of [executable, executableAlias]) {
        await assert.rejects(target.compile(seed, file, output), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
      }
      assert.equal(fs.statSync(executableAlias).ino, fs.statSync(executable).ino);
      assert.equal(createHash('sha256').update(fs.readFileSync(executable)).digest('hex'), target.binding.compiler.binary.sha256);
    }
    const unavailableOutput = path.join(directory, 'uncreated', 'output.rbc');
    target.binding.compiler.pid = compilerPid + 1;
    try {
      const recovered = await target.compile(seed, file);
      assert.equal(recovered.nativeCompilerTrace.nativePid, compilerPid);
      assert.deepEqual(recovered.bytecode, compileRealityToBytecode(text));
      await assert.rejects(target.compile(seed, file, unavailableOutput), error => {
        assert.equal(error.code, 'ENOENT');
        assert.equal(error.httpTrace.route, '/compile');
        assert.equal(error.httpTrace.status, 200);
        assert.equal(error.nativeCompilerTrace.nativePid, compilerPid);
        assert.equal(error.nativeCompilerTrace.metrics.status, 'ok');
        assert.deepEqual(error.httpTrace.reply.nativeCompilerTrace, error.nativeCompilerTrace);
        return true;
      });
      assert.equal(fs.existsSync(unavailableOutput), false);
    } finally { target.binding.compiler.pid = compilerPid; }
    const artifact=file+'.rbc',compiled=await target.compile(seed,file,artifact);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));
    const executed=await target.execute(artifact,compileReality(text).programRoot);assert.equal(executed.result.state.value,11);assert.equal(executed.nativeExecutionTrace.status,0);
    const unicodeSource = 'reality Reply { facet value : Text = "\uFFFD" }';
    const unicodeRoot = compileReality(unicodeSource).programRoot;
    const unicode = path.join(directory, 'unicode.rbc');
    fs.writeFileSync(unicode, compileRealityToBytecode(unicodeSource));
    assert.equal((await target.execute(unicode, unicodeRoot)).result.state.value, '\uFFFD');
    const fetchResponse = globalThis.fetch;
    let fault = 'utf8';
    const intercept = t.mock.method(globalThis, 'fetch', async (...args) => {
      const response = await fetchResponse(...args);
      if (args[0] !== target.binding.endpoint + '/execute') return response;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (fault === 'utf8') {
        const scalar = Buffer.from('\uFFFD');
        const index = bytes.indexOf(scalar);
        assert.ok(index >= 0);
        const corrupt = Buffer.concat([bytes.subarray(0, index), Buffer.from([0x80]), bytes.subarray(index + scalar.length)]);
        return new Response(corrupt, { status: response.status });
      }
      const payload = JSON.parse(bytes.toString('utf8'));
      if (fault === 'state') payload.result.state.value = 'changed in transit';
      if (fault === 'metrics') payload.result.metrics.instructions++;
      if (fault === 'stdout') payload.nativeExecutionTrace.stdout += ' ';
      if (fault === 'command') payload.nativeExecutionTrace.command = path.join(directory, 'vm-substitute');
      if (fault === 'input') payload.nativeExecutionTrace.args[0] = path.join(directory, path.basename(payload.nativeExecutionTrace.args[0]));
      if (fault === 'pid') payload.nativeExecutionTrace.pid++;
      return new Response(JSON.stringify(payload), { status: response.status });
    });
    try {
      await assert.rejects(() => target.execute(unicode, unicodeRoot), { code: 'RCLC_HTTP_REPLY_UTF8_INVALID' });
      fault = 'state';
      await assert.rejects(() => target.execute(unicode, unicodeRoot), { code: 'RCL_NATIVE_STATE_ROOT_MISMATCH' });
      for (fault of ['metrics', 'stdout', 'command', 'input', ...(linuxHost ? ['pid'] : [])]) {
        await assert.rejects(target.execute(unicode, unicodeRoot), error => {
          assert.equal(error.code, 'RCLC_HTTP_EXECUTE_BINDING');
          assert.equal(error.httpTrace.route, '/execute');
          assert.equal(error.httpTrace.status, 200);
          assert.equal(error.nativeExecutionTrace, error.httpTrace.reply.nativeExecutionTrace);
          return true;
        });
      }
    } finally { intercept.mock.restore(); }
    const staged=executed.nativeExecutionTrace.args[0],workspace=path.dirname(path.dirname(staged));
    assert.equal(fs.existsSync(path.dirname(staged)),false);
    assert.deepEqual(fs.readdirSync(workspace),[]);
    await assert.rejects(()=>target.execute(artifact,'0'.repeat(64)),{code:'RCLC_HTTP_REQUEST_FAILED'});
    fs.writeFileSync(file,Buffer.from([0xc0,0x80]));
    await assert.rejects(()=>target.compile(seed,file,artifact),/RCLC_HTTP_SOURCE_UTF8/u);
    assert.deepEqual(fs.readFileSync(artifact),compiled.bytecode);
    fs.writeFileSync(file,'realty Invalid {}');await assert.rejects(()=>target.compile(seed,file),/RCL_SEMANTIC_ASSERT/u);
    fs.writeFileSync(file,text);assert.deepEqual((await target.compile(seed,file)).bytecode,compiled.bytecode);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(()=>target.compile(corrupt,file),/RCL_NATIVE_TRUNCATED/u);
    assert.deepEqual(fs.readdirSync(workspace),[]);
    target.binding.compiler.pid = compilerPid + 1;
    try {
      const accepted=target.compile(seed,file),closing=target.dispose();
      assert.equal(target.dispose(),closing);
      await assert.rejects(()=>target.compile(seed,file),/RCLC_HTTP_CLOSED/u);
      assert.deepEqual((await accepted).bytecode,compiled.bytecode);
      const exit=await closing;
      assert.equal(exit.code,0);
      assert.equal(exit.compilerExit.code,0);
      assert.equal(exit.compilerExit.pid,compilerPid);
    } finally { target.binding.compiler.pid = compilerPid; }
  }finally{
    try{await target.dispose();}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});

test('resident HTTP worker verifies VM binding and preserves rejected execution evidence', { skip: !linuxHost }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-http-vm-binding-test-'));
  const previousTmp = process.env.TMPDIR;
  const mode = path.join(directory, 'mode');
  const dispatch = path.join(directory, 'dispatch');
  const preload = new URL('./fixtures/bound-native-vm-probe.mjs', import.meta.url).href;
  const bytecode = path.join(directory, 'program.rbc');
  const nativeVm = path.resolve(import.meta.dirname, '../native/linux/rclvm');
  const source = 'reality HttpBoundVm { facet value : Number = 17 }';
  const root = compileReality(source).programRoot;
  let target;
  try {
    process.env.TMPDIR = directory;
    fs.writeFileSync(mode, 'normal');
    fs.writeFileSync(dispatch, '');
    fs.writeFileSync(bytecode, compileRealityToBytecode(source));
    t.mock.method(childProcess, 'execFile', observeBoundNativeVm(childProcess.execFile, nativeVm, mode, dispatch));
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (command, args, options) => {
      const worker = Array.isArray(args) && path.basename(args[0] ?? '') === 'resident-compiler-http-worker.mjs';
      if (!worker) return spawn(command, args, options);
      return spawn(command, ['--import', preload, ...args], { ...options, env: {
        ...options.env,
        RCL_TEST_BOUND_VM_PATH: nativeVm,
        RCL_TEST_BOUND_VM_MODE: mode,
        RCL_TEST_BOUND_VM_DISPATCH: dispatch,
        RCL_TEST_BOUND_VM_HOST_OWNED: '1',
      } });
    });
    syncBuiltinESMExports();
    target = await createResidentCompilerHttpTarget({ host: 'linux' });

    fs.writeFileSync(mode, 'before');
    await assert.rejects(target.execute(bytecode, root), error => {
      assert.equal(error.code, 'RCLC_HTTP_VM_BINARY_BINDING');
      assert.equal(error.httpTrace.reply.nativeExecutionTrace, null);
      return true;
    });
    assert.equal(fs.readFileSync(dispatch, 'utf8'), '');

    fs.writeFileSync(mode, 'after');
    await assert.rejects(target.execute(bytecode, root), error => {
      assert.equal(error.code, 'RCLC_HTTP_VM_BINARY_BINDING');
      const trace = error.httpTrace.reply.nativeExecutionTrace;
      assert.equal(trace.status, 0);
      assert.match(trace.stdoutHash, /^[0-9a-f]{64}$/u);
      assert.equal(fs.existsSync(trace.args[0]), false);
      return true;
    });
    assert.equal(fs.readFileSync(dispatch, 'utf8'), 'x');

    for (const [fault, code] of [['invalid-utf8', 'RCLC_HTTP_NATIVE_UTF8_INVALID'], ['state-root', 'RCL_NATIVE_STATE_ROOT_MISMATCH']]) {
      await t.test(`keeps process evidence for ${fault}`, async () => {
        fs.writeFileSync(mode, fault);
        await assert.rejects(target.execute(bytecode, root), error => {
          assert.equal(error.code, code);
          const trace = error.httpTrace.reply.nativeExecutionTrace;
          assert.equal(trace.status, 0);
          assert.ok(trace.pid > 0);
          assert.match(trace.stdoutHash, /^[0-9a-f]{64}$/u);
          assert.equal(fs.existsSync(trace.args[0]), false);
          return true;
        });
      });
    }
    fs.writeFileSync(mode, 'normal');
    assert.equal((await target.execute(bytecode, root)).result.state.value, 17);
    assert.equal(fs.readFileSync(dispatch, 'utf8'), 'xxxx');
    await t.test('cancels a disconnected VM and allows shutdown during active execution', async t => {
      const spin = path.join(directory, 'spin.rbc');
      const spinSource = fs.readFileSync(new URL('../examples/runtime-hosts/realtime-spin-control.rcl', import.meta.url), 'utf8');
      fs.writeFileSync(spin, compileRealityToBytecode(spinSource));
      const spinRoot = compileReality(spinSource).programRoot;
      const timeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', milliseconds => timeout(milliseconds === 300_000 ? 1500 : milliseconds));
      let vmPid, pendingResponse;
      async function timeOutExecution() {
        fs.rmSync(dispatch, { force: true });
        fs.writeFileSync(mode, 'pause');
        await assert.rejects(target.execute(spin, spinRoot), { name: 'TimeoutError' });
        vmPid = Number(fs.readFileSync(dispatch, 'utf8'));
        assert.ok(Number.isSafeInteger(vmPid) && vmPid > 0);
      }
      try {
        await timeOutExecution();
        const deadline = performance.now() + 2500;
        while (performance.now() < deadline) {
          if (!fs.existsSync('/proc/' + vmPid) && !(await target.inspectHealth()).reply.busy) break;
          await delay(20);
        }
        assert.throws(() => process.kill(vmPid, 0), { code: 'ESRCH' });
        fs.writeFileSync(mode, 'normal');
        assert.equal((await target.execute(bytecode, root)).result.state.value, 17);

        const fetchResponse = globalThis.fetch;
        t.mock.method(globalThis, 'fetch', (url, options) => {
          if (url !== target.binding.endpoint + '/execute') return fetchResponse(url, options);
          pendingResponse = fetchResponse(url, { ...options, signal: undefined })
            .then(async response => ({ status: response.status, reply: await response.json() }));
          void pendingResponse.catch(() => {});
          return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          });
        });
        await timeOutExecution();
        process.kill(vmPid, 0);
        const ended = await target.dispose();
        assert.deepEqual(ended.compilerExit, { code: 0, signal: null, pid: target.binding.compiler.pid });
        const { status, reply } = await pendingResponse;
        assert.equal(status, 400);
        assert.equal(reply.nativeExecutionTrace.pid, vmPid);
        assert.equal(reply.nativeExecutionTrace.signal, 'SIGKILL');
        assert.throws(() => process.kill(vmPid, 0), { code: 'ESRCH' });
        assert.throws(() => process.kill(ended.compilerExit.pid, 0), { code: 'ESRCH' });
        assert.equal(fs.existsSync(reply.nativeExecutionTrace.args[0]), false);
        assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('rcl-')));
      } finally {
        if (vmPid && fs.existsSync('/proc/' + vmPid + '/cmdline')) {
          const program = fs.readFileSync('/proc/' + vmPid + '/cmdline', 'utf8').split('\0');
          if (program[0] === nativeVm && program[1]?.startsWith(directory + path.sep)) process.kill(vmPid, 'SIGKILL');
        }
      }
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});
