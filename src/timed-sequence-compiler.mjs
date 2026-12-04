import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {buildLinuxResidentCompiler} from './linux-resident-compiler-build.mjs';
import {validateNativeCompilerArtifact} from './native-vm.mjs';
import {readNativeUtf8Lines} from './native-utf8-lines.mjs';
import {decodeUtf8} from './utf8-file.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex'),failure=(code,message=code)=>Object.assign(new Error(message),{code});
const timedCompilerProtocol = 'RCL_COMPILER_ABI_FILES_V1';

async function loadCompiler(host){
  if(host==='linux'){
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-compiler-timed-build-'));
    const cleanup=()=>fs.rmSync(directory,{recursive:true,force:true});
    try{
      const {executable,binary,sources}=await buildLinuxResidentCompiler(directory);
      return{executable,artifact:binary,sourceBindings:sources,cleanup};
    }catch(error){cleanup();throw error;}
  }
  const executable=path.join(ROOT,'native/sequence-compiler/rclcd.exe');
  const build=JSON.parse(fs.readFileSync(path.join(ROOT,'native/sequence-compiler/build.json'),'utf8'));
  if(sha(fs.readFileSync(executable))!==build.artifact.sha256)throw failure('RCLC_TIMED_BINARY_BINDING');
  for(const source of build.sourceBindings){
    if(sha(fs.readFileSync(path.join(ROOT,source.path)))!==source.sha256)throw failure('RCLC_TIMED_SOURCE_BINDING');
  }
  return{executable,artifact:build.artifact,sourceBindings:build.sourceBindings};
}

/** Same pinned native compiler ABI, one observed process lifetime per soft-deadline job. */
export async function createTimedSequenceCompiler({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw failure('RCLC_TIMED_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw failure('RCLC_TIMED_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw failure('RCLC_TIMED_LINUX_X64_REQUIRED');
  const build=await loadCompiler(host),binary=build.executable;
  const binaryDigest = build.artifact.sha256;
  const binding={owner:'RCL_TIMED_NATIVE_COMPILER_C_ABI',protocol:timedCompilerProtocol,binary:build.artifact,sourceBindings:build.sourceBindings,processMode:'FRESH_NATIVE_COMPILER_PER_JOB',referenceCompilationUsed:false,securitySandboxClaimed:false};
  const jobs=new Set();let disposed;
  function requireActiveJob(deadline, signal) {
    if (signal?.aborted) throw failure('RCL_REALTIME_CANCELLED');
    if (deadline <= performance.now()) throw failure('RCL_REALTIME_DEADLINE_EXPIRED');
  }
  function verifyBinary() {
    let actual;
    try { actual = sha(fs.readFileSync(binary)); }
    catch (cause) { throw Object.assign(failure('RCLC_TIMED_BINARY_BINDING'), { cause }); }
    if (actual !== binaryDigest) throw failure('RCLC_TIMED_BINARY_BINDING');
  }
  async function run(compilerFile,sourceFile,{deadline,signal}={}){
    if (!Number.isFinite(deadline)) throw failure('RCLC_TIMED_DEADLINE_REQUIRED');
    requireActiveJob(deadline, signal);
    const seed = fs.readFileSync(compilerFile), source = fs.readFileSync(sourceFile);
    decodeUtf8(source, 'RCLC_TIMED_SOURCE_UTF8', sourceFile);
    const compilerHash = sha(seed), sourceHash = sha(source), token = randomUUID();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-compiler-timed-'));
    if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-compiler-timed-'))throw failure('RCLC_TIMED_TEMP_SCOPE');const outputName=randomUUID()+'.rbc',outputFile=path.join(directory,outputName),frame='COMPILE\t'+compilerHash+'.rbc\t'+sourceHash+'.rcl\t'+outputName;
    const stdoutChunks = [];
    let child,lines,timer,pending,abort,spawnError,exitObserved=false,closed=false,stderr='',stdoutBytes=0,reason=null,stopRequestedAt=null,stopSignalSent=false,readyReply=null,replyLine=null,frameSentAt=null,nativeTrace,compiled;
    function cleanup(){fs.rmSync(directory,{recursive:true,force:true});}
    try{
      fs.writeFileSync(path.join(directory, compilerHash + '.rbc'), seed);
      fs.writeFileSync(path.join(directory, sourceHash + '.rcl'), source);
      verifyBinary();
      requireActiveJob(deadline, signal);
      const started=performance.now();child=spawn(binary,[directory,token],{windowsHide:true,stdio:['pipe','pipe','pipe']});
      const stop=code=>{if(reason||closed||child.pid===undefined)return;reason=code;stopRequestedAt=performance.now();stopSignalSent=child.kill('SIGTERM');};abort=()=>stop('RCL_REALTIME_CANCELLED');signal?.addEventListener('abort',abort,{once:true});
      child.once('exit', () => { exitObserved = true; });
      const exit=new Promise(resolve=>{child.once('close',(code,signalCode)=>{closed=true;if(pending){pending.reject(failure(reason??'RCLC_TIMED_EXIT',reason??stderr));pending=null;}resolve({code,signal:signalCode,pid:child.pid});});});
      child.on('error', error => {
        if (child.pid === undefined) spawnError ??= error;
        if (pending) { pending.reject(error); pending = null; }
      });
      child.stdin.on('error',error=>{if(pending){pending.reject(error);pending=null;}});
      child.stderr.setEncoding('utf8');
      child.stdout.on('data',chunk=>{
        stdoutBytes+=chunk.length;
        if(stdoutBytes>1024*1024)stop('RCLC_TIMED_OUTPUT_LIMIT');
        else stdoutChunks.push(chunk);
      });
      child.stderr.on('data',text=>{stderr=(stderr+text).slice(-16384);});
      lines = readNativeUtf8Lines(child.stdout, {
        maxLineBytes: 1024 * 1024,
        limitCode: 'RCLC_TIMED_OUTPUT_LIMIT',
        invalidCode: 'RCLC_TIMED_REPLY_UTF8_INVALID',
        onLine(line) {
          if (!pending) throw failure('RCLC_TIMED_UNEXPECTED_REPLY');
          const item = pending;
          pending = null;
          item.resolve(line);
        },
        onError(error) { stop(error.code ?? 'RCLC_TIMED_PROTOCOL_FAILURE'); },
      });
      const next=()=>closed?Promise.reject(failure(reason??'RCLC_TIMED_EXIT')):new Promise((resolve,reject)=>{if(pending)return reject(failure('RCLC_TIMED_OVERLAP'));pending={resolve,reject};});
      const expire=()=>{const remaining=deadline-performance.now();if(remaining>0)timer=setTimeout(expire,Math.max(1,remaining));else stop('RCL_REALTIME_DEADLINE_EXPIRED');};timer=setTimeout(expire,Math.max(1,deadline-performance.now()));if(signal?.aborted)abort();
      let caught, compilerTrace;
      try {
        readyReply = await next();
        const ready = JSON.parse(readyReply);
        if (ready?.status !== 'ready' || ready.protocol !== timedCompilerProtocol || ready.pid !== child.pid || ready.token !== token) {
          throw failure('RCLC_TIMED_READY_BINDING');
        }
        if (reason) throw failure(reason);
        const dispatchAt = performance.now();
        if (dispatchAt >= deadline) throw failure('RCL_REALTIME_DEADLINE_EXPIRED');
        const reply = next();
        frameSentAt = dispatchAt;
        child.stdin.write(frame + '\n');
        replyLine = await reply;
        const metrics = JSON.parse(replyLine);
        if (metrics?.pid !== child.pid || metrics.token !== token || metrics.request !== 1) throw failure('RCLC_TIMED_REPLY_BINDING');
        compilerTrace = { frame, replyLine, metrics, compilerHash, sourceHash, nativePid: child.pid, contextToken: token, readyReply };
        if (metrics.status === 'error') throw failure(metrics.code, `${metrics.code}:${metrics.message}`);
        if (metrics.status !== 'ok' || metrics.output !== directory + '/' + outputName || metrics.outputState !== 'compiler.output'
          || metrics.instructionBudget !== 300_000_000 || !Number.isSafeInteger(metrics.executedInstructions)
          || metrics.executedInstructions < 1 || metrics.executedInstructions > metrics.instructionBudget
          || !Number.isSafeInteger(metrics.instance) || metrics.instance < 1) {
          throw failure('RCLC_TIMED_METRICS_BINDING');
        }
        const bytecode = fs.readFileSync(outputFile);
        if (bytecode.length !== metrics.bytes) throw failure('RCLC_TIMED_OUTPUT_LENGTH');
        try { validateNativeCompilerArtifact(bytecode); }
        catch (error) { throw failure('RCLC_TIMED_OUTPUT_INVALID', error.message); }
        compiled = { bytecode, compilerTrace: { ...compilerTrace, artifactHash: sha(bytecode), instance: metrics.instance, request: metrics.request } };
      } catch (error) {
        if (compilerTrace) error.compilerTrace = compilerTrace;
        caught = error;
      }
      if(!closed&&child.pid!==undefined){if(caught&&!replyLine)stop(caught.code??'RCLC_TIMED_PROTOCOL_FAILURE');else{child.stdin.write('QUIT\n');child.stdin.end();}}const ended=await exit;clearTimeout(timer);signal?.removeEventListener('abort',abort);lines.close();
      const stdout = Buffer.concat(stdoutChunks);
      nativeTrace={processPid:child.pid,command:binary,args:[directory,token],started,ended:performance.now(),exitObserved,...ended,
        ...(spawnError ? { closeObserved: true } : {}), stopRequestedAt,stopSignalSent,stopReason:reason,readyReply,frame,frameSentAt,replyLine,stdout:stdout.toString('utf8'),stderr,stdoutHash:sha(stdout),stderrHash:sha(stderr)};
      if (spawnError) throw Object.assign(spawnError, { nativeTrace });
      if (reason) throw Object.assign(failure(reason), { compilerTrace: compiled?.compilerTrace ?? caught?.compilerTrace, nativeTrace });
      if (ended.code !== 0 || ended.signal !== null) throw Object.assign(failure('RCLC_TIMED_UNCLEAN_EXIT'), { nativeTrace });
      if (caught) throw Object.assign(caught, { nativeTrace });
      try { verifyBinary(); }
      catch (error) { throw Object.assign(error, { compilerTrace: compiled.compilerTrace, nativeTrace }); }
      return { ...compiled, nativeTrace, ms: nativeTrace.ended - started };
    }finally{clearTimeout(timer);if(abort)signal?.removeEventListener('abort',abort);lines?.close();if(child&&!closed){child.kill('SIGTERM');await new Promise(resolve=>child.once('close',resolve));}cleanup();}
  }
  return{binding,executablePath:binary,
    async compile(compilerFile,sourceFile,options){
      if(disposed)throw failure('RCLC_TIMED_CLOSED');
      const job=run(compilerFile,sourceFile,options);
      jobs.add(job);
      try{return await job;}finally{jobs.delete(job);}
    },
    dispose(){return disposed??=Promise.allSettled(jobs).then(()=>build.cleanup?.());},
  };
}
