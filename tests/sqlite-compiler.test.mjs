import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {createSqliteCompilerTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode, decodeBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('SQLite removes native staging files after each compile or execute attempt', { skip: !linuxHost }, async t => {
  const target = await createSqliteCompilerTarget({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-sqlite-staging-test-'));
  const work = path.dirname(target.binding.database);
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const staged = () => fs.readdirSync(work).filter(name => /\.(?:rbc|rcl)(?:\.tmp\.[0-9]+\.[0-9]+)?$/u.test(name)).sort();
  const baseline = staged();
  const source = 'reality StagedFiles { facet value : Number = 42 }';
  const sourcePath = path.join(directory, 'source.rcl');
  const output = path.join(directory, 'output.rbc');
  const root = compileReality(source).programRoot;
  fs.writeFileSync(sourcePath, source);
  const compile = () => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, sourcePath, output);
  for (let iteration = 0; iteration < 3; iteration += 1) {
    const result = compile();
    assert.deepEqual(staged(), baseline);
    assert.deepEqual(target.inspectJob(result.transaction.id), result.transaction.persisted);
    assert.equal(target.execute(output, root).result.state.value, 42);
    assert.deepEqual(staged(), baseline);
  }
  fs.writeFileSync(sourcePath, 'realty Invalid {}');
  assert.throws(compile, /RCL_SEMANTIC_ASSERT/u);
  assert.deepEqual(staged(), baseline);
  assert.throws(() => target.execute(output, '0'.repeat(64)), /SOURCE_ROOT_MISMATCH/u);
  assert.deepEqual(staged(), baseline);

  fs.writeFileSync(sourcePath, source);
  const spawn = childProcess.spawnSync;
  let interruptedOutput;
  t.mock.method(childProcess, 'spawnSync', (executable, args, options) => {
    const result = spawn(executable, args, options);
    if (executable === target.binding.compiler.path && result.status === 0) {
      const outputName = options.input.split('\n', 1)[0].split('\t')[3];
      interruptedOutput = path.join(args[0], `${outputName}.tmp.${result.pid}.0`);
      fs.writeFileSync(interruptedOutput, 'incomplete native output');
      result.status = 1;
    }
    return result;
  });
  syncBuiltinESMExports();
  const before = target.inspectCounts();
  assert.throws(compile, /RCLC_SQLITE_COMPILER_EXIT/u);
  assert.ok(interruptedOutput);
  assert.deepEqual(staged(), baseline);
  assert.deepEqual(target.inspectCounts(), before);
  assert.deepEqual(fs.readFileSync(output), compileRealityToBytecode(source));
});

test('SQLite keeps the active connection when configuring a replacement fails', { skip: !linuxHost }, async t => {
  const target = await createSqliteCompilerTarget({ host: 'linux' });
  const { DatabaseSync } = await import('node:sqlite');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-sqlite-reopen-test-'));
  const source = 'reality ResumableDb { facet value : Number = 42 }';
  const artifact = path.join(directory, 'input.rbc');
  const root = compileReality(source).programRoot;
  fs.writeFileSync(artifact, compileRealityToBytecode(source));
  t.after(() => {
    t.mock.restoreAll();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const previous = target.execute(artifact, root);
  const before = target.inspectCounts();
  const register = DatabaseSync.prototype.function;
  const close = DatabaseSync.prototype.close;
  const closed = new Set();
  let candidate;
  t.mock.method(DatabaseSync.prototype, 'function', function (name, ...args) {
    if (name === 'rcl_execute') {
      candidate = this;
      throw Object.assign(new Error('fixture registration failed'), { code: 'RCL_REOPEN_FIXTURE' });
    }
    return register.call(this, name, ...args);
  });
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    closed.add(this);
    return close.call(this);
  });
  assert.throws(() => target.reopen(), { code: 'RCL_REOPEN_FIXTURE' });
  assert.ok(candidate);
  assert.deepEqual([...closed], [candidate]);
  assert.deepEqual(target.inspectCounts(), before);
  assert.deepEqual(target.inspectJob(previous.transaction.id), previous.transaction.persisted);
  assert.equal(target.execute(artifact, root).result.state.value, 42);

  t.mock.restoreAll();
  const reopened = target.reopen();
  assert.deepEqual(reopened.before, reopened.after);
  assert.equal(target.execute(artifact, root).result.state.value, 42);
});

test('SQLite functions self-compile supplied generations, persist jobs, rollback failures and recover after reopen',{skip:process.platform!=='win32'&&!linuxHost},async()=>{
  const target=await createSqliteCompilerTarget(linuxHost?{host:'linux'}:undefined);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-sqlite-compiler-test-'));
  const committed=r=>{
    assert.equal(r.transaction.completion,'COMMIT');assert.equal(r.transaction.sqlInvocations,1);assert.equal(r.transaction.after.jobs,r.transaction.before.jobs+1);
    assert.deepEqual(target.inspectJob(r.transaction.id),r.transaction.persisted);assert.equal(r.nativeTrace.status,0);assert.equal(r.nativeTrace.signal,null);
    assert.equal(r.nativeTrace.exitObservedBeforeSqlReturn,true);assert.throws(()=>process.kill(r.nativeTrace.pid,0),e=>e.code==='ESRCH');
  };
  const rolled=e=>{assert.equal(e.transaction.completion,'ROLLBACK');assert.equal(e.transaction.sqlInvocations,1);assert.deepEqual(e.transaction.before,e.transaction.after);assert.equal(e.transaction.persisted,null);assert.equal(target.inspectJob(e.transaction.id),null);assert.equal(e.nativeTrace.status,0);assert.equal(e.nativeTrace.signal,null);assert.equal(e.nativeTrace.exitObservedBeforeSqlReturn,true);assert.throws(()=>process.kill(e.nativeTrace.pid,0),error=>error.code==='ESRCH');return true;};
  try{
    const seed=linuxHost?DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH:path.resolve('selfhost/variants/utf16-columns/compiler.rbc');
    const source=linuxHost?path.join(directory,'current-compiler.rcl'):path.resolve('selfhost/variants/utf16-columns/compiler.rcl');
    const firstOutput=path.join(directory,'c1.rbc');
    if(linuxHost){
      fs.writeFileSync(source,readSelfHostedCompilerSource());
      assert.equal(target.binding.vm.path,'native/linux/rclvm');
      assert.match(target.binding.vm.sourceRoot,/^[0-9a-f]{64}$/u);
    }
    const first=target.compile(seed,source,firstOutput);committed(first);assert.deepEqual(first.bytecode,fs.readFileSync(seed));
    if(linuxHost)assert.equal(first.nativeTrace.command,target.binding.compiler.path);
    const next=target.compile(firstOutput,source);committed(next);assert.deepEqual(next.bytecode,first.bytecode);
    const file=path.join(directory,'case.rcl'),text='reality SqliteCompiler { facet value : Number = 9 + 2 }';fs.writeFileSync(file,text);
    const beforeAlias = target.inspectCounts();
    assert.throws(() => target.compile(firstOutput, file, file), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.throws(() => target.compile(firstOutput, file, firstOutput), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(fs.readFileSync(firstOutput), first.bytecode);
    assert.deepEqual(target.inspectCounts(), beforeAlias);
    const compiled=target.compile(seed,file,file+'.rbc');committed(compiled);assert.deepEqual(compiled.bytecode,compileRealityToBytecode(text));
    const run=target.execute(file+'.rbc',compileReality(text).programRoot);committed(run);assert.equal(run.result.state.value,11);
    const persisted=target.inspectJob(first.transaction.id);const reopened=target.reopen();assert.deepEqual(reopened.before,reopened.after);assert.deepEqual(target.inspectJob(first.transaction.id),persisted);
    const beforeUtf8=target.inspectCounts();fs.appendFileSync(file,Buffer.from([0x80]));
    assert.throws(()=>target.compile(seed,file,firstOutput),/RCLC_SQLITE_SOURCE_UTF8/u);assert.deepEqual(target.inspectCounts(),beforeUtf8);
    fs.writeFileSync(file,'reality RollbackNewArtifact { facet value : Number = 47 }');assert.throws(()=>target.compile(seed,file,firstOutput,{expectedArtifactHash:'0'.repeat(64)}),e=>rolled(e)&&/EXPECTED_ARTIFACT_MISMATCH/u.test(e.message));
    assert.deepEqual(fs.readFileSync(firstOutput),first.bytecode);
    fs.writeFileSync(file,'realty Invalid {}');assert.throws(()=>target.compile(seed,file),e=>rolled(e)&&/RCL_SEMANTIC_ASSERT/u.test(e.message));
    const corrupt=path.join(directory,'corrupt.rbc');fs.writeFileSync(corrupt,'RCLB');fs.writeFileSync(file,text);assert.throws(()=>target.compile(corrupt,file),e=>rolled(e)&&/RCL_NATIVE_TRUNCATED/u.test(e.message));
    assert.throws(()=>target.execute(file+'.rbc','0'.repeat(64)),e=>rolled(e)&&/SOURCE_ROOT_MISMATCH/u.test(e.message));
    const recovered=target.compile(seed,source);committed(recovered);assert.deepEqual(recovered.bytecode,first.bytecode);
    target.dispose();assert.throws(()=>target.inspectCounts(),/RCLC_SQLITE_CLOSED/u);
  }finally{target.dispose();assert.equal(path.dirname(path.resolve(directory)),path.resolve(os.tmpdir()));assert.ok(path.basename(directory).startsWith('rcl-sqlite-compiler-test-'));fs.rmSync(directory,{recursive:true,force:true});}
});

test('SQLite verifies stored artifacts and source text before using their hash keys', { skip: !linuxHost }, async t => {
  const target = await createSqliteCompilerTarget({ host: 'linux' });
  const { DatabaseSync } = await import('node:sqlite');
  const database = new DatabaseSync(target.binding.database);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-sqlite-stored-values-'));
  t.after(() => {
    database.close();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const source = 'reality StoredValues { facet value : Number = 5 }';
  const file = path.join(directory, 'source.rcl');
  const artifact = path.join(directory, 'input.rbc');
  const output = path.join(directory, 'out.rbc');
  const previous = Buffer.from('previous output');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(file, source);
  const compile = dest => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, file, dest);
  const { bytecode } = compile(artifact);
  const decoded = decodeBytecode(bytecode);
  const mutated = Buffer.from(bytecode);
  const numbersOffset = mutated.length - decoded.instructions.length * 16 - decoded.numbers.length * 8;
  assert.deepEqual(decoded.numbers, [5]);
  mutated.writeDoubleLE(99, numbersOffset);
  const storeArtifact = bytes => database.prepare('UPDATE artifacts SET bytecode=? WHERE hash=?').run(bytes, digest(bytecode));
  const storeSource = text => database.prepare('UPDATE sources SET source=? WHERE hash=?').run(text, digest(source));
  const before = target.inspectCounts();
  const rejects = (code, dispatched) => error => {
    assert.equal(error.code, code);
    assert.equal(error.transaction.completion, 'ROLLBACK');
    assert.equal(error.transaction.persisted, null);
    if (dispatched) assert.equal(error.nativeTrace.status, 0);
    else assert.equal(error.nativeTrace, null);
    return true;
  };
  await t.test('rejects an altered program before native execution', () => {
    storeArtifact(mutated);
    try {
      assert.throws(() => target.execute(artifact, decoded.sourceRoot), rejects('RCLC_SQLITE_ARTIFACT_HASH_MISMATCH', false));
      assert.deepEqual(target.inspectCounts(), before);
    } finally { storeArtifact(bytecode); }
  });
  await t.test('rejects altered source text before native compilation', () => {
    fs.writeFileSync(output, previous);
    storeSource(source.replace('5', '99'));
    try {
      assert.throws(() => compile(output), rejects('RCLC_SQLITE_SOURCE_HASH_MISMATCH', false));
      assert.deepEqual(target.inspectCounts(), before);
      assert.deepEqual(fs.readFileSync(output), previous);
    } finally { storeSource(source); }
  });
  await t.test('rejects an altered stored result after native compilation', () => {
    fs.writeFileSync(output, previous);
    storeArtifact(mutated);
    try {
      assert.throws(() => compile(output), rejects('RCLC_SQLITE_ARTIFACT_HASH_MISMATCH', true));
      assert.deepEqual(target.inspectCounts(), before);
      assert.deepEqual(fs.readFileSync(output), previous);
    } finally { storeArtifact(bytecode); }
  });
  await t.test('returns the committed snapshot even when another connection changes the row immediately after commit', caseTest => {
    const exec = DatabaseSync.prototype.exec;
    const extraHash = digest(mutated);
    let changed = false;
    caseTest.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      const result = exec.call(this, sql);
      if (!changed && sql === 'COMMIT' && this !== database) {
        changed = true;
        storeArtifact(mutated);
        database.prepare('INSERT INTO artifacts(hash,bytecode) VALUES (?,?)').run(extraHash, mutated);
      }
      return result;
    });
    try {
      const result = compile(output);
      assert.equal(changed, true);
      assert.equal(result.transaction.completion, 'COMMIT');
      assert.equal(result.transaction.persisted.outputHash, digest(bytecode));
      assert.equal(result.transaction.after.artifacts, before.artifacts);
      assert.equal(target.inspectCounts().artifacts, before.artifacts + 1);
      assert.equal(target.inspectJob(result.transaction.id).outputHash, extraHash);
      assert.deepEqual(result.bytecode, bytecode);
      assert.deepEqual(fs.readFileSync(output), bytecode);
    } finally {
      caseTest.mock.restoreAll();
      storeArtifact(bytecode);
      database.prepare('DELETE FROM artifacts WHERE hash=?').run(extraHash);
    }
  });
  await t.test('reports only the rolled-back job when a second connection immediately writes', caseTest => {
    const exec = DatabaseSync.prototype.exec;
    const counts = target.inspectCounts();
    const extraHash = digest(mutated);
    let changed = false;
    caseTest.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      const result = exec.call(this, sql);
      if (!changed && sql === 'ROLLBACK' && this !== database) {
        changed = true;
        database.prepare('INSERT INTO artifacts(hash,bytecode) VALUES (?,?)').run(extraHash, mutated);
      }
      return result;
    });
    try {
      assert.throws(() => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, file, output, {
        expectedArtifactHash: '0'.repeat(64),
      }), error => {
        assert.match(error.message, /EXPECTED_ARTIFACT_MISMATCH/u);
        assert.equal(error.transaction.completion, 'ROLLBACK');
        assert.deepEqual(error.transaction.before, counts);
        assert.deepEqual(error.transaction.after, counts);
        assert.equal(error.transaction.persisted, null);
        return true;
      });
      assert.equal(changed, true);
      assert.equal(target.inspectCounts().artifacts, counts.artifacts + 1);
    } finally {
      caseTest.mock.restoreAll();
      database.prepare('DELETE FROM artifacts WHERE hash=?').run(extraHash);
    }
  });
  await t.test('reports a committed compile when filesystem publication fails', () => {
    const blocked = path.join(directory, 'directory-instead-of-output');
    fs.mkdirSync(blocked);
    const counts = target.inspectCounts();
    assert.throws(() => compile(blocked), error => {
      assert.equal(error.code, 'EISDIR');
      assert.equal(error.transaction.completion, 'COMMIT');
      assert.deepEqual(target.inspectJob(error.transaction.id), error.transaction.persisted);
      assert.equal(error.nativeTrace.artifactHash, digest(bytecode));
      return true;
    });
    assert.equal(target.inspectCounts().jobs, counts.jobs + 1);
    assert.deepEqual(fs.readdirSync(blocked), []);
    assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
  });
  await t.test('rejects an input hardlink introduced while staging a committed compile', caseTest => {
    const lateAlias = path.join(directory, 'late-alias.rbc');
    const open = fs.openSync;
    const original = fs.readFileSync(file);
    caseTest.mock.method(fs, 'openSync', function (filename, ...args) {
      const descriptor = open.call(this, filename, ...args);
      if (typeof filename === 'string' && path.dirname(filename) === directory && path.basename(filename).startsWith('.rcl-output-')) {
        fs.linkSync(file, lateAlias);
      }
      return descriptor;
    });
    try {
      assert.throws(() => compile(lateAlias), error => {
        assert.equal(error.code, 'RCL_NATIVE_COMPILER_INPUT_COLLISION');
        assert.equal(error.transaction.completion, 'COMMIT');
        assert.deepEqual(target.inspectJob(error.transaction.id), error.transaction.persisted);
        assert.equal(error.nativeTrace.artifactHash, digest(bytecode));
        return true;
      });
    } finally { caseTest.mock.restoreAll(); }
    assert.deepEqual(fs.readFileSync(lateAlias), original);
    assert.ok(fs.readdirSync(directory).every(name => !name.startsWith('.rcl-output-')));
  });
  assert.deepEqual(compile(output).bytecode, bytecode);
  assert.equal(target.execute(artifact, decoded.sourceRoot).result.state.value, 5);
});

test('SQLite rolls back invalid native receipts, bytecode and executable bindings', { skip: !linuxHost }, async t => {
  const target = await createSqliteCompilerTarget({ host: 'linux' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-sqlite-receipt-'));
  const source = 'reality SqliteReceipt { facet value : Text = "�" }';
  const file = path.join(directory, 'input.rcl');
  const artifact = path.join(directory, 'input.rbc');
  const output = path.join(directory, 'out.rbc');
  const previous = Buffer.from('previous output');
  const bytecode = compileRealityToBytecode(source);
  const root = compileReality(source).programRoot;
  fs.writeFileSync(file, source);
  fs.writeFileSync(artifact, bytecode);
  fs.writeFileSync(output, previous);

  const spawn = childProcess.spawnSync;
  const readFile = fs.readFileSync;
  const compilerPath = target.binding.compiler.path;
  const vmPath = path.resolve('native/linux/rclvm');
  const replacementExecutable = Buffer.from('fixture executable changed');
  const originalCompilerHash = target.binding.compiler.sha256;
  let compilerDispatched = false, vmRemoved = false;
  let fault, injected, rawHash;
  t.mock.method(fs, 'readFileSync', (filename, ...args) => {
    if (fault === 'compiler-drift' && filename === compilerPath) return replacementExecutable;
    if (fault === 'vm-vanished' && vmRemoved && filename === vmPath) {
      throw Object.assign(new Error('fixture executable disappeared'), { code: 'ENOENT' });
    }
    return readFile(filename, ...args);
  });
  t.mock.method(childProcess, 'spawnSync', (executable, args, options) => {
    const result = spawn(executable, args, options);
    if (!fault || result.status !== 0) return result;
    const compile = executable === compilerPath;
    const execute = executable === vmPath;
    if (fault === 'compiler-drift' && compile) compilerDispatched = true;
    if (fault === 'vm-vanished' && execute) vmRemoved = true;
    if (fault === 'artifact' && compile) {
      const outputName = options.input.split('\n', 1)[0].split('\t')[3];
      const staged = path.join(args[0], outputName);
      const bytes = fs.readFileSync(staged);
      bytes[0] = 0;
      fs.writeFileSync(staged, bytes);
      injected = true;
    } else if ((fault === 'compile' && compile) || (fault === 'execute' && execute)) {
      const raw = Buffer.from(result.stdout);
      const needle = Buffer.from(compile ? 'compiler.output' : '�');
      const index = raw.indexOf(needle);
      assert.notEqual(index, -1);
      const changed = Buffer.concat([raw.subarray(0, index), Buffer.from([0x80]), raw.subarray(index + needle.length)]);
      rawHash = createHash('sha256').update(changed).digest('hex');
      result.stdout = typeof result.stdout === 'string' ? changed.toString('utf8') : changed;
      injected = true;
    }
    return result;
  });
  syncBuiltinESMExports();
  const compile = () => target.compile(DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH, file, output);
  try {
    for (const [kind, operation, code] of [
      ['compile', compile, 'RCLC_SQLITE_NATIVE_STDOUT_UTF8_INVALID'],
      ['execute', () => target.execute(artifact, root), 'RCLC_SQLITE_NATIVE_STDOUT_UTF8_INVALID'],
      ['artifact', compile, 'RCLC_SQLITE_COMPILER_OUTPUT_INVALID'],
    ]) {
      await t.test(`rolls back ${kind} and preserves existing output`, () => {
        const before = target.inspectCounts();
        fault = kind;
        injected = false;
        assert.throws(operation, error => {
          assert.equal(error.code, code);
          assert.equal(error.transaction.completion, 'ROLLBACK');
          assert.equal(error.transaction.persisted, null);
          assert.equal(error.nativeTrace.status, 0);
          if (kind !== 'artifact') assert.equal(error.nativeTrace.stdoutHash, rawHash);
          return true;
        });
        assert.equal(injected, true);
        assert.deepEqual(target.inspectCounts(), before);
        assert.deepEqual(fs.readFileSync(output), previous);
      });
    }
    await t.test('rejects compiler digest drift before launching even if the returned descriptor was changed', () => {
      const before = target.inspectCounts();
      fault = 'compiler-drift';
      target.binding.compiler.sha256 = createHash('sha256').update(replacementExecutable).digest('hex');
      try {
        assert.throws(compile, error => {
          assert.equal(error.code, 'RCLC_SQLITE_NATIVE_BINARY_BINDING');
          assert.equal(error.transaction.completion, 'ROLLBACK');
          assert.equal(error.nativeTrace, null);
          return true;
        });
        assert.equal(compilerDispatched, false);
        assert.deepEqual(target.inspectCounts(), before);
        assert.deepEqual(fs.readFileSync(output), previous);
      } finally { target.binding.compiler.sha256 = originalCompilerHash; }
    });
    await t.test('rolls back when the VM cannot be verified after a clean native exit', () => {
      const before = target.inspectCounts();
      fault = 'vm-vanished';
      assert.throws(() => target.execute(artifact, root), error => {
        assert.equal(error.code, 'RCLC_SQLITE_NATIVE_BINARY_BINDING');
        assert.equal(error.transaction.completion, 'ROLLBACK');
        assert.equal(error.nativeTrace.status, 0);
        assert.equal(error.cause.code, 'ENOENT');
        return true;
      });
      assert.equal(vmRemoved, true);
      assert.deepEqual(target.inspectCounts(), before);
    });
    fault = undefined;
    assert.deepEqual(compile().bytecode, bytecode);
    assert.equal(target.execute(artifact, root).result.state.value, '�');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    target.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
