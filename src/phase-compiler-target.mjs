import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {compileReality} from './compiler.mjs';
import {compileRealitySessionNative} from './session-compiler.mjs';
import {createNativeRealitySession} from './native-session.mjs';
import {recordNativeControllerInvocation} from './native-controller-ledger.mjs';
import {createCompilerDataflowTarget} from './compiler-dataflow-target.mjs';
import {publishBytecode} from './native-bytecode-output.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const SOURCES={'automation-runtime':'examples/runtime-hosts/automation-gate.rcl','simulation-runtime':'examples/runtime-hosts/simulation-clock.rcl'};
const failure=code=>Object.assign(new Error(code),{code});
function snapshotFiles(files){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-phase-inputs-')),paths=files.map((bytes,i)=>path.join(directory,'input-'+i));try{for(const [i,bytes]of files.entries())fs.writeFileSync(paths[i],bytes);}catch(error){fs.rmSync(directory,{recursive:true,force:true});throw error;}return{paths,cleanup(){if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-phase-inputs-'))throw failure('RCLC_PHASE_TEMP_SCOPE');fs.rmSync(directory,{recursive:true,force:true});}};}

/** RCL-owned admission/clock controls both supplied-artifact compilation and execution. */
export async function createPhaseCompilerTarget(environment,{host='windows'}={}){
  const sourcePath=SOURCES[environment];if(!sourcePath)throw failure('RCLC_PHASE_ENVIRONMENT');
  if(host!=='windows'&&host!=='linux')throw failure('RCLC_FLOW_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw failure('RCLC_FLOW_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw failure('RCLC_FLOW_LINUX_X64_REQUIRED');
  const source=fs.readFileSync(path.join(ROOT,sourcePath),'utf8'),sourceHash=sha(source);
  const compilerPath=host==='linux'?path.join(ROOT,'native/linux/rclc'):undefined;
  const daemonPath=host==='linux'?path.join(ROOT,'native/linux/rclvmd'):undefined;
  const compiled=compileRealitySessionNative(source,{compilerPath});
  const controller=await createNativeRealitySession(source,{bytecode:compiled.bytecode,daemonPath}),initial=controller.snapshot();let graph;
  try{if(!initial.native.sourceBound||!initial.native.stateRootsIndependentlyVerified)throw failure('RCLC_PHASE_CONTROLLER_UNBOUND');graph=await createCompilerDataflowTarget({host});}catch(error){await controller.close();throw error;}
  const ledger=[];let busy=false,closed=false,active,disposed,operations=0;
  const controllerBinding={sourcePath,sourceHash,programRoot:compileReality(source).programRoot,bytecodeHash:sha(compiled.bytecode),compilerEvidence:compiled.evidence,
    daemonRoot:initial.native.daemonRoot,daemonSourceRoot:initial.native.sourceRoot,processId:initial.native.processId};
  const binding={owner:'RCL_COMPLETE_COMPILER_PHASE',environment,controller:controllerBinding,graph:graph.binding,
    compileRootKind:'SHA256_SOURCE_BYTES',executeRootKind:'RCL_PROGRAM_ROOT',referenceCompilationUsed:false,referenceExecutionUsed:false,physicalTimeOrWorldClaimed:false,externalToolEffectsClaimed:false,securitySandboxClaimed:false};
  const invoke = command => recordNativeControllerInvocation(controller, ledger, command);
  function runExclusive(run){
    if(closed)throw failure('RCLC_PHASE_CLOSED');
    if(busy)throw failure('RCLC_PHASE_BACKPRESSURE');
    busy=true;
    active=(async()=>{try{return await run();}finally{busy=false;}})();
    return active;
  }
  function operation(kind,root,run,destination,inputs){
    return runExclusive(async()=>{
      if(!/^[0-9a-f]{64}$/u.test(root??''))throw failure('RCLC_PHASE_ROOT_REQUIRED');
      const started=performance.now(),ledgerStart=ledger.length,before=controller.snapshot();
      let entry, completion, result, publicationAuthorization, nativeCalled = false, filePublished = false;
      const simulation = environment === 'simulation-runtime';
      const finish = simulation
        ? { rule: 'advance', inputs: { 'event.time': before.state['world.time'] + 1, 'event.root': root } }
        : { rule: 'finish', inputs: { 'event.success': true } };
      try{
        entry = await invoke(simulation ? { ...finish, mode: 'foresee' } : { rule: 'admit', inputs: { 'event.root': root } });
        if(entry.status!==(simulation?'projected':'realized'))throw failure('RCLC_PHASE_NOT_ADMITTED');
        nativeCalled = true;
        result = await run();
        if (destination) {
          publicationAuthorization = simulation ? entry : await recordNativeControllerInvocation(controller, ledger,
            { ...finish, mode: 'foresee' }, { recordProjections: false });
          if (publicationAuthorization.status !== 'projected') throw failure('RCLC_PHASE_COMPLETION_NOT_ADMITTED');
          ensureNativeCompilerOutputIsSeparate(destination, inputs);
          publishBytecode(destination, result.bytecode);
          filePublished = true;
        }
        completion = await invoke(finish);
        if(completion.status!=='realized')throw failure('RCLC_PHASE_COMPLETION_NOT_ADMITTED');
        if(simulation&&entry.transition.afterRoot!==completion.transition.afterRoot)throw failure('RCLC_PHASE_PROJECTION_MISMATCH');
        operations++;
        return { ...result, ms: performance.now() - started, phaseTrace: {
          kind, root, nativeCalled, before, entry, completion, ...(destination ? { publicationAuthorization, filePublished } : {}),
          snapshot: controller.snapshot(), operation: operations, ledgerRange: { start: ledgerStart, end: ledger.length },
        } };
      }catch(error){
        let settlement = null, settlementError;
        if (!simulation && controller.snapshot().state['pipeline.active']) {
          try { settlement = await invoke({ rule: 'finish', inputs: { 'event.success': false } }); }
          catch (caught) { settlementError = { code: caught.code, message: caught.message }; }
        }
        error.stageTrace ??= result?.stageTrace;
        error.phaseTrace = {
          kind, root, nativeCalled, before, entry: entry ?? null, completion: completion ?? null, settlement,
          ...(settlementError ? { settlementError } : {}),
          ...(destination ? { publicationAuthorization: publicationAuthorization ?? null, filePublished } : {}),
          snapshot: controller.snapshot(), ledgerRange: { start: ledgerStart, end: ledger.length },
        };
        throw error;
      }
    });
  }
  return{environment,binding,
    async compile(compilerFile, sourceFile, outputFile) {
      const inputs = [compilerFile, sourceFile].map(bindFilePath);
      const destination = bindFilePath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const sourceBytes = fs.readFileSync(inputs[1]);
      const compilerBytes = fs.readFileSync(inputs[0]);
      if (!Buffer.from(sourceBytes.toString('utf8')).equals(sourceBytes)) throw failure('RCLC_PHASE_SOURCE_UTF8');
      const frozen = snapshotFiles([compilerBytes, sourceBytes]);
      try {
        return await operation('compile', sha(sourceBytes), () => graph.compile(...frozen.paths), destination, inputs);
      } finally {
        frozen.cleanup();
      }
    },
    async execute(file,sourceRoot){const frozen=snapshotFiles([fs.readFileSync(file)]);try{return await operation('execute',sourceRoot,()=>graph.execute(frozen.paths[0],sourceRoot));}finally{frozen.cleanup();}},
    controllerLedger:()=>structuredClone(ledger),snapshotController:()=>controller.snapshot(),
    async pause(){return runExclusive(()=>invoke({rule:'pause'}));},
    async resume(){return runExclusive(()=>invoke({rule:'resume'}));},
    async verifyTimeReversal(root){if(environment!=='simulation-runtime')return null;return runExclusive(async()=>{const before=controller.snapshot(),result=await invoke({rule:'advance',inputs:{'event.time':before.state['world.time']-1,'event.root':root}}),after=controller.snapshot();if(result.status!=='not-triggered'||before.stateRoot!==after.stateRoot)throw failure('RCLC_PHASE_TIME_REVERSAL');return{before,result,after,index:ledger.length-1};});},
    async dispose(){if(disposed)return disposed;closed=true;disposed=(async()=>{if(active)await active.catch(()=>{});let ended;try{ended=await graph.dispose();}finally{await controller.close();}let absent=false;try{process.kill(controllerBinding.processId,0);}catch(error){if(error.code==='ESRCH')absent=true;else throw error;}if(!absent)throw failure('RCLC_PHASE_CONTROLLER_TERMINATION');return{graph:ended,controller:{pid:controllerBinding.processId,terminationObserved:true,exitCode:'UNAVAILABLE_FROM_REUSED_SESSION_API'}};})();return disposed;},
  };
}
