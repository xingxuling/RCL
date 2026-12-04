import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {PassThrough, Writable} from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLinuxResidentCompiler,createResidentSequenceCompiler} from '../src/index.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';

const linuxHost=process.platform==='linux';
test('resident native compiler reuses its C ABI instance, self-compiles and recovers after rejected requests',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const compiler=await (linuxHost?createLinuxResidentCompiler():createResidentSequenceCompiler());
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-resident-test-'));
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    if(linuxHost)fs.writeFileSync(source,readSelfHostedCompilerSource());
    const first=await compiler.compile(seed,source,path.join(directory,'c1.rbc'));assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    assert.deepEqual(JSON.parse(first.compilerTrace.replyLine),first.compilerTrace.metrics);
    assert.equal(JSON.parse(compiler.binding.readyReply).pid,first.compilerTrace.nativePid);
    const second=await compiler.compile(path.join(directory,'c1.rbc'),source);assert.deepEqual(second.bytecode,first.bytecode);assert.equal(second.compilerTrace.instance,first.compilerTrace.instance);assert.equal(second.compilerTrace.nativePid,first.compilerTrace.nativePid);
    const file=path.join(directory,'input.rcl'),text='reality ResidentArithmetic { facet value : Number = 9 + 2 facet label : Text = "😀" }';fs.writeFileSync(file,text);
    const active=compiler.compile(seed,file);await assert.rejects(()=>compiler.compile(seed,file),/RCLC_RESIDENT_BACKPRESSURE/u);assert.deepEqual((await active).bytecode,compileRealityToBytecode(text));
    const broken=path.join(directory,'broken.rcl');fs.writeFileSync(broken,'realty Invalid { facet value : Number = 1 }');await assert.rejects(()=>compiler.compile(seed,broken),/RCL_SEMANTIC_ASSERT/u);
    const scope=await compiler.verifyScopeRejection();assert.equal(scope.code,'RCLC_PROTOCOL_SCOPE');assert.equal(scope.pid,first.compilerTrace.nativePid);
    assert.equal(scope.token,compiler.binding.token);assert.equal(scope.request,second.compilerTrace.request+3);assert.equal(scope.instance,second.compilerTrace.instance);
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');await assert.rejects(()=>compiler.compile(corrupt,file),/RCL_NATIVE_TRUNCATED/u);
    assert.deepEqual((await compiler.compile(seed,file)).bytecode,compileRealityToBytecode(text));
  }finally{
    try{const exit=await compiler.dispose();assert.equal(exit.code,0);assert.equal(exit.signal,null);}
    finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
});

test('Windows resident host validates framed receipts and output before publication', { timeout: 10_000 }, async t => {
  const root = path.resolve(import.meta.dirname, '..');
  const manifest = path.join(root, 'native/sequence-compiler/build.json');
  const binary = path.join(root, 'native/sequence-compiler/rclcd.exe');
  const readFile = fs.readFileSync;
  const build = JSON.parse(readFile(manifest, 'utf8'));
  // Bind the simulated transport to current fixture inputs without changing the recorded Windows build.
  for (const entry of build.sourceBindings) {
    entry.sha256 = createHash('sha256').update(readFile(path.join(root, entry.path))).digest('hex');
  }
  let executableChanged = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === manifest) return JSON.stringify(build);
    if (file === binary && executableChanged) return Buffer.from('replacement executable');
    return readFile(file, ...args);
  });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-resident-transport-test-'));
  const source = path.join(directory, 'input.rcl');
  const seed = path.join(directory, 'compiler.rbc');
  const output = path.join(directory, 'out.rbc');
  const text = 'reality ResidentTransport { facet value : Text = "�" }';
  const bytecode = compileRealityToBytecode(text);
  const previous = Buffer.from('previous output');
  fs.writeFileSync(source, text);
  fs.writeFileSync(seed, bytecode);
  let fault, state;
  t.mock.method(childProcess, 'spawn', (executable, [work, token]) => {
    assert.equal(executable, binary);
    state = { work, killed: false, quitting: false, requests: 0 };
    if (fault === 'spawn') throw Object.assign(new Error('fixture could not start'), { code: 'EINVAL' });
    const child = new EventEmitter();
    child.pid = 8123;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    let closing = false;
    const close = signal => {
      if (closing) return;
      closing = true;
      setImmediate(() => {
        child.stdout.end();
        child.stderr.end();
        child.emit('close', signal ? null : 0, signal);
      });
    };
    child.kill = () => { state.killed = true; close('SIGTERM'); return true; };
    const send = reply => child.stdout.write(JSON.stringify(reply) + '\r\n');
    child.stdin = new Writable({ write(chunk, encoding, callback) {
      const command = chunk.toString('utf8').trimEnd();
      if (command === 'QUIT') {
        state.quitting = true;
        close(null);
      }
      else {
        const [verb, , , outputName] = command.split('\t');
        assert.equal(verb, 'COMPILE');
        const artifact = Buffer.from(bytecode);
        if (fault === 'artifact') artifact[0] = 0;
        fs.writeFileSync(path.join(work, outputName), artifact);
        const reply = { status: 'ok', pid: child.pid, request: ++state.requests, token, instance: 1,
          outputState: 'compiler.output', bytes: artifact.length, executedInstructions: 10, instructionBudget: 300_000_000,
          output: `${work}/${outputName}`, note: '�' };
        const wire = Buffer.from(JSON.stringify(reply) + '\r\n');
        const at = wire.indexOf(Buffer.from('�'));
        if (fault === 'utf8') child.stdout.write(Buffer.concat([wire.subarray(0, at), Buffer.from([0x80]), wire.subarray(at + 3)]));
        else if (fault === 'limit') {
          fs.writeFileSync(path.join(work, `${outputName}.tmp.${child.pid}.0`), 'partial native output');
          child.stdout.write(Buffer.alloc(1024 * 1024 + 1, 0x20));
          child.stdout.write(wire);
        }
        else {
          const deliver = () => {
            state.release = undefined;
            child.stdout.write(wire.subarray(0, at + 1));
            child.stdout.write(wire.subarray(at + 1));
          };
          if (fault === 'held') state.release = deliver;
          else deliver();
        }
      }
      callback();
    } });
    setImmediate(() => {
      if (fault === 'binary-drift') executableChanged = true;
      send({ status: 'ready', pid: child.pid, token, protocol: 'RCL_COMPILER_ABI_FILES_V1' });
    });
    return child;
  });
  syncBuiltinESMExports();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  async function open() {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try { return await createResidentSequenceCompiler(); }
    finally { Object.defineProperty(process, 'platform', platform); }
  }
  try {
    for (const [kind, code] of [['utf8', 'RCLC_RESIDENT_REPLY_UTF8_INVALID'], ['limit', 'RCLC_RESIDENT_REPLY_LIMIT']]) {
      await t.test(`rejects ${kind} transport failures and preserves the previous artifact`, async () => {
        fs.writeFileSync(output, previous);
        fault = kind;
        const compiler = await open();
        try {
          await assert.rejects(() => compiler.compile(seed, source, output), { code });
          assert.deepEqual(fs.readFileSync(output), previous);
          assert.equal(state.killed, true);
          assert.deepEqual(fs.readdirSync(state.work), []);
        } finally {
          if (state.killed) await assert.rejects(() => compiler.dispose(), /RCLC_RESIDENT_UNCLEAN_EXIT/u);
          else await compiler.dispose();
          assert.equal(fs.existsSync(state.work), false);
        }
      });
    }
    await t.test('rejects corrupt bytecode and accepts a subsequent valid reply', async () => {
      fs.writeFileSync(output, previous);
      const compiler = await open();
      try {
        fault = 'artifact';
        await assert.rejects(() => compiler.compile(seed, source, output), { code: 'RCLC_RESIDENT_OUTPUT_INVALID' });
        assert.deepEqual(fs.readFileSync(output), previous);
        assert.deepEqual(fs.readdirSync(state.work), []);
        fault = undefined;
        const accepted = await compiler.compile(seed, source, output);
        assert.deepEqual(accepted.bytecode, bytecode);
        assert.equal(accepted.compilerTrace.metrics.note, '�');
        assert.deepEqual(fs.readFileSync(output), bytecode);
        assert.deepEqual(fs.readdirSync(state.work), []);
      } finally { await compiler.dispose(); }
    });
    await t.test('waits for the accepted compile before shutting down and rejects new work', async () => {
      fault = 'held';
      const compiler = await open();
      const active = compiler.compile(seed, source, output);
      const shutdown = compiler.dispose();
      try {
        assert.equal(state.quitting, false);
        assert.equal(compiler.dispose(), shutdown);
        await assert.rejects(() => compiler.compile(seed, source, output), { code: 'RCLC_RESIDENT_CLOSED' });
        state.release();
        assert.deepEqual((await active).bytecode, bytecode);
        assert.equal((await shutdown).code, 0);
        assert.equal(state.quitting, true);
        assert.equal(fs.existsSync(state.work), false);
      } finally {
        state.release?.();
        await Promise.allSettled([active, shutdown]);
      }
    });
    await t.test('does not overwrite or remove a pre-existing staged file', async () => {
      fault = undefined;
      fs.writeFileSync(output, previous);
      const compiler = await open();
      const compilerName = `${createHash('sha256').update(bytecode).digest('hex')}.rbc`;
      const existing = path.join(state.work, compilerName);
      try {
        fs.writeFileSync(existing, 'existing staged file');
        await assert.rejects(() => compiler.compile(seed, source, output), { code: 'EEXIST' });
        assert.equal(fs.readFileSync(existing, 'utf8'), 'existing staged file');
        assert.deepEqual(fs.readdirSync(state.work), [compilerName]);
        assert.equal(state.requests, 0);
        assert.deepEqual(fs.readFileSync(output), previous);
        fs.rmSync(existing);
        assert.deepEqual((await compiler.compile(seed, source, output)).bytecode, bytecode);
        assert.deepEqual(fs.readdirSync(state.work), []);
      } finally { await compiler.dispose(); }
    });
    await t.test('preserves the framed compiler receipt if native output cleanup fails', async t => {
      fault = undefined;
      fs.writeFileSync(output, previous);
      const compiler = await open();
      const remove = fs.rmSync;
      t.mock.method(fs, 'rmSync', (file, options) => {
        if (path.dirname(file) === state.work && /^[0-9a-f-]{36}\.rbc$/u.test(path.basename(file))) {
          throw Object.assign(new Error('controlled native cleanup failure'), { code: 'EIO' });
        }
        return remove(file, options);
      });
      try {
        await assert.rejects(compiler.compile(seed, source, output), error => {
          assert.equal(error.code, 'RCLC_RESIDENT_NATIVE_STAGING_CLEANUP');
          assert.equal(error.compilerTrace.metrics.status, 'ok');
          assert.equal(error.compilerTrace.artifactHash, createHash('sha256').update(bytecode).digest('hex'));
          assert.equal(error.compilerTrace.nativePid, compiler.binding.pid);
          return true;
        });
        assert.deepEqual(fs.readFileSync(output), previous);
        assert.equal(fs.readdirSync(state.work).length, 1);
      } finally {
        t.mock.restoreAll();
        await compiler.dispose();
      }
    });
    await t.test('cleans its working directory when process creation throws', async () => {
      fault = 'spawn';
      try {
        await assert.rejects(open, { code: 'EINVAL' });
        assert.equal(fs.existsSync(state.work), false);
      } finally { fs.rmSync(state.work, { recursive: true, force: true }); }
    });
    await t.test('rejects executable drift during the startup handshake', async () => {
      fault = 'binary-drift';
      let unexpected;
      try {
        await assert.rejects(async () => { unexpected = await open(); }, { code: 'RCLC_RESIDENT_BINARY_BINDING' });
        assert.equal(state.killed, true);
        assert.equal(fs.existsSync(state.work), false);
      } finally {
        await unexpected?.dispose();
        executableChanged = false;
      }
    });
    await t.test('rejects invalid source UTF-8 before calling the resident compiler', async () => {
      fault = undefined;
      fs.writeFileSync(output, previous);
      const compiler = await open();
      try {
        fs.writeFileSync(source, Buffer.concat([Buffer.from(text), Buffer.from([0x80])]));
        await assert.rejects(() => compiler.compile(seed, source, output), { code: 'RCLC_RESIDENT_SOURCE_UTF8', filePath: source });
        assert.equal(state.requests, 0);
        assert.deepEqual(fs.readFileSync(output), previous);
        fs.writeFileSync(source, text);
        assert.deepEqual((await compiler.compile(seed, source, output)).bytecode, bytecode);
      } finally { await compiler.dispose(); }
    });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
