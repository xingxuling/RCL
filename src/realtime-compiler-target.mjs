// ADAPT of src/portable-realtime-target.mjs at SHA256 cee0ca3340412d4bc9c56e2f081d4c353777ed26220a312ef103491c2eb36df7; original native process/timer transport extended to actual supplied full compiler jobs.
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
import {createTimedSequenceCompiler} from './timed-sequence-compiler.mjs';
import {stageBytecode} from './native-bytecode-output.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
import {defaultNativeExecutablePath} from './native-vm-materialization.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),SOURCE='examples/runtime-hosts/realtime-gate.rcl',sha=b=>createHash('sha256').update(b).digest('hex'),cache=new Map();
const error=(code,message=code)=>Object.assign(new Error(message),{code}),sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function capture(bytes){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-realtime-compiler-'));if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-realtime-compiler-'))throw error('RCLC_REALTIME_TEMP_SCOPE');const paths=bytes.map((_v,i)=>path.join(directory,'input-'+i)),close=()=>fs.rmSync(directory,{recursive:true,force:true});try{bytes.forEach((v,i)=>fs.writeFileSync(paths[i],v));}catch(caught){close();throw caught;}return{paths,close};}

function bindRequestPath(file) {
  if (typeof file !== 'string' || file.length === 0) return file;
  if (process.platform === 'win32') return path.resolve(file);
  return path.isAbsolute(file) ? file : `${process.cwd()}/${file}`;
}

/** Actual supplied complete compiler and program jobs under the original native RCL soft scheduler. */
export async function createRealtimeCompilerTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw error('RCLC_TIMED_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw error('RCLC_TIMED_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw error('RCLC_TIMED_LINUX_X64_REQUIRED');
  const native=createPortableNativeTarget(host,{requireSourceBinding:true}),binary=path.join(ROOT,native.binding.binary.path);
  const executeNative = createRealtimeNativeVm({ binary, binaryDigest: native.binding.binary.sha256, error, includeOutput: true });
  const compilerPath=host==='linux'?path.join(ROOT,native.binding.compilerBinary.path):undefined;
  const daemonPath=host==='linux'?path.join(ROOT,'native/linux/rclvmd'):undefined;
  const source=fs.readFileSync(path.join(ROOT,SOURCE),'utf8'),sourceHash=sha(source);
  const key=sourceHash+':'+native.binding.compilerBinary.sha256+':'+native.binding.compilerArtifact.sha256;
  let compiled=cache.get(key);if(!compiled){compiled=compileRealitySessionNative(source,{compilerPath});cache.set(key,compiled);}
  const controller=await createNativeRealitySession(source,{bytecode:compiled.bytecode,daemonPath}),initial=controller.snapshot();
  let compiler;
  try{
    if(!initial.native.sourceBound||!initial.native.stateRootsIndependentlyVerified)throw error('RCLC_REALTIME_CONTROLLER_UNBOUND');
    compiler=await createTimedSequenceCompiler({host});
  }catch(caught){await controller.close();native.dispose();throw caught;}
  const boundAssets = [native.binding.compilerBinary, native.binding.compilerArtifact, ...compiler.binding.sourceBindings];
  const boundInputs = [binary, daemonPath ?? defaultNativeExecutablePath(ROOT, 'rclvmd'), path.join(ROOT, SOURCE),
    compiler.executablePath, process.execPath, ...boundAssets.map(asset => path.resolve(ROOT, asset.path))];
  const ledger=[];let busy=false,closed=false,sequence=0,active,disposed,activeCancel=null;
  const clock={kind:'node.performance.now',timeOrigin:performance.timeOrigin,processPid:process.pid,nodeVersion:process.version,binaryPath:process.execPath,sha256:sha(fs.readFileSync(process.execPath))},controllerBinding={sourcePath:SOURCE,sourceHash,programRoot:compileReality(source).programRoot,bytecodeHash:sha(compiled.bytecode),compilerEvidence:compiled.evidence,daemonRoot:initial.native.daemonRoot,daemonSourceRoot:initial.native.sourceRoot,processId:initial.native.processId};
  const binding={owner:'RCL_COMPLETE_COMPILER_SOFT_REALTIME',environment:'realtime-runtime',compiler:compiler.binding,runtimeOwner:{...native.binding,context:'realtime-runtime',clock,controller:controllerBinding,maxInFlight:1,hardRealtimeClaimed:false,osInterruptGuaranteeClaimed:false,externalEffectsClaimed:false},compileRootKind:'SHA256_SOURCE_BYTES',executeRootKind:'RCL_PROGRAM_ROOT',referenceCompilationUsed:false,referenceExecutionUsed:false,securitySandboxClaimed:false,hardRealtimeClaimed:false,osInterruptGuaranteeClaimed:false,externalEffectsClaimed:false,maxInFlight:1};
  const invoke = command => recordNativeControllerInvocation(controller, ledger, command);
  function ready(){if(closed)throw error('RCLC_REALTIME_CLOSED');if(busy)throw error('RCLC_REALTIME_BACKPRESSURE');}
  async function runExclusive(run){
    ready();busy=true;active=run();
    try{return await active;}finally{busy=false;active=undefined;}
  }
  async function waitUntil(release,signal){let timerCount=0;while(performance.now()<release){if(signal.aborted)throw error('RCL_REALTIME_CANCELLED');await sleep(Math.min(10,Math.max(1,release-performance.now())));timerCount++;}if(signal.aborted)throw error('RCL_REALTIME_CANCELLED');return timerCount;}
  function operation(kind, inputRoot, inputCompilerHash, artifactHash, run, outputFile, options, inputs) {
    return runExclusive(async () => {
      const started = performance.now();
      const release = started + (options.notBeforeMs ?? 2);
      const deadline = started + (options.deadlineMs ?? (kind === 'compile' ? 50000 : 2000));
      const before = controller.snapshot(), start = ledger.length, index = ++sequence, nonce = randomUUID();
      const cancellation = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal;
      activeCancel = () => cancellation.abort();
      let entry, completion, settlement, nativeTrace, value, admittedAt, publishedAt;
      let timerCount = 0, nativeCalled = false, filePublished = false;
      let stagedOutput, publicationAuthorization;
      try {
        if (!Number.isFinite(release) || !Number.isFinite(deadline) || (options.notBeforeMs ?? 2) < 0) {
          throw error('RCL_REALTIME_TIME_ARGUMENT');
        }
        timerCount = await waitUntil(Math.min(release, deadline), signal);
        admittedAt = performance.now();
        entry = await invoke({ rule: 'admit', inputs: {
          'event.root': inputRoot, 'event.now': admittedAt, 'event.release': release,
          'event.deadline': deadline, 'event.cancelled': signal.aborted,
        } });
        if (entry.status !== 'realized') throw error('RCL_REALTIME_NOT_RELEASED_OR_EXPIRED');
        if (signal.aborted) throw error('RCL_REALTIME_CANCELLED');
        if (performance.now() > deadline) throw error('RCL_REALTIME_DEADLINE_EXPIRED');
        nativeCalled = true;
        value = await run(deadline, signal);
        nativeTrace = value.nativeTrace;
        if (outputFile) {
          ensureNativeCompilerOutputIsSeparate(outputFile, inputs);
          stagedOutput = stageBytecode(outputFile, value.bytecode);
        }

        publishedAt = performance.now();
        const publicationInputs = { 'event.now': publishedAt, 'event.success': true, 'event.cancelled': signal.aborted };
        if (stagedOutput) {
          // Retain the non-mutating authorization in the file publication receipt.
          publicationAuthorization = await controller.invoke({ rule: 'publish', mode: 'foresee', inputs: publicationInputs });
          if (publicationAuthorization.status !== 'projected') throw error('RCL_REALTIME_PUBLICATION_NOT_ADMITTED');
          ensureNativeCompilerOutputIsSeparate(outputFile, inputs);
          if (signal.aborted) throw error('RCL_REALTIME_CANCELLED');
          if (performance.now() > deadline) throw error('RCL_REALTIME_DEADLINE_EXPIRED');
          stagedOutput.publish();
          filePublished = true;
        }
        completion = await invoke({ rule: 'publish', inputs: publicationInputs });
        if (completion.status !== 'realized') throw error('RCL_REALTIME_PUBLICATION_NOT_ADMITTED');

        return { ...value, ms: performance.now() - started, realtimeTrace: {
          kind, index, nonce, inputRoot, inputCompilerHash, artifactHash: kind === 'compile' ? sha(value.bytecode) : artifactHash,
          nativeCalled, before, started, release, deadline, admittedAt, publishedAt, timerCount, nativeTrace, entry, completion,
          ...(outputFile ? { publicationAuthorization, filePublished } : {}),
          snapshot: controller.snapshot(), ledgerRange: { start, end: ledger.length },
        } };
      } catch (caught) {
        nativeTrace = caught.nativeTrace ?? nativeTrace;
        let settlementError;
        if (controller.snapshot().state['job.active']) {
          try {
            settlement = await invoke({ rule: 'fail', inputs: {
              'event.now': performance.now(), 'event.success': false,
              'event.cancelled': signal.aborted || caught.code === 'RCL_REALTIME_CANCELLED',
            } });
          } catch (error) {
            settlementError = { code: error.code, message: error.message };
          }
        }
        caught.compilerTrace ??= value?.compilerTrace;
        caught.realtimeFailure = {
          kind, index, nonce, inputRoot, inputCompilerHash, artifactHash: kind === 'compile' && value ? sha(value.bytecode) : artifactHash,
          nativeCalled, before, started, release, deadline, admittedAt: admittedAt ?? null, publishedAt: publishedAt ?? null,
          timerCount, nativeTrace: nativeTrace ?? null, entry: entry ?? null, completion: completion ?? null, settlement: settlement ?? null,
          ...(settlementError ? { settlementError } : {}),
          ...(outputFile ? { publicationAuthorization: publicationAuthorization ?? null, filePublished } : {}),
          snapshot: controller.snapshot(), ledgerRange: { start, end: ledger.length },
        };
        throw caught;
      } finally {
        activeCancel = null;
        stagedOutput?.dispose();
      }
    });
  }
  const target={environment:'realtime-runtime',binding,
    async compile(compilerFile,sourceFile,outputFile,options={}){ready();
      const [seedPath, sourcePath] = [compilerFile, sourceFile].map(bindRequestPath);
      const inputs = [seedPath, sourcePath, ...boundInputs];
      const destination = bindRequestPath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const sourceBytes=fs.readFileSync(sourcePath),seed=fs.readFileSync(seedPath);if(!Buffer.from(sourceBytes.toString('utf8')).equals(sourceBytes))throw error('RCLC_REALTIME_SOURCE_UTF8');const frozen=capture([seed,sourceBytes]);try{return await operation('compile',sha(sourceBytes),sha(seed),null,(deadline,signal)=>compiler.compile(...frozen.paths,{deadline,signal}),destination,options,inputs);}finally{frozen.close();}},
    async execute(file,sourceRoot,options={}){ready();if(!/^[0-9a-f]{64}$/u.test(sourceRoot??''))throw error('RCLC_REALTIME_SOURCE_ROOT_REQUIRED');const bytes=fs.readFileSync(file),frozen=capture([bytes]);try{return await operation('execute',sourceRoot,null,sha(bytes),(deadline,signal)=>executeNative(frozen.paths[0],sourceRoot,deadline,signal),null,options);}finally{frozen.close();}},
    controllerLedger:()=>structuredClone(ledger),snapshotController:()=>controller.snapshot(),
    pause:()=>runExclusive(()=>invoke({rule:'pause'})),resume:()=>runExclusive(()=>invoke({rule:'resume'})),
    verifyTimeReversal:root=>runExclusive(async()=>{const before=controller.snapshot(),result=await invoke({rule:'admit',inputs:{'event.root':root,'event.now':before.state['clock.last']-1,'event.release':0,'event.deadline':before.state['clock.last']+2000,'event.cancelled':false}});return{before,result,after:controller.snapshot(),index:ledger.length-1};}),
    dispose(){if(disposed)return disposed;closed=true;activeCancel?.();disposed=(async()=>{if(active)await active.catch(()=>{});try{await compiler.dispose();}finally{try{await controller.close();}finally{native.dispose();}}let absent=false;try{process.kill(controllerBinding.processId,0);}catch(caught){if(caught.code==='ESRCH')absent=true;else throw caught;}if(!absent)throw error('RCLC_REALTIME_CONTROLLER_TERMINATION');return{controller:{pid:controllerBinding.processId,terminationObserved:true,exitCode:'UNAVAILABLE_FROM_REUSED_SESSION_API'}};})();return disposed;},
  };return target;
}
