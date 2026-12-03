import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {MessageChannel,Worker} from 'node:worker_threads';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {isDeepStrictEqual} from 'node:util';
import {publishBytecode} from './native-bytecode-output.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {hostLinuxCompilerBuild,hostDataflowCompiler,hostDataflowVm} from './dataflow-native-process.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
import {RCL_SEMANTIC_STATE_ROOT_V2, verifyNativeSemanticStateRoot} from './semantic-state-root.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');

function publishFlowOutput(destination, inputs, bytecode, evidence) {
  try {
    ensureNativeCompilerOutputIsSeparate(destination, inputs);
    publishBytecode(destination, bytecode);
  } catch (error) {
    throw Object.assign(error, evidence);
  }
}

function hasBoundWorkerAssets(binding, role) {
  const asset = role === 'compile' ? binding.compiler?.binary : binding.vm;
  if (typeof asset?.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(asset.sha256)) return false;
  if (role === 'execute') return typeof asset.path === 'string' && asset.path.length > 0;
  return Number.isSafeInteger(binding.compiler.pid) && binding.compiler.pid > 0 && Array.isArray(binding.compiler.sourceBindings);
}

/** Actual compiler and VM stage workers, linked artifacts, one bounded flow in flight. */
export async function createCompilerDataflowTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw new Error('RCLC_FLOW_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw new Error('RCLC_FLOW_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw new Error('RCLC_FLOW_LINUX_X64_REQUIRED');
  const session=randomUUID(),peers=[],workerFile='src/compiler-dataflow-worker.mjs';let busy=false,closed=false,active,disposed;
  function create(role){
    const stageRoot = path.resolve(os.tmpdir());
    const directory = fs.mkdtempSync(path.join(stageRoot, 'rcl-compiler-flow-'));
    let compilerRoot, channel, processHost, buildChannel, buildHost, worker;
    function removeWorkspaces() {
      const failures = [];
      for (const workspace of compilerRoot ? [directory, compilerRoot] : [directory]) {
        try { fs.rmSync(workspace, { recursive: true, force: true }); }
        catch (error) { failures.push(error); }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'RCLC_FLOW_CLEANUP_FAILED');
    }
    try {
      channel = new MessageChannel();
      if (role === 'compile') {
        compilerRoot = fs.mkdtempSync(path.join(stageRoot, 'rcl-flow-native-'));
        processHost = hostDataflowCompiler(channel.port1, compilerRoot, host);
        if (host === 'linux') {
          buildChannel = new MessageChannel();
          buildHost = hostLinuxCompilerBuild(buildChannel.port1, compilerRoot);
        }
      } else processHost = hostDataflowVm(channel.port1, directory, host);
      worker = new Worker(new URL('./compiler-dataflow-worker.mjs', import.meta.url), {
        workerData: { role, session, host, directory, stageRoot, nativePort: channel.port2, buildPort: buildChannel?.port2 },
        transferList: buildChannel ? [channel.port2, buildChannel.port2] : [channel.port2],
        ...(compilerRoot ? { env: { ...process.env, TMPDIR: compilerRoot, TEMP: compilerRoot, TMP: compilerRoot } } : {}),
        execArgv: [],
      });
    } catch (error) {
      channel?.port1.close();
      channel?.port2.close();
      buildChannel?.port1.close();
      buildChannel?.port2.close();
      try { removeWorkspaces(); }
      catch (cleanupError) { error.cleanupErrors = [{ role, error: cleanupError }]; }
      throw error;
    }
    let pending, sequence = 0, readyResolve, readyReject, ended = false, retiredRequestId, shutdown;
    const greeting = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const startupTimer = setTimeout(() => {
      const code = 'RCLC_FLOW_STARTUP_TIMEOUT';
      readyReject(Object.assign(new Error(`${code}: ${role}`), { code }));
    }, host === 'linux' ? 135_000 : 15_000);
    const ready = greeting.finally(() => clearTimeout(startupTimer));
    function rejectPending(error) {
      if (!pending) return;
      const item = pending;
      pending = undefined;
      clearTimeout(item.timer);
      item.reject(error);
    }
    const exit = new Promise(resolve => worker.once('exit', async code => {
      ended = true;
      readyReject(new Error('RCLC_FLOW_STARTUP_EXIT:' + code));
      rejectPending(new Error('RCLC_FLOW_WORKER_EXIT:' + code));
      const outcome = { role, threadId: peer.threadId, code };
      try {
        const [nativeExit] = await Promise.all([processHost.close(), buildHost?.close()]);
        if (code !== 0 && nativeExit) outcome[role === 'compile' ? 'compilerExit' : 'vmExit'] = nativeExit;
        removeWorkspaces();
      } catch (error) { outcome.cleanupError = error; }
      resolve(outcome);
    }));
    const peer={role,threadId:worker.threadId,worker,ready,exit,expectNativeExecution:processHost.expect,
      get executable() { return processHost.executable; }};peers.push(peer);
    worker.on('error',error=>{readyReject(error);rejectPending(error);});
    worker.on('message',message=>{
      if (message?.ready) {
        peer.greeted = true;
        const reported = message.binding;
        if (reported?.role !== role || reported.session !== session || reported.threadId !== peer.threadId || reported.hostPid !== process.pid
          || !hasBoundWorkerAssets(reported, role)) {
          const code = 'RCLC_FLOW_READY_BINDING';
          readyReject(Object.assign(new Error(code), { code }));
          return;
        }
        peer.binding = reported;
        readyResolve(reported);
        return;
      }
      if (retiredRequestId !== undefined && message?.id === retiredRequestId) return;
      const item = pending;
      if (!item || item.id !== message?.id) {
        if (!shutdown) retirePeer('RCLC_FLOW_REPLY_BINDING');
        return;
      }
      pending=undefined;clearTimeout(item.timer);const t=message.trace;
      if(t?.role!==role||t.session!==session||t.threadId!==peer.threadId||t.hostPid!==process.pid||t.id!==item.id||t.flowId!==item.flowId||t.operation!==item.operation){
        const code = 'RCLC_FLOW_REPLY_BINDING';
        item.reject(Object.assign(new Error(code), { code }));
        return;
      }
      if(!message.ok){
        const error=new Error(message.message);error.code=message.code;error.stageTrace=t;
        if (message.cleanupError) error.cleanupError = message.cleanupError;
        item.reject(error);
      }else item.resolve(message);
    });
    peer.request=(operation,body,flowId)=>{
      if (ended || (shutdown && operation !== 'shutdown')) return Promise.reject(new Error('RCLC_FLOW_WORKER_CLOSED'));
      if (pending) return Promise.reject(new Error('RCLC_FLOW_STAGE_BACKPRESSURE'));
      const id = ++sequence;
      const promise = new Promise((resolve, reject) => {
        const timer = operation === 'shutdown' ? undefined : setTimeout(() => retirePeer('RCLC_FLOW_STAGE_TIMEOUT'), 300_000);
        pending = { id, flowId, operation, resolve, reject, timer };
      });
      try { worker.postMessage({ id, flowId, operation, ...body }); }
      catch (error) { rejectPending(error); }
      return promise;
    };
    function retirePeer(code) {
      const item = pending;
      pending = undefined;
      retiredRequestId = item?.id;
      clearTimeout(item?.timer);
      const error = Object.assign(new Error(code), { code });
      peer.shutdown().then(async trace => {
        if (item) item.reject(Object.assign(error, { shutdownTrace: trace, workerExit: await exit }));
      }, cleanupError => item?.reject(Object.assign(error, { cleanupError })));
    }
    peer.shutdown = () => shutdown ??= (async () => {
      let timer;
      try {
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const code = 'RCLC_FLOW_SHUTDOWN_TIMEOUT';
            reject(Object.assign(new Error(code), { code }));
          }, 10_000);
        });
        const completed = peer.request('shutdown', {}, randomUUID()).then(async ({ trace }) => {
          const workerExit = await exit;
          if (workerExit.cleanupError) throw Object.assign(new Error('RCLC_FLOW_CLEANUP_FAILED', { cause: workerExit.cleanupError }), { workerExit });
          if (workerExit.code !== 0) throw Object.assign(new Error('RCLC_FLOW_UNCLEAN_WORKER_EXIT'), { workerExit });
          return trace;
        });
        return await Promise.race([completed, deadline]);
      } catch (error) {
        rejectPending(error);
        await worker.terminate();
        error.workerExit ??= await exit;
        throw error;
      } finally { clearTimeout(timer); }
    })();
    return peer;
  }
  let compiler,execution;
  try{
    compiler=create('compile');execution=create('execute');
    await Promise.all([compiler.ready,execution.ready]);
    if(compiler.threadId===execution.threadId)throw new Error('RCLC_FLOW_DISTINCT_WORKERS_REQUIRED');
  }catch(error){
    const cleanup = await Promise.allSettled(peers.map(async peer=>{
      // A peer can still be waiting for its first reply, including when the second constructor throws.
      void peer.ready.catch(() => {});
      if (peer.greeted) { await peer.shutdown(); return; }
      await peer.worker.terminate();
      const { cleanupError } = await peer.exit;
      if (cleanupError) throw cleanupError;
    }));
    const cleanupErrors = cleanup.flatMap((outcome, index) => outcome.status === 'rejected'
      ? [{ role: peers[index].role, error: outcome.reason }] : []);
    if (cleanupErrors.length) error.cleanupErrors = [...(error.cleanupErrors ?? []), ...cleanupErrors];
    throw error;
  }
  const assets = [execution.binding.vm, compiler.binding.compiler.binary, ...compiler.binding.compiler.sourceBindings];
  const runtimeFiles = [path.join(ROOT, workerFile), process.execPath,
    ...assets.filter(asset => typeof asset?.path === 'string').map(asset => path.resolve(ROOT, asset.path))];
  if (compiler.executable) runtimeFiles.push(compiler.executable);
  const binding={owner:'RCL_COMPLETE_COMPILER_DATAFLOW',environment:'dataflow-runtime',session,hostPid:process.pid,maxInFlight:1,
    stages:structuredClone([compiler.binding,execution.binding]),worker:{path:workerFile,sha256:sha(fs.readFileSync(path.join(ROOT,workerFile)))},
    hostRuntime:{path:process.execPath,sha256:sha(fs.readFileSync(process.execPath)),version:process.version},referenceCompilationUsed:false,referenceExecutionUsed:false,externalStreamClaimed:false,multiHostClaimed:false,securitySandboxClaimed:false};
  async function flow(operation){
    if(closed)throw new Error('RCLC_FLOW_CLOSED');if(busy)throw new Error('RCLC_FLOW_BACKPRESSURE');busy=true;
    active=(async()=>{try{return await operation(randomUUID());}finally{busy=false;}})();return active;
  }
  async function compileStage(compilerFile,sourceFile,flowId,sourceHashOverride){
    const started=performance.now(),bytes=fs.readFileSync(compilerFile),sourceBytes=fs.readFileSync(sourceFile);
    const source=sourceBytes.toString('utf8'),sourceHash=sha(sourceBytes),compilerHash=sha(bytes);
    if(!Buffer.from(source,'utf8').equals(sourceBytes))throw new Error('RCLC_FLOW_SOURCE_UTF8');
    const reply=await compiler.request('compile',{bytes,inputHash:compilerHash,sourceBytes,sourceHash:sourceHashOverride??sourceHash},flowId);
    const bytecode=Buffer.from(reply.bytecode),trace=reply.trace,native=trace.nativeCompilerTrace;
    if(trace.inputHash!==compilerHash||trace.sourceHash!==sourceHash||trace.outputHash!==sha(bytecode)
      ||native.compilerHash!==compilerHash||native.sourceHash!==sourceHash||native.artifactHash!==trace.outputHash
      ||native.nativePid!==compiler.binding.compiler.pid)throw new Error('RCLC_FLOW_COMPILE_BINDING');
    return{bytecode,stageTrace:trace,ms:performance.now()-started};
  }
  async function executeStage(bytes,sourceRoot,flowId,fromCompile){
    const started = performance.now();
    const inputHash = sha(bytes);
    const invocation = execution.expectNativeExecution(inputHash);
    const reply = await execution.request('execute', { bytes, inputHash, sourceRoot, fromCompile }, flowId)
      .catch(error => {
        if (error.stageTrace) error.stageTrace.nativeCalled = invocation.dispatched;
        throw error;
      })
      .finally(invocation.release);
    const trace = reply.trace;
    try {
      if (trace.inputHash !== inputHash || trace.sourceRoot !== sourceRoot || reply.result?.sourceRoot !== sourceRoot
        || !isDeepStrictEqual(trace.fromCompile, fromCompile)) {
        const code = 'RCLC_FLOW_EXECUTE_BINDING';
        throw Object.assign(new Error(code), { code });
      }
      const code = 'RCLC_FLOW_VM_PROCESS_BINDING';
      const receipt = invocation.receipt;
      if (trace.nativeCalled !== true || receipt?.status !== 0 || receipt.signal !== null
        || !isDeepStrictEqual(trace.nativeExecutionTrace, receipt)) throw Object.assign(new Error(code), { code });
      const options = { requireNativeRoot: true, expectedAlgorithm: RCL_SEMANTIC_STATE_ROOT_V2 };
      const result = verifyNativeSemanticStateRoot(JSON.parse(receipt.stdout), options);
      if (!isDeepStrictEqual(reply.result, result)) {
        verifyNativeSemanticStateRoot(reply.result, options);
        throw Object.assign(new Error(code), { code });
      }
      return { result, stageTrace: trace, ms: performance.now() - started };
    } catch (error) {
      throw Object.assign(error, { stageTrace: trace });
    }
  }
  return{environment:'dataflow-runtime',binding,
    compile:(compilerFile,sourceFile,outputFile)=>flow(async id=>{
      const files = [compilerFile, sourceFile].map(bindFilePath);
      const inputs = [...files, ...runtimeFiles];
      const destination = bindFilePath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const result = await compileStage(...files, id);
      if (destination) {
        publishFlowOutput(destination, inputs, result.bytecode, { stageTrace: result.stageTrace });
      }
      return result;
    }),
    execute:(file,sourceRoot)=>flow(id=>executeStage(fs.readFileSync(file),sourceRoot,id,null)),
    compileAndExecute:(compilerFile,sourceFile,sourceRoot,outputFile)=>flow(async id=>{
      const files = [compilerFile, sourceFile].map(bindFilePath);
      const inputs = [...files, ...runtimeFiles];
      const destination = bindFilePath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const compiled=await compileStage(...files,id),edge={flowId:id,threadId:compiler.threadId,id:compiled.stageTrace.id,artifactHash:sha(compiled.bytecode)};
      let executed;
      try { executed = await executeStage(compiled.bytecode, sourceRoot, id, edge); }
      catch (error) { throw Object.assign(error, { compilerStageTrace: compiled.stageTrace, edge }); }
      if (destination) {
        publishFlowOutput(destination, inputs, compiled.bytecode, {
          stageTrace: compiled.stageTrace, executionStageTrace: executed.stageTrace, edge,
        });
      }
      return { compiled, executed, edge };
    }),
    verifyInputRejection:(compilerFile,sourceFile)=>flow(async id=>{try{await compileStage(compilerFile,sourceFile,id,'0'.repeat(64));}catch(error){if(error.message==='RCLC_FLOW_SOURCE_BINDING'&&error.stageTrace?.nativeCalled===false)return{status:'PASS',stageTrace:error.stageTrace};throw error;}throw new Error('RCLC_FLOW_INPUT_NOT_REJECTED');}),
    dispose(){
      if(disposed)return disposed;closed=true;disposed=(async()=>{
        await active?.catch(()=>{});
        const ended=await Promise.allSettled(peers.map(peer=>peer.shutdown()));
        const exits=await Promise.all(peers.map(peer=>peer.exit));
        const failure=ended.find(result=>result.status==='rejected');
        if(failure)throw failure.reason;
        if(exits.some(exit=>exit.code!==0))throw new Error('RCLC_FLOW_UNCLEAN_WORKER_EXIT');
        return{shutdown:ended.map(result=>result.value),exits};
      })();return disposed;
    },
  };
}
