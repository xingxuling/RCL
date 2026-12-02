import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parentPort,threadId,workerData} from 'node:worker_threads';
import {createHash} from 'node:crypto';
import {withCompilerRequestFiles} from './compiler-request-files.mjs';
import {createLinuxResidentCompiler} from './linux-resident-compiler.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {createResidentSequenceCompiler} from './resident-sequence-compiler.mjs';
import {runBoundNativeProcessAsync} from './native-vm-process.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex'),{role,session,host='windows'}=workerData;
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
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-compiler-flow-'));let compiler,busy=false,sequence=0;
function cleanup(){if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-compiler-flow-'))throw new Error('RCLC_FLOW_CLEANUP_SCOPE');fs.rmSync(directory,{recursive:true,force:true});}
try{
  if(role==='compile')compiler=await (host==='linux'?createLinuxResidentCompiler():createResidentSequenceCompiler());
}catch(error){cleanup();throw error;}
const binding={role,session,threadId,hostPid:process.pid,compiler:compiler?.binding??null,
  vm:vmBinding};
parentPort.postMessage({ready:true,binding});
parentPort.on('message',async message=>{
  const trace={role,session,threadId,hostPid:process.pid,id:message.id,flowId:message.flowId,sequence:++sequence,operation:message.operation,
    inputHash:message.inputHash,sourceHash:message.sourceHash??null,sourceRoot:message.sourceRoot??null,fromCompile:message.fromCompile??null,nativeCalled:false};
  if(busy)return parentPort.postMessage({ok:false,id:message.id,code:'RCLC_FLOW_WORKER_BACKPRESSURE',message:'RCLC_FLOW_WORKER_BACKPRESSURE',trace});
  busy=true;
  try{
    if(message.operation==='shutdown'){
      try{trace.compilerExit=compiler?await compiler.dispose():null;}finally{cleanup();}
      parentPort.postMessage({ok:true,id:message.id,trace});parentPort.close();return;
    }
    if(message.operation!==role||!/^[0-9a-f-]{36}$/u.test(message.flowId))throw new Error('RCLC_FLOW_ROLE_BINDING');
    const bytes=Buffer.from(message.bytes);if(sha(bytes)!==message.inputHash)throw new Error('RCLC_FLOW_INPUT_BINDING');
    if(role==='compile'){
      if(!(message.sourceBytes instanceof Uint8Array))throw new Error('RCLC_FLOW_SOURCE_BINDING');
      const source=Buffer.from(message.sourceBytes);
      if(sha(source)!==message.sourceHash||!Buffer.from(source.toString('utf8'),'utf8').equals(source))throw new Error('RCLC_FLOW_SOURCE_BINDING');
      const result=await withCompilerRequestFiles(directory,[[message.inputHash+'.rbc',bytes],[message.sourceHash+'.rcl',source]],(seed,file)=>{
        trace.nativeCalled=true;
        return compiler.compile(seed,file);
      });
      trace.nativeCompilerTrace=result.compilerTrace;trace.outputHash=sha(result.bytecode);trace.outputBytes=result.bytecode.length;
      parentPort.postMessage({ok:true,id:message.id,trace,bytecode:result.bytecode});return;
    }
    if(message.fromCompile&&message.fromCompile.artifactHash!==message.inputHash)throw new Error('RCLC_FLOW_EDGE_BINDING');
    if(!/^[0-9a-f]{64}$/u.test(message.sourceRoot??''))throw new Error('RCLC_FLOW_SOURCE_ROOT');
    const executed = await withCompilerRequestFiles(directory, [[message.inputHash + '.rbc', bytes]], file =>
      runBoundNativeProcessAsync(vm, file, message.sourceRoot, {
        binaryDigest: vmBinding.sha256,
        binaryErrorCode: 'RCLC_FLOW_VM_BINARY_BINDING',
        utf8ErrorCode: 'RCLC_FLOW_VM_UTF8_INVALID',
        sourceRootErrorMessage: 'RCLC_FLOW_SOURCE_ROOT_MISMATCH',
        onDispatch: () => { trace.nativeCalled = true; },
      }));
    trace.nativeExecutionTrace = executed.trace;
    parentPort.postMessage({ok:true,id:message.id,trace,result:executed.result});
  } catch (error) {
    if (error.compilerTrace) trace.nativeCompilerTrace = error.compilerTrace;
    if (error.nativeExecutionTrace) trace.nativeExecutionTrace = error.nativeExecutionTrace;
    parentPort.postMessage({ok:false,id:message.id,code:error.code??null,message:error.message,trace});
  }
  finally{busy=false;}
});
