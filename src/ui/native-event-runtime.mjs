import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {compileReality} from '../compiler.mjs';
import {compileRealityToBytecode} from '../bytecode.mjs';
import {createPortableNativeTarget} from '../portable-native-vm.mjs';
import {prepareNativeUiEventLowering,projectNativeUiResult} from './native-event-lowering.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
const fail=code=>Object.assign(new Error(code),{code});
const createHostTarget = () => createPortableNativeTarget(process.platform === 'linux' ? 'linux' : 'windows');
const COMPILED_EVENT_LIMIT = 32;
export function nativeUiExecutionErrorCode(error) {
  const native = error.nativeError;
  if (native?.code === 'RCL_SEMANTIC_ASSERT' && native.diagnostic?.format === 'rcl.semantic-diagnostic.v1') {
    return native.diagnostic.code;
  }
  return native?.code ?? /"code"\s*:\s*"([A-Z0-9_]+)"/u.exec(error.message)?.[1]
    ?? /\b(RCL_AUTHORITY_DENIED)\b/u.exec(error.message)?.[1] ?? error.code ?? null;
}
/** Current UI state and render properties only come from the selected RCL target. */
export async function createNativeUiEventRuntime(source, {
  factory = createHostTarget,
} = {}) {
  const preparation = prepareNativeUiEventLowering(source);
  const target=await factory(),directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-ui-native-')),ledger=[],failures=[];
  const compiledEvents = factory === createHostTarget ? new Map() : null;
  let projection, busy = false, closed = false;
  // Ledger index zero is the initial projection. Subsequent commits advance its revision.
  const revision = () => ledger.length - 1;

  async function stageEvent(source, file, artifact) {
    const cached = compiledEvents?.get(source);
    if (cached) {
      fs.writeFileSync(artifact, cached.bytecode);
      return { ...cached, compilation: { ...structuredClone(cached.compilation), ms: 0, cacheHit: true } };
    }
    fs.writeFileSync(file, source);
    const { bytecode, ...compilation } = await target.compile(file, artifact);
    const reference = compileReality(source);
    if (!bytecode.equals(compileRealityToBytecode(reference))) throw fail('RCL_UI_NATIVE_BYTE_PARITY');
    const verified = { bytecode, compilation, sourceRoot: reference.programRoot, artifactHash: sha(bytecode) };
    if (compiledEvents) {
      if (compiledEvents.size >= COMPILED_EVENT_LIMIT) compiledEvents.delete(compiledEvents.keys().next().value);
      compiledEvents.set(source, verified);
    }
    return { ...verified, compilation: { ...structuredClone(compilation), cacheHit: false } };
  }

  async function run(event,authorized=true){
    const route = projection?.navigation?.currentRoute ?? null;
    const started=performance.now(),lowered=preparation.lower({state:projection?.state,event,authorized,route}),file=path.join(directory,randomUUID()+'.rcl'),artifact=file+'.rbc';
    const { compilation, sourceRoot, artifactHash } = await stageEvent(lowered.source, file, artifact);
    let executed;
    try{executed=await target.execute(artifact,sourceRoot);}catch(error){failures.push({index:failures.length,event:lowered.event,authorized,source:lowered.source,sourceHash:sha(lowered.source),sourceRoot,artifactHash,
      beforeState:lowered.beforeState,beforeStateRoot:lowered.beforeStateRoot,code:nativeUiExecutionErrorCode(error),diagnostic:error.message,
      contextFailure:error.realtimeFailure??error.scientificFailure??error.aiFailure??null});throw error;}
    const {result: nativeResult, ...runtime} = executed;
    const next = projectNativeUiResult(lowered, nativeResult);
    const record={index:ledger.length,event:lowered.event,authorized,uiSourceHash:lowered.uiSourceHash,uiRoot:lowered.ui.semanticRoot,source:lowered.source,sourceHash:sha(lowered.source),sourceRoot,artifactHash,
      beforeState:lowered.beforeState,beforeStateRoot:lowered.beforeStateRoot,projection:next,nativeResult,compileMs:compilation.ms,executeMs:runtime.ms,totalMs:performance.now()-started,
      ...(next.navigation ? {beforeRoute: lowered.beforeRoute, afterRoute: next.navigation.currentRoute} : {}),
      compilation,runtime};
    const committed = structuredClone(record);
    ledger.push(committed);
    projection = committed.projection;
    return record;
  }
  try{await run(null);}catch(error){await target.dispose();fs.rmSync(directory,{recursive:true,force:true});throw error;}
  return{target,ui:structuredClone(preparation.ui),
    snapshot:()=>({...structuredClone(projection),revision:revision()}),ledger:()=>structuredClone(ledger),failures:()=>structuredClone(failures),
    async dispatch(event,{expectedStateRoot=null,expectedRevision=null,authorized=true}={}){
      if(closed)throw fail('RCL_UI_NATIVE_CLOSED');if(busy)throw fail('RCL_UI_NATIVE_BACKPRESSURE');
      if ((expectedStateRoot && expectedStateRoot !== projection.stateRoot) || (expectedRevision !== null && expectedRevision !== revision())) {
        throw fail('RCL_UI_NATIVE_STALE_STATE');
      }
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw fail('RCL_UI_NATIVE_EVENT_UNKNOWN');
      busy=true;
      try{return await run(event,authorized);}finally{busy=false;}
    },
    async dispose(){closed=true;while(busy)await new Promise(r=>setTimeout(r,1));await target.dispose();const absolute=path.resolve(directory);if(path.dirname(absolute)!==path.resolve(os.tmpdir())||!path.basename(absolute).startsWith('rcl-ui-native-'))throw fail('RCL_UI_NATIVE_TEMP_SCOPE');fs.rmSync(directory,{recursive:true,force:true});}
  };
}
