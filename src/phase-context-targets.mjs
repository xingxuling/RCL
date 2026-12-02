import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {compileReality} from './compiler.mjs';
import {compileRealitySessionNative} from './session-compiler.mjs';
import {createNativeRealitySession} from './native-session.mjs';
import {createPortableNativeTarget} from './portable-native-vm.mjs';
import {withCompilerRequestFiles} from './compiler-request-files.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=bytes=>createHash('sha256').update(bytes).digest('hex'),cache=new Map();
const sources={'simulation-runtime':'examples/runtime-hosts/simulation-clock.rcl','automation-runtime':'examples/runtime-hosts/automation-gate.rcl'};

/** Reuse RCL-owned persistent native sessions to own clock advancement and job admission. */
export async function createPhaseContextTarget(environment,{host='windows'}={}){
  if(!Object.hasOwn(sources,environment))throw new Error('RCL_PHASE_CONTEXT_UNKNOWN:'+environment);
  if(host!=='windows'&&host!=='linux')throw new Error('RCL_PHASE_HOST_UNSUPPORTED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw new Error('RCL_PHASE_LINUX_X64_REQUIRED');
  const native=createPortableNativeTarget(host,{requireSourceBinding:true});
  const compilerPath=host==='linux'?path.join(ROOT,native.binding.compilerBinary.path):undefined;
  const daemonPath=host==='linux'?path.join(ROOT,'native/linux/rclvmd'):undefined;
  const sourcePath=sources[environment],source=fs.readFileSync(path.join(ROOT,sourcePath),'utf8'),sourceHash=sha(source);
  const key=[sourceHash,native.binding.compilerBinary.sha256,native.binding.compilerArtifact.sha256].join(':');
  let compiled=cache.get(key);if(!compiled){compiled=compileRealitySessionNative(source,{compilerPath});cache.set(key,compiled);}
  const controller=await createNativeRealitySession(source,{bytecode:compiled.bytecode,daemonPath});
  const initial=controller.snapshot(),programRoot=compileReality(source).programRoot;
  if(!initial.native.sourceBound||!initial.native.stateRootsIndependentlyVerified){await controller.close();native.dispose();throw new Error('RCL_PHASE_CONTROLLER_SOURCE_BINDING');}
  let executions=0,pending=Promise.resolve(),disposed;const ledger=[];
  async function invoke(command){
    const index=ledger.length,before=controller.snapshot();
    try{
      const result=await controller.invoke(command);ledger.push({index,command,before,result,after:controller.snapshot()});return result;
    }catch(error){ledger.push({index,command,before,error:{code:error.code,message:error.message},after:controller.snapshot()});throw error;}
  }
  async function advance(proposed,sourceRoot,mode='realize'){
    const result=await invoke({rule:'advance',mode,inputs:{'event.time':proposed,'event.root':sourceRoot}});
    if(result.status!==(mode==='realize'?'realized':'projected'))throw new Error('RCL_SIMULATION_TIME_NOT_ADVANCED');return result;
  }
  async function executeOne(file,sourceRoot){
    const started=performance.now(),ledgerStart=ledger.length;let entry,completion,proposedTime;
    if(environment==='simulation-runtime'){
      proposedTime=controller.snapshot().state['world.time']+1;entry=await advance(proposedTime,sourceRoot,'foresee');
    }
    else{
      entry=await invoke({rule:'admit',inputs:{'event.root':sourceRoot}});
      if(entry.status!=='realized')throw new Error('RCL_AUTOMATION_BUSY_OR_NOT_ADMITTED');
    }
    let execution;
    try{
      execution=native.execute(file,sourceRoot);
      if(environment==='automation-runtime')completion=await invoke({rule:'finish',inputs:{'event.success':true}});
      else{
        completion=await advance(proposedTime,sourceRoot);
        if(entry.transition.afterRoot!==completion.transition.afterRoot)throw new Error('RCL_SIMULATION_PROJECTED_FRAME_MISMATCH');
      }
    }catch(error){
      if(environment==='automation-runtime')await invoke({rule:'finish',inputs:{'event.success':false}});
      throw error;
    }
    executions++;
    return{...execution,ms:performance.now()-started,controllerTrace:{processId:initial.native.processId,programRoot,
      entry,completion:completion??null,snapshot:controller.snapshot(),execution:executions,ledgerRange:{start:ledgerStart,end:ledger.length}}};
  }
  async function enqueue(file, sourceRoot, run){
    if (disposed) throw new Error('RCL_PHASE_CLOSED');
    if (!/^[0-9a-f]{64}$/u.test(sourceRoot ?? '')) throw new Error('RCL_PHASE_EXPECTED_SOURCE_ROOT_REQUIRED');
    const bytes = fs.readFileSync(file);
    const operation = pending.then(() => withCompilerRequestFiles(os.tmpdir(), [['program.rbc', bytes]], artifact => run(artifact, sourceRoot)));
    pending = operation.catch(() => {});
    return operation;
  }
  return{environment,binding:{...native.binding,context:environment,
    execution:environment==='simulation-runtime'?'Native RCL clock gates deterministic kernel frames':'Native RCL admission/completion sessions gate local kernel jobs',
    controller:{sourcePath,sourceHash,programRoot,bytecodeHash:sha(compiled.bytecode),compilerEvidence:compiled.evidence,
      daemonRoot:initial.native.daemonRoot,daemonSourceRoot:initial.native.sourceRoot,processId:initial.native.processId},
    physicalTimeOrWorldClaimed:false,externalToolEffectsClaimed:false},
    compile(sourceFile,output){if(disposed)throw new Error('RCL_PHASE_CLOSED');return native.compile(sourceFile,output);},
    execute: (file, sourceRoot) => enqueue(file, sourceRoot, executeOne),
    snapshotController(){return controller.snapshot();},
    controllerLedger(){return structuredClone(ledger);},
    verifyContextGuard: (file, sourceRoot) => enqueue(file, sourceRoot, async (artifact, root) => {
      let timeReversalRejected;const guardStart=ledger.length;
      if(environment==='simulation-runtime'){
        const before=controller.snapshot().stateRoot;
        try{await advance(controller.snapshot().state['world.time']-1,root);timeReversalRejected=false;}catch(error){if(error.message!=='RCL_SIMULATION_TIME_NOT_ADVANCED')throw error;timeReversalRejected=true;}
        if(!timeReversalRejected||controller.snapshot().stateRoot!==before)throw new Error('RCL_SIMULATION_REVERSAL_CONTROL_FAILED');
      }
      await invoke({rule:'pause'});const paused=controller.snapshot().stateRoot;let sourceAuthorityDenied=false;
      try{await executeOne(artifact,root);}catch(error){if(error.code==='RCL_AUTHORITY_DENIED')sourceAuthorityDenied=true;else throw error;}
      if(!sourceAuthorityDenied||controller.snapshot().stateRoot!==paused)throw new Error('RCL_PHASE_DISABLED_DISPATCH_CONTROL_FAILED');
      await invoke({rule:'resume'});const resumed=await executeOne(artifact,root);
      return{status:'PASS',sourceAuthorityDenied,pausedStateRoot:paused,timeReversalRejected:timeReversalRejected??null,
        stateRoot:resumed.result.stateRoot,sourceRoot:resumed.result.sourceRoot,controllerTrace:resumed.controllerTrace,guardRange:{start:guardStart,end:ledger.length}};
    }),
    dispose(){
      return disposed??=pending.then(async()=>{try{await controller.close();}finally{native.dispose();}});
    },
  };
}
