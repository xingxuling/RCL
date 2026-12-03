import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {spawn} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {isDeepStrictEqual} from 'node:util';
import {publishBytecode} from './native-bytecode-output.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
import {RCL_SEMANTIC_STATE_ROOT_V2, verifyNativeSemanticStateRoot} from './semantic-state-root.mjs';
import {decodeUtf8} from './utf8-file.mjs';
import {hostDataflowCompiler,hostDataflowVm,hostLinuxCompilerBuild,processMessagePort} from './dataflow-native-process.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const worker = path.join(ROOT, 'src/resident-compiler-http-worker.mjs');
const runtimeFilesByTarget = new WeakMap();

export function httpCompilerRuntimeFiles(vm, compiler, sourceBindings = []) {
  const assets = [vm, compiler, ...sourceBindings].filter(asset => typeof asset?.path === 'string');
  return [worker, process.execPath, ...assets.map(asset => path.resolve(ROOT, asset.path))];
}

export function residentHttpRuntimeFiles(target) {
  return [...runtimeFilesByTarget.get(target).files];
}

export function residentHttpCompilerExecutable(target) {
  return runtimeFilesByTarget.get(target).compilerExecutable;
}

/** Dynamic compiler generations through a separate authenticated HTTP worker. */
export async function createResidentCompilerHttpTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw new Error('RCLC_HTTP_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw new Error('RCLC_HTTP_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw new Error('RCLC_HTTP_LINUX_X64_REQUIRED');
  const relativeVm = host === 'linux' ? 'native/linux/rclvm' : 'native/rclvm.exe';
  const stageRoot = path.resolve(os.tmpdir());
  const directory=fs.mkdtempSync(path.join(stageRoot,'rcl-resident-http-')),token=randomBytes(32).toString('hex');
  let child, nativeRoot;
  function cleanup() {
    const errors = [];
    for (const scope of nativeRoot ? [directory, nativeRoot] : [directory]) {
      try { fs.rmSync(scope, { recursive: true, force: true }); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'RCLC_HTTP_CLEANUP_FAILED');
  }
  try {
    nativeRoot = fs.mkdtempSync(path.join(stageRoot, 'rcl-http-native-'));
    child=spawn(process.execPath,[worker,directory,token,host,stageRoot],{
      stdio:host==='linux'?['ignore','pipe','pipe','ipc']:['ignore','pipe','pipe'], windowsHide:true, detached:host==='linux',
      ...(host === 'linux' ? { serialization: 'advanced' } : {}),
      env: { ...process.env, TMPDIR: nativeRoot, TEMP: nativeRoot, TMP: nativeRoot },
    });
  }
  catch (error) { cleanup(); throw error; }
  const buildHost = host === 'linux' ? hostLinuxCompilerBuild(processMessagePort(child, 'build'), nativeRoot) : undefined;
  const compilerHost = host === 'linux' ? hostDataflowCompiler(processMessagePort(child, 'compiler'), nativeRoot, host) : undefined;
  const vmHost = host === 'linux' ? hostDataflowVm(processMessagePort(child, 'vm'), directory, host) : undefined;
  const lines=readline.createInterface({input:child.stdout});let stderr='',closed=false,active,disposed,lastCompile;
  child.stderr.on('data',b=>{stderr=(stderr+b.toString()).slice(-16384);});
  const exit=new Promise(resolve=>child.once('close',(code,signal)=>{closed=true;resolve({pid:child.pid,code,signal});}));
  const nativeExit = exit.then(() => Promise.all([compilerHost?.close(), vmHost?.close()]));
  function stopWorker() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (host === 'linux' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); return; }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    child.kill('SIGKILL');
  }
  let ready;
  try{ready=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('RCLC_HTTP_READY_TIMEOUT')),host==='linux'?135000:15000);lines.once('line',line=>{clearTimeout(timer);try{resolve(JSON.parse(line));}catch(e){reject(e);}});child.once('error',e=>{clearTimeout(timer);reject(e);});exit.then(e=>{clearTimeout(timer);reject(new Error('RCLC_HTTP_STARTUP_EXIT:'+e.code+':'+stderr));});});
    if(ready?.status!=='ready'||ready.pid!==child.pid||ready.binding?.serverPid!==child.pid||!Number.isInteger(ready.port)||ready.port<1||ready.port>65535
      ||!Number.isSafeInteger(ready.binding.compiler?.pid)||ready.binding.compiler.pid<1||ready.binding.vm?.path!==relativeVm
      ||(compilerHost && ready.binding.compiler.pid !== compilerHost.pid))throw new Error('RCLC_HTTP_READY_BINDING');
    await buildHost?.close();
  }catch(error){
    const buildStopped = buildHost?.close();
    stopWorker();
    const [workerExit, buildExit, [compilerExit]] = await Promise.all([exit, buildStopped, nativeExit]);
    error.workerExit = workerExit;
    if (buildExit) error.buildExit = buildExit;
    if (compilerExit) error.compilerExit = compilerExit;
    lines.close();
    try { cleanup(); }
    catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
  const endpoint='http://127.0.0.1:'+ready.port;
  const compilerPid = ready.binding.compiler.pid;
  const vmPath = path.join(ROOT, relativeVm);
  const workspace = path.resolve(directory);
  const runtimeFiles = httpCompilerRuntimeFiles(ready.binding.vm, ready.binding.compiler.binary, ready.binding.compiler.sourceBindings);
  const compilerExecutable = compilerHost?.executable;
  if (compilerExecutable) runtimeFiles.push(compilerExecutable);
  const binding={...ready.binding,worker:{path:'src/resident-compiler-http-worker.mjs',sha256:sha(fs.readFileSync(worker))},endpoint,
    hostRuntime:{path:process.execPath,sha256:sha(fs.readFileSync(process.execPath)),version:process.version}};
  async function request(route,body,overrideToken=token,signal=AbortSignal.timeout(300000)){
    if(closed)throw new Error('RCLC_HTTP_CLOSED');
    const requestId = body === undefined ? undefined : randomUUID();
    const data = body === undefined ? undefined : JSON.stringify({ ...body, requestId });
    const requestHash = data === undefined ? null : sha(data);
    if (route === '/compile') lastCompile = { requestId, requestHash };
    const response=await fetch(endpoint+route,{method:data===undefined?'GET':'POST',headers:{authorization:'Bearer '+overrideToken,...(data===undefined?{}:{'content-type':'application/json'})},body:data,signal});
    const replyBytes = Buffer.from(await response.arrayBuffer());
    const replyText = decodeUtf8(replyBytes, 'RCLC_HTTP_REPLY_UTF8_INVALID');
    const reply = JSON.parse(replyText.startsWith('\uFEFF') ? replyText.slice(1) : replyText);
    const trace={route,requestHash,replyHash:sha(replyBytes),status:response.status,reply};
    if(reply.serverPid!==child.pid)throw new Error('RCLC_HTTP_WORKER_BINDING');
    if(!response.ok||!reply.ok){
      const error=new Error(reply.code+':'+(reply.message??''));error.code=reply.code;error.httpTrace=trace;
      if (reply.cleanupError) error.cleanupError = reply.cleanupError;
      throw error;
    }
    if(data!==undefined&&(reply.requestHash!==requestHash||reply.requestId!==requestId))throw new Error('RCLC_HTTP_REPLY_BINDING');
    return{reply,trace};
  }
  async function exclusive(fn){
    if(closed||disposed)throw new Error('RCLC_HTTP_CLOSED');
    if(active)throw new Error('RCLC_HTTP_BACKPRESSURE');
    active=fn();
    try{return await active;}finally{active=undefined;}
  }
  const target={environment:'server',binding,
    compile(compilerFile,sourceFile,outputFile){return exclusive(async()=>{
      const [seedPath, sourcePath] = [compilerFile, sourceFile].map(bindFilePath);
      const inputs = [seedPath, sourcePath, ...runtimeFiles];
      const destination = bindFilePath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const started=performance.now(),seed=fs.readFileSync(seedPath),sourceBytes=fs.readFileSync(sourcePath);
      const source=sourceBytes.toString('utf8'),sourceHash=sha(sourceBytes),compilerHash=sha(seed);
      if(!Buffer.from(source,'utf8').equals(sourceBytes))throw new Error('RCLC_HTTP_SOURCE_UTF8');
      const {reply,trace}=await request('/compile',{compilerHash,compilerBase64:seed.toString('base64'),sourceHash,source});
      const bytecode=Buffer.from(reply.bytecodeBase64,'base64'),native=reply.nativeCompilerTrace;
      if(reply.compilerHash!==compilerHash||reply.sourceHash!==sourceHash||reply.artifactHash!==sha(bytecode)||native.nativePid!==compilerPid||native.compilerHash!==compilerHash||native.sourceHash!==sourceHash||native.artifactHash!==reply.artifactHash)throw new Error('RCLC_HTTP_COMPILE_BINDING');
      if (destination) {
        try {
          ensureNativeCompilerOutputIsSeparate(destination, inputs);
          publishBytecode(destination, bytecode);
        } catch (error) {
          error.httpTrace = trace;
          error.nativeCompilerTrace = native;
          throw error;
        }
      }
      return{bytecode,ms:performance.now()-started,nativeCompilerTrace:native,httpTrace:trace};
    });},
    execute(file,sourceRoot){return exclusive(async()=>{
      const started = performance.now(), bytecode = fs.readFileSync(file), artifactHash = sha(bytecode);
      const invocation = vmHost?.expect(artifactHash);
      const { reply, trace } = await request('/execute', { artifactHash, bytecodeBase64: bytecode.toString('base64'), sourceRoot })
        .finally(() => invocation?.release());
      const native = reply.nativeExecutionTrace;
      const bindingError = () => Object.assign(new Error('RCLC_HTTP_EXECUTE_BINDING'), { code: 'RCLC_HTTP_EXECUTE_BINDING' });
      try {
        if (reply.artifactHash !== artifactHash || reply.result?.sourceRoot !== sourceRoot || native?.status !== 0
          || native.signal !== null || !Number.isSafeInteger(native.pid) || native.pid < 1 || native.command !== vmPath
          || !Array.isArray(native.args) || native.args.length !== 1 || typeof native.args[0] !== 'string'
          || typeof native.stdout !== 'string' || typeof native.stderr !== 'string'
          || sha(native.stdout) !== native.stdoutHash || sha(native.stderr) !== native.stderrHash
          || (invocation && !isDeepStrictEqual(native, invocation.receipt))) throw bindingError();
        const requestDirectory = path.dirname(native.args[0]);
        if (native.args[0] !== path.join(requestDirectory, artifactHash + '.rbc')
          || path.dirname(requestDirectory) !== workspace || !/^request-[a-z0-9]{6}$/iu.test(path.basename(requestDirectory))) {
          throw bindingError();
        }
        const options = { requireNativeRoot: true, expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2 };
        const result = verifyNativeSemanticStateRoot(JSON.parse(native.stdout), options);
        if (result.sourceRoot !== sourceRoot || !isDeepStrictEqual(reply.result, result)) {
          verifyNativeSemanticStateRoot(reply.result, options);
          throw bindingError();
        }
        return { result, ms: performance.now() - started, nativeExecutionTrace: native, httpTrace: trace };
      } catch (error) {
        throw Object.assign(error, { httpTrace: trace, nativeExecutionTrace: native });
      }
    });},
    inspectHealth:()=>request('/health'),
    async verifyUnauthorizedRejection(){try{await request('/health',undefined,'0'.repeat(64));}catch(error){if(error.code==='RCLC_HTTP_AUTHORITY_DENIED')return error.httpTrace;throw error;}throw new Error('RCLC_HTTP_AUTHORITY_NOT_REJECTED');},
    dispose(){
      disposed??=(async()=>{
        await active?.catch(()=>{});
        let shutdown, result, observedCompilerExit, timer, failure;
        const cancellation = new AbortController();
        try {
          const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => {
              const code = 'RCLC_HTTP_SHUTDOWN_TIMEOUT';
              const error = Object.assign(new Error(code), { code });
              cancellation.abort(error);
              reject(error);
            }, 10_000);
          });
          const graceful = (async () => {
            if (!closed) shutdown = await request('/shutdown', {}, token, cancellation.signal);
            return Promise.all([exit, nativeExit]);
          })();
          [result, [observedCompilerExit]] = await Promise.race([graceful, deadline]);
        } catch (error) {
          failure = error;
          stopWorker();
          const [workerExit, [compilerExit, vmExit]] = await Promise.all([exit, nativeExit]);
          error.workerExit = workerExit;
          if (compilerExit) error.compilerExit = compilerExit;
          if (vmExit) error.vmExit = vmExit;
          if (shutdown) error.httpTrace = shutdown.trace;
          throw error;
        } finally {
          clearTimeout(timer);
          lines.close();
          try { cleanup(); }
          catch (error) {
            if (!failure) throw error;
            failure.cleanupError = error;
          }
        }
        const evidence = { workerExit: result, httpTrace: shutdown?.trace, observedCompilerExit };
        if(result.code!==0||result.signal!==null)throw Object.assign(new Error('RCLC_HTTP_UNCLEAN_EXIT'),evidence);
        const { compilerExit, interruptedCompile } = shutdown?.reply ?? {};
        const clean = compilerExit?.code === 0 && compilerExit.signal === null && interruptedCompile === undefined;
        const cancelled = compilerExit?.code === null && compilerExit.signal === 'SIGKILL'
          && lastCompile !== undefined && isDeepStrictEqual(interruptedCompile, lastCompile);
        if (compilerExit?.pid !== compilerPid || (!clean && !cancelled)
          || (compilerHost && !isDeepStrictEqual(compilerExit, observedCompilerExit))) {
          throw Object.assign(new Error('RCLC_HTTP_COMPILER_EXIT_BINDING'), { ...evidence, compilerExit, interruptedCompile });
        }
        return { ...result, compilerExit, ...(cancelled ? { interruptedCompile } : {}) };
      })();
      return disposed;
    }};
  runtimeFilesByTarget.set(target, { files: runtimeFiles, compilerExecutable });
  return target;
}
