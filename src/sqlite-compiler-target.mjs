import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {buildLinuxResidentCompiler} from './linux-resident-compiler-build.mjs';
import {publishBytecode} from './native-bytecode-output.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {createNativeStaging} from './native-staging.mjs';
import {ensureNativeCompilerOutputIsSeparate, validateNativeCompilerArtifact} from './native-vm.mjs';
import {verifyNativeSemanticStateRoot} from './semantic-state-root.mjs';
import {decodeUtf8} from './utf8-file.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const SCHEMA=`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS artifacts(hash TEXT PRIMARY KEY,bytecode BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS sources(hash TEXT PRIMARY KEY,source TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('compile','execute')),
input_hash TEXT NOT NULL REFERENCES artifacts(hash),source_hash TEXT REFERENCES sources(hash),
output_hash TEXT REFERENCES artifacts(hash),source_root TEXT,state_root TEXT,result TEXT NOT NULL);`;
const COMPILE_SQL='SELECT rcl_compile(a.bytecode,s.source) AS bytecode FROM artifacts a JOIN sources s ON s.hash=? WHERE a.hash=?';
const EXECUTE_SQL='SELECT rcl_execute(bytecode,?) AS result FROM artifacts WHERE hash=?';

async function loadNativeTools(host,directory){
  if(host==='linux'){
    const proof=nativeLinuxArtifactBinding(ROOT,'binary');
    const build=await buildLinuxResidentCompiler(directory);
    return {compiler:{path:build.executable,...build.binary},compilerSourceBindings:build.sources,
      vm:{path:proof.relativePath,sha256:proof.binarySha256,bytes:fs.statSync(path.join(ROOT,proof.relativePath)).size,sourceRoot:proof.sourceRoot}};
  }
  const build=JSON.parse(fs.readFileSync(path.join(ROOT,'native/sequence-compiler/build.json'),'utf8'));
  if(sha(fs.readFileSync(path.join(ROOT,build.artifact.path)))!==build.artifact.sha256)throw new Error('RCLC_SQLITE_COMPILER_BINDING');
  for(const file of build.sourceBindings){
    if(sha(fs.readFileSync(path.join(ROOT,file.path)))!==file.sha256)throw new Error('RCLC_SQLITE_SOURCE_BINDING:'+file.path);
  }
  const vmPath='native/rclvm.exe',bytes=fs.readFileSync(path.join(ROOT,vmPath));
  return {compiler:build.artifact,compilerSourceBindings:build.sourceBindings,vm:{path:vmPath,sha256:sha(bytes),bytes:bytes.length}};
}

/** SQLite scalar functions own actual dynamic native compilation/execution inside transactions. */
export async function createSqliteCompilerTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw new Error('RCLC_SQLITE_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw new Error('RCLC_SQLITE_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw new Error('RCLC_SQLITE_LINUX_X64_REQUIRED');
  const {DatabaseSync}=await import('node:sqlite');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-sqlite-compiler-')),database=path.join(directory,'runtime.sqlite'),session=randomUUID();
  let db,closed=false,lastNative,lastFailure,sqlInvocations=0;
  function guard(){if(closed)throw new Error('RCLC_SQLITE_CLOSED');}
  function cleanup(){if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-sqlite-compiler-'))throw new Error('RCLC_SQLITE_CLEANUP_SCOPE');fs.rmSync(directory,{recursive:true,force:true});}
  let tools,sqliteVersion;
  try{
    tools=await loadNativeTools(host,directory);
    db = open();
    sqliteVersion = db.prepare('SELECT sqlite_version() AS version').get().version;
  }catch(error){try{db?.close();}finally{cleanup();}throw error;}
  const compiler=path.resolve(ROOT,tools.compiler.path),vm=path.resolve(ROOT,tools.vm.path);
  const compilerDigest = tools.compiler.sha256, vmDigest = tools.vm.sha256;
  function verifyBinary(command, expected) {
    const code = 'RCLC_SQLITE_NATIVE_BINARY_BINDING';
    let actual;
    try { actual = sha(fs.readFileSync(command)); }
    catch (cause) { throw Object.assign(new Error(code, { cause }), { code }); }
    if (actual !== expected) throw Object.assign(new Error(code), { code });
  }
  function native(command,expectedDigest,args,input){
    verifyBinary(command, expectedDigest);
    const r=spawnSync(command,args,{input,windowsHide:true,timeout:300000,maxBuffer:32*1024*1024,env:{...process.env,RCL_SEMANTIC_STATE_ROOT_ALGORITHM:'rcl.semantic-state-root.v2'}});
    const stdoutBytes = r.stdout ?? Buffer.alloc(0), stderrBytes = r.stderr ?? Buffer.alloc(0);
    const succeeded = !r.error && r.status === 0 && r.signal === null;
    let stdout, error = r.error;
    try {
      stdout = succeeded ? decodeUtf8(stdoutBytes, 'RCLC_SQLITE_NATIVE_STDOUT_UTF8_INVALID') : stdoutBytes.toString('utf8');
      if (succeeded) verifyBinary(command, expectedDigest);
    } catch (cause) {
      error = cause;
      stdout = stdoutBytes.toString('utf8');
    }
    const trace={pid:r.pid,command,args,status:r.status,signal:r.signal,stdin:input??null,stdout,stderr:stderrBytes.toString('utf8'),exitObservedBeforeSqlReturn:true};
    trace.stdoutHash=sha(stdoutBytes);trace.stderrHash=sha(stderrBytes);trace.stdinHash=input===undefined?null:sha(input);return{trace,error};
  }
  function runSqlWithStaging(operation) {
    sqlInvocations++;
    lastNative = lastFailure = undefined;
    const staging = createNativeStaging(directory, 'RCLC_SQLITE_NATIVE_STAGING_CLEANUP');
    try { return operation(staging); }
    catch (error) { lastFailure = error; throw error; }
    finally {
      try { staging.cleanup(lastFailure); }
      catch (error) { lastFailure = error; throw error; }
    }
  }
  function compileSql(bytes,source){
    return runSqlWithStaging(staging => {
      const input=Buffer.from(bytes),compilerHash=sha(input),sourceHash=sha(source),token=randomUUID();
      const outputName = `${randomUUID()}.rbc`;
      const compilerName=compilerHash+'.rbc',sourceName=sourceHash+'.rcl',frame='COMPILE\t'+compilerName+'\t'+sourceName+'\t'+outputName;
      staging.write(compilerName, input);
      staging.write(sourceName, source);
      const stagedOutput = staging.output(outputName);
      const {trace,error}=native(compiler,compilerDigest,[directory,token],frame+'\nQUIT\n');lastNative={kind:'compile',...trace,frame,compilerHash,sourceHash,token};
      if(error||trace.status!==0||trace.signal!==null)throw error??new Error('RCLC_SQLITE_COMPILER_EXIT');
      const lines=trace.stdout.trim().split(/\r?\n/u);if(lines.length!==2)throw new Error('RCLC_SQLITE_COMPILER_PROTOCOL');
      const ready=JSON.parse(lines[0]),metrics=JSON.parse(lines[1]);Object.assign(lastNative,{readyReply:lines[0],replyLine:lines[1],ready,metrics});
      if(ready.status!=='ready'||ready.protocol!=='RCL_COMPILER_ABI_FILES_V1'||ready.pid!==trace.pid||ready.token!==token||metrics.pid!==trace.pid||metrics.token!==token||metrics.request!==1)throw new Error('RCLC_SQLITE_COMPILER_REPLY_BINDING');
      if(metrics.status==='error'){const e=new Error(metrics.code+':'+metrics.message);e.code=metrics.code;throw e;}
      if (metrics.status !== 'ok' || metrics.output !== directory + '/' + outputName || metrics.instructionBudget !== 300_000_000
        || !Number.isSafeInteger(metrics.executedInstructions) || metrics.executedInstructions < 1
        || metrics.executedInstructions > metrics.instructionBudget || !Number.isSafeInteger(metrics.instance) || metrics.instance < 1) {
        throw new Error('RCLC_SQLITE_COMPILER_METRICS');
      }
      const output=fs.readFileSync(stagedOutput);if(output.length!==metrics.bytes)throw new Error('RCLC_SQLITE_COMPILER_BYTES');
      try { validateNativeCompilerArtifact(output); }
      catch (cause) {
        const code = 'RCLC_SQLITE_COMPILER_OUTPUT_INVALID';
        throw Object.assign(new Error(code, { cause }), { code });
      }
      lastNative.artifactHash=sha(output);return output;
    });
  }
  function executeSql(bytes,sourceRoot){
    return runSqlWithStaging(staging => {
      const input=Buffer.from(bytes),artifactHash=sha(input),file=staging.write(`${artifactHash}.rbc`, input);
      const {trace,error}=native(vm,vmDigest,[file]);lastNative={kind:'execute',...trace,artifactHash,sourceRoot};
      if(error||trace.status!==0||trace.signal!==null)throw error??new Error(trace.stdout+'\n'+trace.stderr);
      const result=verifyNativeSemanticStateRoot(JSON.parse(trace.stdout),{requireNativeRoot:true,expectedAlgorithm:'rcl.semantic-state-root.v2'});
      if(result.sourceRoot!==sourceRoot)throw new Error('RCLC_SQLITE_SOURCE_ROOT_MISMATCH');return JSON.stringify(result);
    });
  }
  function open() {
    const connection = new DatabaseSync(database);
    try {
      connection.exec(SCHEMA);
      connection.function('rcl_compile', compileSql);
      connection.function('rcl_execute', executeSql);
      return connection;
    } catch (error) {
      try { connection.close(); }
      catch (cleanupError) { error.cleanupError = cleanupError; }
      throw error;
    }
  }
  const binding={owner:'RCL_SQLITE_DYNAMIC_COMPILER',environment:'database',engine:'SQLite',sqliteVersion,
    schemaHash:sha(SCHEMA),session,database,...tools,
    hostRuntime:{path:process.execPath,sha256:sha(fs.readFileSync(process.execPath)),version:process.version},
    transport:'SQL_SCALAR_FUNCTION_NATIVE_COMPILER_AND_VM',referenceCompilationUsed:false,referenceExecutionUsed:false,opaqueSqlSemanticDelegation:false,cloudDeploymentClaimed:false,securitySandboxClaimed:false};
  function stats(connection = db) {
    const counts = connection.prepare('SELECT (SELECT count(*) FROM artifacts) AS artifacts,(SELECT count(*) FROM sources) AS sources,(SELECT count(*) FROM jobs) AS jobs').get();
    return { ...counts, isTransaction: connection.isTransaction };
  }
  function putArtifact(bytes) {
    const hash = sha(bytes);
    const inserted = db.prepare('INSERT OR IGNORE INTO artifacts(hash,bytecode) VALUES (?,?)').run(hash, bytes);
    if (inserted.changes) return;
    const stored = db.prepare('SELECT bytecode FROM artifacts WHERE hash=?').get(hash);
    if (!stored || !Buffer.from(stored.bytecode).equals(bytes)) {
      const code = 'RCLC_SQLITE_ARTIFACT_HASH_MISMATCH';
      throw Object.assign(new Error(code), { code });
    }
  }
  function putSource(hash, source) {
    const inserted = db.prepare('INSERT OR IGNORE INTO sources(hash,source) VALUES (?,?)').run(hash, source);
    if (inserted.changes) return;
    const stored = db.prepare('SELECT source FROM sources WHERE hash=?').get(hash);
    if (stored?.source !== source) {
      const code = 'RCLC_SQLITE_SOURCE_HASH_MISMATCH';
      throw Object.assign(new Error(code), { code });
    }
  }
  function row(id){const r=db.prepare('SELECT * FROM jobs WHERE id=?').get(id);if(!r)return null;return JSON.parse(JSON.stringify(r));}
  function persisted(r){
    const input=db.prepare('SELECT bytecode FROM artifacts WHERE hash=?').get(r.input_hash),source=r.source_hash?db.prepare('SELECT source FROM sources WHERE hash=?').get(r.source_hash):null,output=r.output_hash?db.prepare('SELECT bytecode FROM artifacts WHERE hash=?').get(r.output_hash):null;
    return{record:r,inputHash:sha(Buffer.from(input.bytecode)),sourceHash:source?sha(source.source):null,outputHash:output?sha(Buffer.from(output.bytecode)):null,resultHash:sha(r.result)};
  }
  function transaction(kind,input,source,sourceRoot,expectedArtifactHash){
    guard();const id=randomUUID(),wasTransaction=db.isTransaction,beforeInvocations=sqlInvocations,inputHash=sha(input),sourceHash=source===null?null:sha(source);lastNative=undefined;lastFailure=undefined;
    const trace={id,kind,session,begin:'BEGIN IMMEDIATE',sqlFunction:kind==='compile'?'rcl_compile':'rcl_execute',sql:kind==='compile'?COMPILE_SQL:EXECUTE_SQL,inputHash,sourceHash,sourceRoot:sourceRoot??null,expectedArtifactHash:expectedArtifactHash??null};
    db.exec('BEGIN IMMEDIATE');
    try{
      trace.before = { ...stats(), isTransaction: wasTransaction };
      putArtifact(input);let output,resultText;
      if(kind==='compile'){
        putSource(sourceHash, source);
        output=Buffer.from(db.prepare(COMPILE_SQL).get(sourceHash,inputHash).bytecode);putArtifact(output);
        if(expectedArtifactHash&&sha(output)!==expectedArtifactHash)throw new Error('RCLC_SQLITE_EXPECTED_ARTIFACT_MISMATCH');
        resultText=JSON.stringify({artifactHash:sha(output),bytes:output.length});
      }else resultText=db.prepare(EXECUTE_SQL).get(sourceRoot,inputHash).result;
      const result=JSON.parse(resultText),outputHash=output?sha(output):null;
      db.prepare('INSERT INTO jobs(id,kind,input_hash,source_hash,output_hash,source_root,state_root,result) VALUES (?,?,?,?,?,?,?,?)')
        .run(id,kind,inputHash,sourceHash,outputHash,kind==='execute'?result.sourceRoot:null,kind==='execute'?result.stateRoot:null,resultText);
      const staged=row(id);trace.stagedRecord=staged;trace.nativeCapturedBeforeCommit=!!lastNative;
      trace.sqlInvocations = sqlInvocations - beforeInvocations;
      if (trace.sqlInvocations !== 1 || !trace.nativeCapturedBeforeCommit) throw new Error('RCLC_SQLITE_COMMIT_BINDING');
      // Capture the exact rows and output while this transaction still owns the write lock.
      const committedRows = persisted(staged);
      const committedCounts = stats();
      if (output) output = Buffer.from(db.prepare('SELECT bytecode FROM artifacts WHERE hash=?').get(outputHash).bytecode);
      db.exec('COMMIT');
      trace.completion = 'COMMIT';
      trace.after = { ...committedCounts, isTransaction: db.isTransaction };
      trace.persisted = committedRows;
      if (trace.after.isTransaction) throw new Error('RCLC_SQLITE_COMMIT_BINDING');
      return{bytecode:output,result:kind==='execute'?result:undefined,nativeTrace:structuredClone(lastNative),transaction:trace};
    }catch(error){
      if(trace.completion==='COMMIT'){error.nativeTrace=lastNative?structuredClone(lastNative):null;error.transaction=trace;throw error;}
      if (db.isTransaction) db.exec('ROLLBACK');
      trace.completion = 'ROLLBACK';
      trace.after = { ...trace.before, isTransaction: db.isTransaction };
      trace.sqlInvocations = sqlInvocations - beforeInvocations;
      trace.persisted = null;
      const failure=lastFailure??error;failure.nativeTrace=lastNative?structuredClone(lastNative):null;failure.transaction=trace;throw failure;
    }
  }
  return{environment:'database',binding,
    compile(compilerFile,sourceFile,outputFile,options={}){
      guard();
      const inputs = [compilerFile, sourceFile, compiler, vm, database, database + '-wal', database + '-shm'];
      if (outputFile) ensureNativeCompilerOutputIsSeparate(outputFile, inputs);
      const started=performance.now();if(options.expectedArtifactHash&&!/^[0-9a-f]{64}$/u.test(options.expectedArtifactHash))throw new Error('RCLC_SQLITE_EXPECTED_HASH_FORMAT');
      const sourceBytes=fs.readFileSync(sourceFile),source=sourceBytes.toString('utf8');
      if(!Buffer.from(source,'utf8').equals(sourceBytes))throw new Error('RCLC_SQLITE_SOURCE_UTF8');
      const result=transaction('compile',fs.readFileSync(compilerFile),source,null,options.expectedArtifactHash);
      if (outputFile) {
        try {
          ensureNativeCompilerOutputIsSeparate(outputFile, inputs);
          publishBytecode(outputFile, result.bytecode);
        } catch (error) {
          error.transaction = result.transaction;
          error.nativeTrace = result.nativeTrace;
          throw error;
        }
      }
      return{...result,ms:performance.now()-started};
    },
    execute(file,sourceRoot){const started=performance.now();return{...transaction('execute',fs.readFileSync(file),null,sourceRoot),ms:performance.now()-started};},
    inspectJob(id){guard();const r=row(id);return r?persisted(r):null;},
    inspectCounts(){guard();return stats();},
    reopen() {
      guard();
      if (db.isTransaction) throw new Error('RCLC_SQLITE_REOPEN_TRANSACTION');
      const before = stats();
      const replacement = open();
      let after;
      try {
        after = stats(replacement);
        if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('RCLC_SQLITE_REOPEN_DRIFT');
        db.close();
      } catch (error) {
        try { replacement.close(); }
        catch (cleanupError) { error.cleanupError = cleanupError; }
        throw error;
      }
      db = replacement;
      return { before, after, reopened: true, sqliteVersion: binding.sqliteVersion };
    },
    dispose(){if(closed)return;closed=true;try{db.close();}finally{cleanup();}},
  };
}
