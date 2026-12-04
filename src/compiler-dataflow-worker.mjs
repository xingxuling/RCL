import fs from 'node:fs';
import path from 'node:path';
import {parentPort,threadId,workerData} from 'node:worker_threads';
import {createHash} from 'node:crypto';
import {compilerRequestCleanupDetails,withCompilerRequestFiles} from './compiler-request-files.mjs';
import {createLinuxResidentCompiler} from './linux-resident-compiler.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {createResidentSequenceCompiler} from './resident-sequence-compiler.mjs';
import {runBoundNativeProcessAsync} from './native-vm-process.mjs';
import {dataflowCompilerSpawn,dataflowExecFile} from './dataflow-native-process.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex'),{role,session,host='windows',directory,stageRoot,nativePort,buildPort}=workerData;
if(!['compile','execute'].includes(role)||!/^[0-9a-f-]{36}$/u.test(session))throw new Error('RCLC_FLOW_WORKER_SCOPE');
const relativeVm=host==='linux'?'native/linux/rclvm':'native/rclvm.exe';
const vm=path.join(ROOT,relativeVm);
let vmBinding=null;
if(role==='execute'){
  vmBinding={path:relativeVm,sha256:sha(fs.readFileSync(vm)),bytes:fs.statSync(vm).size};
  if(host==='linux'){
    const proof=nativeLinuxArtifactBinding(ROOT,'binary');
    if(vmBinding.sha256!==proof.binarySha256)throw new Error('RCLC_FLOW_VM_BINARY_BINDING');
    vmBinding.sourceRoot=proof.sourceRoot;
  }
}
if (path.dirname(directory) !== stageRoot || !path.basename(directory).startsWith('rcl-compiler-flow-')) throw new Error('RCLC_FLOW_CLEANUP_SCOPE');
let compiler,active,closing=false,sequence=0;
function cleanup(){fs.rmSync(directory,{recursive:true,force:true});}
try{
  if (role === 'compile') {
    const spawnProcess = dataflowCompilerSpawn(nativePort);
    const execBuild = buildPort ? dataflowExecFile(buildPort, 'build') : undefined;
    compiler = await (host === 'linux' ? createLinuxResidentCompiler({ spawnProcess, execBuild }) : createResidentSequenceCompiler({ spawnProcess }));
  }
}catch(error){cleanup();throw error;}
finally { buildPort?.close(); }
const binding={role,session,threadId,hostPid:process.pid,compiler:compiler?.binding??null,
  vm:vmBinding};
const executeFile = role === 'execute' ? dataflowExecFile(nativePort, 'execute') : undefined;
parentPort.postMessage({ready:true,binding});
function replyFailure(message, trace, error) {
  if (error.compilerTrace) trace.nativeCompilerTrace = error.compilerTrace;
  if (error.nativeExecutionTrace) trace.nativeExecutionTrace = error.nativeExecutionTrace;
  parentPort.postMessage({ ok: false, id: message.id, code: error.code ?? null, message: error.message, trace,
    cleanupError: compilerRequestCleanupDetails(error) });
}

async function shutdown(message, trace) {
  closing = true;
  const work = active;
  work?.cancellation.abort();
  try {
    try {
      const [native] = await Promise.allSettled([compiler?.dispose({ cancelActive: Boolean(work) }), work?.promise]);
      if (work) trace.interruptedStage = work.trace;
      if (native.status === 'rejected') throw native.reason;
      trace.compilerExit = native.value ?? null;
    } finally { cleanup(); }
    parentPort.postMessage({ ok: true, id: message.id, trace });
  } catch (error) { replyFailure(message, trace, error); }
  finally { nativePort.close(); parentPort.close(); }
}

async function runStage(message, trace, abortSignal) {
  try{
    if(message.operation!==role||!/^[0-9a-f-]{36}$/u.test(message.flowId))throw new Error('RCLC_FLOW_ROLE_BINDING');
    const bytes=Buffer.from(message.bytes);if(sha(bytes)!==message.inputHash)throw new Error('RCLC_FLOW_INPUT_BINDING');
    if(role==='compile'){
      if(!(message.sourceBytes instanceof Uint8Array))throw new Error('RCLC_FLOW_SOURCE_BINDING');
      const source=Buffer.from(message.sourceBytes);
      if(sha(source)!==message.sourceHash||!Buffer.from(source.toString('utf8'),'utf8').equals(source))throw new Error('RCLC_FLOW_SOURCE_BINDING');
      const result=await withCompilerRequestFiles(directory,[[message.inputHash+'.rbc',bytes],[message.sourceHash+'.rcl',source]],async (seed,file)=>{
        trace.nativeCalled=true;
        const compiled = await compiler.compile(seed,file);
        trace.nativeCompilerTrace = compiled.compilerTrace;
        trace.outputHash = sha(compiled.bytecode);
        trace.outputBytes = compiled.bytecode.length;
        return compiled;
      });
      parentPort.postMessage({ok:true,id:message.id,trace,bytecode:result.bytecode});return;
    }
    if(message.fromCompile&&message.fromCompile.artifactHash!==message.inputHash)throw new Error('RCLC_FLOW_EDGE_BINDING');
    if(!/^[0-9a-f]{64}$/u.test(message.sourceRoot??''))throw new Error('RCLC_FLOW_SOURCE_ROOT');
    const executed = await withCompilerRequestFiles(directory, [[message.inputHash + '.rbc', bytes]], async file => {
      const result = await runBoundNativeProcessAsync(vm, file, message.sourceRoot, {
        binaryDigest: vmBinding.sha256,
        binaryErrorCode: 'RCLC_FLOW_VM_BINARY_BINDING',
        utf8ErrorCode: 'RCLC_FLOW_VM_UTF8_INVALID',
        sourceRootErrorMessage: 'RCLC_FLOW_SOURCE_ROOT_MISMATCH',
        onDispatch: () => { trace.nativeCalled = true; },
        abortSignal,
        executeFile,
      });
      trace.nativeExecutionTrace = result.trace;
      return result;
    });
    parentPort.postMessage({ok:true,id:message.id,trace,result:executed.result});
  } catch (error) { replyFailure(message, trace, error); }
}

parentPort.on('message', async message => {
  const trace={role,session,threadId,hostPid:process.pid,id:message.id,flowId:message.flowId,sequence:++sequence,operation:message.operation,
    inputHash:message.inputHash,sourceHash:message.sourceHash??null,sourceRoot:message.sourceRoot??null,fromCompile:message.fromCompile??null,nativeCalled:false};
  if (closing || (active && message.operation !== 'shutdown')) {
    parentPort.postMessage({ ok: false, id: message.id, code: 'RCLC_FLOW_WORKER_BACKPRESSURE', message: 'RCLC_FLOW_WORKER_BACKPRESSURE', trace });
    return;
  }
  if (message.operation === 'shutdown') return shutdown(message, trace);
  const cancellation = new AbortController();
  const promise = runStage(message, trace, cancellation.signal);
  active = { promise, trace, cancellation };
  try { await promise; }
  finally { active = undefined; }
});
