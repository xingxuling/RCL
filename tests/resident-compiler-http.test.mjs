import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {createResidentCompilerHttpTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';

const linuxHost=process.platform==='linux'&&process.arch==='x64';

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
      const vm = target.binding.vm;
      const vmPath = vm.path;
      const vmOutput = path.join(directory, 'vm-output.rbc');
      fs.linkSync(path.resolve(vmPath), vmOutput);
      vm.path = 'different-caller-path';
      try {
        await assert.rejects(target.compile(seed, file, vmOutput), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
        assert.equal(fs.statSync(vmOutput).ino, fs.statSync(path.resolve(vmPath)).ino);
      } finally { vm.path = vmPath; }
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
      payload.result.state.value = 'changed in transit';
      return new Response(JSON.stringify(payload), { status: response.status });
    });
    try {
      await assert.rejects(() => target.execute(unicode, unicodeRoot), { code: 'RCLC_HTTP_REPLY_UTF8_INVALID' });
      fault = 'state';
      await assert.rejects(() => target.execute(unicode, unicodeRoot), { code: 'RCL_NATIVE_STATE_ROOT_MISMATCH' });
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
  const mode = path.join(directory, 'mode');
  const dispatch = path.join(directory, 'dispatch');
  const preload = path.join(directory, 'probe.mjs');
  const bytecode = path.join(directory, 'program.rbc');
  const nativeVm = path.resolve(import.meta.dirname, '../native/linux/rclvm');
  const source = 'reality HttpBoundVm { facet value : Number = 17 }';
  const root = compileReality(source).programRoot;
  let target;
  try {
    fs.writeFileSync(mode, 'normal');
    fs.writeFileSync(dispatch, '');
    fs.writeFileSync(bytecode, compileRealityToBytecode(source));
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      "import childProcess from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const vm = ' + JSON.stringify(nativeVm) + ';',
      'const modeFile = ' + JSON.stringify(mode) + ';',
      'const dispatchFile = ' + JSON.stringify(dispatch) + ';',
      'const read = fs.readFileSync, exec = childProcess.execFile;',
      "const mode = () => read(modeFile, 'utf8');",
      'let finished = false;',
      'fs.readFileSync = (file, ...args) => {',
      "  if (file === vm && (mode() === 'before' || (mode() === 'after' && finished))) return Buffer.from('different VM bytes');",
      '  return read(file, ...args);',
      '};',
      'childProcess.execFile = (command, args, options, callback) => {',
      '  if (command !== vm) return exec(command, args, options, callback);',
      "  fs.appendFileSync(dispatchFile, 'x');",
      '  return exec(command, args, options, (error, stdout, stderr) => {',
      '    const fault = mode();',
      "    if (fault === 'after') finished = true;",
      "    if (fault === 'invalid-utf8') stdout = Buffer.concat([stdout, Buffer.from([0x80])]);",
      "    if (fault === 'state-root') stdout = Buffer.from(JSON.stringify({ ...JSON.parse(stdout), stateRoot: '0'.repeat(64) }));",
      '    callback(error, stdout, stderr);',
      '  });',
      '};',
      'syncBuiltinESMExports();',
    ].join('\n'));
    const spawn = childProcess.spawn;
    t.mock.method(childProcess, 'spawn', (command, args, options) => {
      const worker = Array.isArray(args) && path.basename(args[0] ?? '') === 'resident-compiler-http-worker.mjs';
      return spawn(command, worker ? ['--import', preload, ...args] : args, options);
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
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    try { await target?.dispose(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }
});
