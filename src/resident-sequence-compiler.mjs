import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {bindFilePath} from './atomic-file-output.mjs';
import {ensureNativeCompilerOutputIsSeparate, publishNativeCompilerBytecode, validateNativeCompilerArtifact} from './native-vm.mjs';
import {createNativeStaging} from './native-staging.mjs';
import {readNativeUtf8Lines} from './native-utf8-lines.mjs';
import {decodeUtf8} from './utf8-file.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const errorWithCode = (code, cause) => Object.assign(new Error(code, { cause }), { code });

export async function createResidentSequenceCompiler({spawnProcess=spawn}={}){
  if(process.platform!=='win32')throw new Error('RCLC_RESIDENT_WINDOWS_REQUIRED');
  const token=randomUUID(),binary=path.join(ROOT,'native/sequence-compiler/rclcd.exe');
  const build=JSON.parse(fs.readFileSync(path.join(ROOT,'native/sequence-compiler/build.json'),'utf8'));
  function verifyBinary() {
    let actualHash;
    try { actualHash = sha(fs.readFileSync(binary)); }
    catch (cause) { throw errorWithCode('RCLC_RESIDENT_BINARY_BINDING', cause); }
    if (actualHash !== build.artifact.sha256) throw errorWithCode('RCLC_RESIDENT_BINARY_BINDING');
  }
  verifyBinary();
  for(const file of build.sourceBindings)if(sha(fs.readFileSync(path.join(ROOT,file.path)))!==file.sha256)throw new Error('RCLC_RESIDENT_SOURCE_BINDING:'+file.path);
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-compiler-resident-'));
  function cleanup(){if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-compiler-resident-'))throw new Error('RCLC_RESIDENT_CLEANUP_SCOPE');fs.rmSync(directory,{recursive:true,force:true});}
  let child;
  try { child = spawnProcess(binary, [directory, token], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
  catch (error) { cleanup(); throw error; }
  let pending, terminalError, active, disposed;
  let stderr = '', request = 0;
  function fail(error){terminalError??=error;if(pending){clearTimeout(pending.timer);pending.reject(terminalError);pending=null;}}
  function abort(error){fail(error);child.kill();}
  function next(){if(terminalError)return Promise.reject(terminalError);if(pending)return Promise.reject(errorWithCode('RCLC_RESIDENT_BACKPRESSURE'));return new Promise((resolve,reject)=>{const timer=setTimeout(()=>abort(errorWithCode('RCLC_RESIDENT_TIMEOUT')),300000);pending={resolve,reject,timer};});}
  const exit=new Promise(resolve=>child.once('close',(code,signal)=>{fail(new Error('RCLC_RESIDENT_EXIT:'+code+':'+stderr));resolve({code,signal,pid:child.pid});}));
  child.on('error',fail);child.stdin.on('error',abort);child.stderr.setEncoding('utf8');child.stderr.on('data',text=>{stderr=(stderr+text).slice(-16384);});
  const lines = readNativeUtf8Lines(child.stdout, {
    maxLineBytes: 1024 * 1024,
    limitCode: 'RCLC_RESIDENT_REPLY_LIMIT',
    invalidCode: 'RCLC_RESIDENT_REPLY_UTF8_INVALID',
    onLine(line) {
      if (!pending) throw errorWithCode('RCLC_RESIDENT_UNEXPECTED_REPLY');
      const value = JSON.parse(line);
      Object.defineProperty(value, 'wireLine', { value: line });
      const item = pending;
      pending = null;
      clearTimeout(item.timer);
      item.resolve(value);
    },
    onError: abort,
  });
  let ready;
  try {
    ready = await next();
    if (ready.status !== 'ready' || ready.pid !== child.pid || ready.token !== token || ready.protocol !== 'RCL_COMPILER_ABI_FILES_V1') {
      throw errorWithCode('RCLC_RESIDENT_READY_BINDING');
    }
    verifyBinary();
  }
  catch(error){child.kill();await exit;lines.close();cleanup();throw error;}
  const binding={owner:'RCL_NATIVE_COMPILER_C_ABI',protocol:ready.protocol,pid:child.pid,token,readyReply:ready.wireLine,binary:build.artifact,sourceBindings:build.sourceBindings,referenceCompilationUsed:false,securitySandboxClaimed:false,compilerOutputOwner:'RCL_COMPILER_RBC',hostEffects:'Flat files in one owned temporary directory'};
  async function command(line){
    if (terminalError) throw errorWithCode('RCLC_RESIDENT_CLOSED', terminalError);
    const id=++request,promise=next();child.stdin.write(line+'\n');const value=await promise;
    if(value.pid!==child.pid||value.token!==token||value.request!==id){
      const error=errorWithCode('RCLC_RESIDENT_REPLY_BINDING');abort(error);throw error;
    }
    return value;
  }
  async function runExclusive(operation) {
    if (disposed || terminalError) throw errorWithCode('RCLC_RESIDENT_CLOSED', terminalError);
    if (active) throw errorWithCode('RCLC_RESIDENT_BACKPRESSURE');
    active = operation();
    try { return await active; }
    finally { active = undefined; }
  }
  function compile(compilerFile, sourceFile, outputFile) {
    return runExclusive(async () => {
      const started = performance.now();
      const [seedPath, sourcePath, destination] = [compilerFile, sourceFile, outputFile].map(bindFilePath);
      const inputs = [seedPath, sourcePath, binary];
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const compiler = fs.readFileSync(seedPath), source = fs.readFileSync(sourcePath);
      decodeUtf8(source, 'RCLC_RESIDENT_SOURCE_UTF8', sourcePath);
      const compilerHash = sha(compiler), sourceHash = sha(source);
      const compilerName = `${compilerHash}.rbc`, sourceName = `${sourceHash}.rcl`, outputName = `${randomUUID()}.rbc`;
      const frame = `COMPILE\t${compilerName}\t${sourceName}\t${outputName}`;
      const staging = createNativeStaging(directory, 'RCLC_RESIDENT_NATIVE_STAGING_CLEANUP');
      let metrics, bytecode, failure, compilerTrace;
      try {
        staging.write(compilerName, compiler);
        staging.write(sourceName, source);
        const stagedOutput = staging.output(outputName);
        metrics = await command(frame);
        if (metrics.status === 'error') {
          const error = new Error(`${metrics.code}:${metrics.message}`);
          error.code = metrics.code;
          error.compilerTrace = { frame, replyLine: metrics.wireLine, metrics, compilerHash, sourceHash };
          throw error;
        }
        if (metrics.status !== 'ok' || metrics.output !== directory + '/' + outputName || metrics.instructionBudget !== 300_000_000
          || !Number.isSafeInteger(metrics.executedInstructions) || metrics.executedInstructions < 1
          || metrics.executedInstructions > metrics.instructionBudget || !Number.isSafeInteger(metrics.instance) || metrics.instance < 1) {
          throw errorWithCode('RCLC_RESIDENT_METRICS_BINDING');
        }
        bytecode = fs.readFileSync(stagedOutput);
        if (bytecode.length !== metrics.bytes) throw errorWithCode('RCLC_RESIDENT_OUTPUT_LENGTH');
        try { validateNativeCompilerArtifact(bytecode); }
        catch (cause) { throw errorWithCode('RCLC_RESIDENT_OUTPUT_INVALID', cause); }
        compilerTrace = {
          frame, replyLine: metrics.wireLine, metrics, compilerHash, sourceHash, artifactHash: sha(bytecode),
          nativePid: child.pid, contextToken: token, instance: metrics.instance, request: metrics.request,
        };
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        if (terminalError) await exit;
        staging.cleanup(failure, compilerTrace ? { compilerTrace } : undefined);
      }
      if (destination) {
        try { publishNativeCompilerBytecode(destination, bytecode, inputs); }
        catch (error) { throw Object.assign(error, { compilerTrace }); }
      }
      return { bytecode, ms: performance.now()-started, compilerTrace };
    });
  }
  function verifyScopeRejection() {
    return runExclusive(async () => {
      const result = await command('COMPILE\t../escape.rbc\tsource.rcl\toutput.rbc');
      if (result.status !== 'error' || result.code !== 'RCLC_PROTOCOL_SCOPE') throw errorWithCode('RCLC_RESIDENT_SCOPE_NOT_REJECTED');
      return result;
    });
  }
  function dispose({ cancelActive = false } = {}) {
    return disposed ??= (async () => {
      const interrupted = cancelActive && Boolean(active) && child.kill('SIGKILL');
      if (interrupted) fail(errorWithCode('RCLC_RESIDENT_CANCELLED'));
      await active?.catch(() => {});
      if (!terminalError) child.stdin.end('QUIT\n');
      const timer = setTimeout(() => child.kill(), 3000);
      try {
        const result = await exit;
        if (!interrupted && (result.code !== 0 || result.signal !== null)) throw errorWithCode('RCLC_RESIDENT_UNCLEAN_EXIT');
        return result;
      } finally {
        clearTimeout(timer);
        lines.close();
        cleanup();
      }
    })();
  }
  return { binding, compile, verifyScopeRejection, dispose };
}
