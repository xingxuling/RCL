import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {compileReality} from './compiler.mjs';
import {compileRealitySessionNative} from './session-compiler.mjs';
import {createNativeRealitySession} from './native-session.mjs';
import {recordNativeControllerInvocation} from './native-controller-ledger.mjs';
import {createPortableNativeTarget} from './portable-native-vm.mjs';
import {createRealtimeNativeVm} from './realtime-native-vm.mjs';
import {withCompilerRequestFiles} from './compiler-request-files.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),SOURCE='examples/runtime-hosts/realtime-gate.rcl';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex'),cache=new Map();
const error=(code,message=code)=>Object.assign(new Error(JSON.stringify({code,message})),{code});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

/** Real monotonic timers and native child processes, with RCL-owned soft deadlines. */
export async function createPortableRealtimeTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw error('RCL_REALTIME_HOST_UNSUPPORTED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw error('RCL_REALTIME_LINUX_X64_REQUIRED');
  const native=createPortableNativeTarget(host,{requireSourceBinding:true});
  const compilerPath=host==='linux'?path.join(ROOT,native.binding.compilerBinary.path):undefined;
  const daemonPath=host==='linux'?path.join(ROOT,'native/linux/rclvmd'):undefined;
  const compileOwner=host==='linux'?'RCL_COMPILER_RBC_LINUX_NATIVE':'RCL_COMPILER_RBC_WINDOWS_NATIVE';
  const source=fs.readFileSync(path.join(ROOT,SOURCE),'utf8'),sourceHash=sha(source);
  const key=sourceHash+':'+native.binding.compilerBinary.sha256+':'+native.binding.compilerArtifact.sha256;
  let compiled=cache.get(key);if(!compiled){compiled=compileRealitySessionNative(source,{compilerPath});cache.set(key,compiled);}
  const controller=await createNativeRealitySession(source,{bytecode:compiled.bytecode,daemonPath});
  const initial=controller.snapshot(),binary=path.join(ROOT,native.binding.binary.path);
  const executeNative = createRealtimeNativeVm({ binary, binaryDigest: native.binding.binary.sha256, error });
  if(!initial.native.sourceBound||(host==='linux'&&!initial.native.stateRootsIndependentlyVerified)){await controller.close();native.dispose();throw error('RCL_REALTIME_CONTROLLER_UNBOUND');}
  let busy=false,disposed=false,sequence=0,activeCancel=null;const ledger=[];
  const invoke = command => recordNativeControllerInvocation(controller, ledger, command);
  function ready(){if(disposed)throw error('RCL_REALTIME_CLOSED');if(busy)throw error('RCL_REALTIME_BACKPRESSURE');}
  async function control(rule){
    ready();busy=true;
    try{return await invoke({rule});}finally{busy=false;}
  }
  async function waitUntil(release,signal){
    let timerCount=0;
    while(performance.now()<release){if(signal?.aborted)throw error('RCL_REALTIME_CANCELLED');await sleep(Math.min(10,Math.max(1,release-performance.now())));timerCount++;}
    if(signal?.aborted)throw error('RCL_REALTIME_CANCELLED');return timerCount;
  }
  const target={environment:'realtime-runtime',binding:{...native.binding,context:'realtime-runtime',
      execution:'Actual monotonic timer release, asynchronous native C VM process, and source-owned soft deadline/publication',
      clock:{kind:'node.performance.now',timeOrigin:performance.timeOrigin,processPid:process.pid,nodeVersion:process.version,binaryPath:process.execPath,sha256:sha(fs.readFileSync(process.execPath))},
      controller:{sourcePath:SOURCE,sourceHash,programRoot:compileReality(source).programRoot,bytecodeHash:sha(compiled.bytecode),compilerEvidence:compiled.evidence,
        daemonRoot:initial.native.daemonRoot,daemonSourceRoot:initial.native.sourceRoot,processId:initial.native.processId},
      deadlineScope:'observed monotonic admission/completion samples; transport and OS scheduling are not hard realtime',
      hardRealtimeClaimed:false,osInterruptGuaranteeClaimed:false,externalEffectsClaimed:false,maxInFlight:1},
    async compile(file,out){
      ready();
      const compilation=native.compile(file,out);return{...compilation,realtimeCompileTrace:{owner:compileOwner,sourceHash:compilation.sourceHash,artifactHash:sha(compilation.bytecode),
        compilerHash:native.binding.compilerBinary.sha256,compilerArtifactHash:native.binding.compilerArtifact.sha256}};
    },
    async execute(file,sourceRoot,options={}){
      ready();
      if(!/^[0-9a-f]{64}$/u.test(sourceRoot??''))throw error('RCL_REALTIME_SOURCE_ROOT_REQUIRED');
      const bytes=fs.readFileSync(file),artifactHash=sha(bytes),started=performance.now(),release=started+(options.notBeforeMs??2),deadline=started+(options.deadlineMs??2000);
      if(!Number.isFinite(release)||!Number.isFinite(deadline)||(options.notBeforeMs??2)<0)throw error('RCL_REALTIME_TIME_ARGUMENT');
      const cancellation=new AbortController(),signal=options.signal?AbortSignal.any([options.signal,cancellation.signal]):cancellation.signal;
      activeCancel=()=>cancellation.abort();
      busy=true;const index=++sequence,ledgerStart=ledger.length,nonce=randomUUID();let admitted=false,entry,nativeTrace,timerCount=0;
      try{
        timerCount=await waitUntil(Math.min(release,deadline),signal);const admittedAt=performance.now();
        entry=await invoke({rule:'admit',inputs:{'event.root':sourceRoot,'event.now':admittedAt,'event.release':release,'event.deadline':deadline,'event.cancelled':signal.aborted}});
        if(entry.status!=='realized')throw error('RCL_REALTIME_NOT_RELEASED_OR_EXPIRED');admitted=true;
        const executed = await withCompilerRequestFiles(os.tmpdir(), [[artifactHash + '.rbc', bytes]],
          snapshot => executeNative(snapshot, sourceRoot, deadline, signal));
        nativeTrace = executed.nativeTrace;
        const publishedAt=performance.now(),completion=await invoke({rule:'publish',inputs:{'event.now':publishedAt,'event.success':true,'event.cancelled':signal.aborted}});
        if(completion.status!=='realized')throw error('RCL_REALTIME_PUBLICATION_NOT_ADMITTED');
        return{result:executed.result,ms:performance.now()-started,realtimeTrace:{nonce,index,sourceRoot,artifactHash,stateRoot:executed.result.stateRoot,
          started,release,deadline,admittedAt,publishedAt,timerCount,nativeTrace,entry,completion,snapshot:controller.snapshot(),ledgerRange:{start:ledgerStart,end:ledger.length}}};
      }catch(caught){
        nativeTrace=caught.nativeTrace??nativeTrace;
        let settlement, settlementError;
        if (admitted && controller.snapshot().state['job.active']) {
          try {
            settlement = await invoke({ rule: 'fail', inputs: {
              'event.now': performance.now(), 'event.success': false,
              'event.cancelled': signal.aborted || caught.code === 'RCL_REALTIME_CANCELLED',
            } });
          } catch (error) {
            settlementError = { code: error.code, message: error.message };
          }
        }
        caught.realtimeFailure = {
          nonce, index, sourceRoot, artifactHash, started, release, deadline, timerCount, nativeTrace, entry, settlement,
          ...(settlementError ? { settlementError } : {}),
          snapshot: controller.snapshot(), ledgerRange: { start: ledgerStart, end: ledger.length },
        };
        throw caught;
      }finally{busy=false;activeCancel=null;}
    },
    controllerLedger(){return structuredClone(ledger);},snapshotController(){return controller.snapshot();},
    async verifyRuntimeControl(file,sourceRoot,spinArtifact,spinRoot){
      const controlStart=ledger.length,completedBefore=controller.snapshot().state['job.completed'];
      const releaseRun=await this.execute(file,sourceRoot,{notBeforeMs:20,deadlineMs:2000});
      if(releaseRun.realtimeTrace.timerCount<1||releaseRun.realtimeTrace.admittedAt<releaseRun.realtimeTrace.release)throw error('RCL_REALTIME_RELEASE_CONTROL');
      const inFlight=this.execute(file,sourceRoot,{notBeforeMs:20,deadlineMs:2000});let backpressureRejected=false;
      try{await this.execute(file,sourceRoot);}catch(caught){if(caught.code!=='RCL_REALTIME_BACKPRESSURE')throw caught;backpressureRejected=true;}
      const backpressureRun=await inFlight;
      let expiredBeforeStart;try{await this.execute(file,sourceRoot,{notBeforeMs:0,deadlineMs:-1});}catch(caught){expiredBeforeStart={code:caught.code,...caught.realtimeFailure};}
      if(expiredBeforeStart?.code!=='RCL_REALTIME_NOT_RELEASED_OR_EXPIRED'||expiredBeforeStart.nativeTrace)throw error('RCL_REALTIME_EXPIRED_DISPATCH_CONTROL');
      const beforeReverse=controller.snapshot();
      const reversal=await invoke({rule:'admit',inputs:{'event.root':sourceRoot,'event.now':beforeReverse.state['clock.last']-1,
        'event.release':0,'event.deadline':beforeReverse.state['clock.last']+2000,'event.cancelled':false}});
      if(reversal.status!=='not-triggered'||controller.snapshot().stateRoot!==beforeReverse.stateRoot)throw error('RCL_REALTIME_TIME_REVERSAL_CONTROL');
      await this.pause();let paused;try{await this.execute(file,sourceRoot);}catch(caught){paused={code:caught.code,...caught.realtimeFailure};}
      if(paused?.code!=='RCL_AUTHORITY_DENIED'||paused.nativeTrace)throw error('RCL_REALTIME_SOURCE_AUTHORITY_CONTROL');await this.resume();
      const beforeTimeout=controller.snapshot(),heartbeat=[];const pulse=setInterval(()=>heartbeat.push(performance.now()),5);let timeout;
      try{await this.execute(spinArtifact,spinRoot,{notBeforeMs:0,deadlineMs:150});}catch(caught){timeout={code:caught.code,...caught.realtimeFailure};}finally{clearInterval(pulse);}
      if(timeout?.code!=='RCL_REALTIME_DEADLINE_EXPIRED'||!timeout.nativeTrace?.exitObserved||!timeout.nativeTrace.stopSignalSent
          ||timeout.nativeTrace.stopReason!=='RCL_REALTIME_DEADLINE_EXPIRED'||heartbeat.length<1
          ||controller.snapshot().state['job.completed']!==beforeTimeout.state['job.completed']||controller.snapshot().state['job.active'])throw error('RCL_REALTIME_NATIVE_TIMEOUT_CONTROL');
      const beforeCancel=controller.snapshot(),cancellation=new AbortController();let cancellationRequestedAt,cancelled;
      const cancelTimer=setTimeout(()=>{cancellationRequestedAt=performance.now();cancellation.abort();},20);
      try{await this.execute(spinArtifact,spinRoot,{notBeforeMs:0,deadlineMs:2000,signal:cancellation.signal});}catch(caught){cancelled={code:caught.code,...caught.realtimeFailure};}finally{clearTimeout(cancelTimer);}
      if(cancelled?.code!=='RCL_REALTIME_CANCELLED'||!cancelled.nativeTrace?.exitObserved||!cancelled.nativeTrace.stopSignalSent
          ||cancelled.nativeTrace.stopReason!=='RCL_REALTIME_CANCELLED'||controller.snapshot().state['job.completed']!==beforeCancel.state['job.completed']||controller.snapshot().state['job.active'])throw error('RCL_REALTIME_NATIVE_CANCEL_CONTROL');
      const resumed=await this.execute(file,sourceRoot);
      return{status:'PASS',backpressureRejected,sourceAuthorityDenied:true,timeReversalRejected:true,expiredBeforeStart,paused,reversal,beforeReverse,
        releaseTrace:releaseRun.realtimeTrace,backpressureTrace:backpressureRun.realtimeTrace,timeout,cancelled,heartbeat,cancellationRequestedAt,
        spinArtifactHash:sha(fs.readFileSync(spinArtifact)),spinSourceRoot:spinRoot,completedBefore,
        resumedTrace:resumed.realtimeTrace,stateRoot:resumed.result.stateRoot,sourceRoot,artifactHash:sha(fs.readFileSync(file)),
        ledgerRange:{start:controlStart,end:ledger.length}};
    },
    pause:()=>control('pause'),
    resume:()=>control('resume'),
    async dispose(){disposed=true;activeCancel?.();while(busy)await sleep(1);await controller.close();native.dispose();},
  };
  return target;
}
