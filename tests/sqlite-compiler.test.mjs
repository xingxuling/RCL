import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSqliteCompilerTarget} from '../src/index.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {DEFAULT_GENERAL_SELFHOST_COMPILER_ARTIFACT_PATH,readSelfHostedCompilerSource} from '../src/selfhost-compiler.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';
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
