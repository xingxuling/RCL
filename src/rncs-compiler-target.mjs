import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createPhaseCompilerTarget} from './phase-compiler-target.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {ensureNativeCompilerOutputIsSeparate,publishNativeCompilerBytecode} from './native-vm.mjs';
import {packRncsValue} from './portable-rncs-target.mjs';
import * as rncs from './vendor/rncs-reality-branch/src/index.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex'),vendorRoot=path.join(ROOT,'src/vendor/rncs-reality-branch'),failure=code=>Object.assign(new Error(code),{code});
function verifyVendor(){const p=JSON.parse(fs.readFileSync(path.join(vendorRoot,'PROVENANCE.json'),'utf8'));if(!p.upstreamSourceUnmodified)throw failure('RCLC_RNCS_VENDOR_NOT_PINNED');for(const f of p.files)if(sha(fs.readFileSync(path.join(vendorRoot,f.path)))!==f.sha256)throw failure('RCLC_RNCS_VENDOR_SOURCE_DRIFT');return p;}
function snapshotFiles(bytes){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-rncs-compiler-'));if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-rncs-compiler-'))throw failure('RCLC_RNCS_TEMP_SCOPE');const paths=bytes.map((_v,i)=>path.join(directory,'input-'+i)),close=()=>fs.rmSync(directory,{recursive:true,force:true});try{bytes.forEach((v,i)=>fs.writeFileSync(paths[i],v));}catch(error){close();throw error;}return{paths,close};}

/** Actual supplied compiler/VM work in canonical RNCS candidate plans; no production RFE commit. */
export async function createRncsCompilerTarget(options){
  const provenance=verifyVendor(),phase=await createPhaseCompilerTarget('automation-runtime',options),contextToken=randomUUID();let state={body:null,status:'empty'},generation=0,generationRoot='0'.repeat(64),closed=false,busy=false,active,disposed;
  const binding={owner:'RNCS_COMPLETE_COMPILER_CANDIDATE',environment:'rncs-runtime',phase:phase.binding,vendor:{commit:provenance.commit,package:provenance.package,version:provenance.version,provenance:{path:'src/vendor/rncs-reality-branch/PROVENANCE.json',sha256:sha(fs.readFileSync(path.join(vendorRoot,'PROVENANCE.json')))}},contextToken,compileRootKind:'SHA256_SOURCE_BYTES',executeRootKind:'RCL_PROGRAM_ROOT',referenceCompilationUsed:false,referenceExecutionUsed:false,productionRfeCommit:false,humanAuthorityClaimed:false,externalEffectsClaimed:false,securitySandboxClaimed:false};
  const snapshot=()=>({state:structuredClone(state),stateRoot:rncs.rootHash(state),generation,generationRoot,contextToken});
  function ready(){if(closed)throw failure('RCLC_RNCS_CLOSED');if(busy)throw failure('RCLC_RNCS_BACKPRESSURE');}
  function payload(kind,value,root,artifactHash,compilerHash){return kind==='compile'?{kind,inputRoot:root,inputCompilerHash:compilerHash,artifactHash,outputBytes:value.bytecode.length}:{kind,inputRoot:root,artifactHash,stateRoot:value.result.stateRoot,result:packRncsValue({state:value.result.state,history:value.result.history??[],projections:value.result.projections??[]})};}
  async function operation(kind,root,compilerHash,artifactHash,run,outputFile,options,inputs){ready();busy=true;active=(async()=>{
    const started=performance.now(),before=snapshot(),ledgerStart=phase.controllerLedger().length;let preview,executed,workspace,simulation,comparison,plan,execution,proposal,authorityRequest,authorityDecision,providerCalls=0,rollbacks=0,nativeCalled=false;
    try{
      verifyVendor();preview=await run();nativeCalled=true;const actualHash=kind==='compile'?sha(preview.bytecode):artifactHash,body=payload(kind,preview,root,actualHash,compilerHash),branchId='branch:'+randomUUID(),capability=kind==='compile'?'rcl.compile':'rcl.execute';
      const branch=rncs.createBranch({branch_id:branchId,operations:[{op:'set',path:'body',value:body,capability_id:capability,operation_id:'native-bound-'+kind},{op:'set',path:'status',value:'candidate',capability_id:'rncs.stage',operation_id:'stage-candidate'}],invariants:[{path:'body.inputRoot',operator:'equals',value:root},{path:'body.artifactHash',operator:'equals',value:actualHash}]});
      workspace=rncs.createWorkspace({reality_id:'rcl-compiler-local-candidate',base_generation:generation,base_generation_root:generationRoot,project_root:root,base_state:state,branches:[branch],authority_policy:{required:true,resolver:'rcl:source-owned-local-admission'}});simulation=rncs.simulateBranch(workspace,branchId);comparison=rncs.compareBranches(workspace,[simulation]);plan=rncs.createExecutionPlan(workspace,simulation,{actor:'rcl:dispatcher'});
      execution=await rncs.executePlan(workspace.base_state,plan,{failAtStep:options.failAtStep??null,providers:{[capability]:{
        async execute({step}){providerCalls++;executed=await run();const hash=kind==='compile'?sha(executed.bytecode):artifactHash,observed=payload(kind,executed,root,hash,compilerHash);if(rncs.rootHash(observed)!==rncs.rootHash(step.operation.value)||kind==='compile'&&!executed.bytecode.equals(preview.bytecode))return{ok:false,code:'RCLC_RNCS_PROVIDER_BINDING'};return{ok:true,evidence:[{kind:'rcl-native-'+kind,inputRoot:root,artifactHash:hash}],receipt:{kind,inputRoot:root,artifactHash:hash,controllerRoot:executed.phaseTrace.snapshot.stateRoot}};},
        async rollback(){rollbacks++;return{ok:true,evidence:[{kind:'unpublished-native-output-discarded',artifactHash:actualHash}]};},
      }}});
      if(execution.receipt.status!=='completed')throw failure(execution.receipt.failure?.code??'RCLC_RNCS_EXECUTION_ROLLED_BACK');if(!executed||providerCalls!==1)throw failure('RCLC_RNCS_PROVIDER_NOT_EXECUTED');
      const entry=executed.phaseTrace.entry,completion=executed.phaseTrace.completion;if(entry.status!=='realized'||completion.status!=='realized'||entry.transition.authority.needs[0]?.capability!=='pipeline.dispatch')throw failure('RCLC_RNCS_NATIVE_AUTHORITY_REQUIRED');
      proposal=rncs.createMergeProposal(workspace,comparison,branchId,{actor:'rcl:dispatcher',execution_receipt:execution.receipt});authorityRequest=rncs.createAuthorityRequest(proposal,{resolver:'rcl:source-owned-local-admission',risk_class:'reversible-local-candidate'});authorityDecision=rncs.issueAuthorityDecision(authorityRequest,{decision:options.denyMerge?'denied':'approved',authority_actor:'rcl:source-owned-local-admission',reason:'Actual source-declared native RCL admission/completion bound this local candidate',conditions:[{kind:'rcl-native-admission',root:entry.transition.afterRoot},{kind:'rcl-native-completion',root:completion.transition.afterRoot}]});
      const merged=rncs.applyMergeProposal(state,proposal,{current_generation_root:options.currentGenerationRoot??generationRoot,authority_decision:authorityDecision});if(merged.state_root!==execution.receipt.final_state_root||rncs.rootHash(merged.state.body)!==rncs.rootHash(body))throw failure('RCLC_RNCS_MATERIALIZATION_BINDING');

      if (kind === 'compile' && outputFile) {
        publishNativeCompilerBytecode(outputFile, executed.bytecode, inputs);
      }
      state=merged.state;generation++;generationRoot=rncs.rootHash({generation,previous:before.generationRoot,stateRoot:merged.state_root,proposalRoot:proposal.proposal_root});
      return{...executed,ms:performance.now()-started,rncsTrace:{kind,inputRoot:root,inputCompilerHash:compilerHash,artifactHash:actualHash,before,after:snapshot(),preview:{stageTrace:preview.stageTrace,phaseTrace:preview.phaseTrace},provider:{stageTrace:executed.stageTrace,phaseTrace:executed.phaseTrace},workspace,simulation,comparison,plan,executionReceipt:execution.receipt,proposal,authorityRequest,authorityDecision,providerCalls,rollbacks,ledgerRange:{start:ledgerStart,end:phase.controllerLedger().length}}};
    }catch(error){error.rncsFailure={kind,inputRoot:root,inputCompilerHash:compilerHash,artifactHash:kind==='compile'&&preview?sha(preview.bytecode):artifactHash,nativeCalled:nativeCalled||error.phaseTrace?.nativeCalled===true,before,after:snapshot(),preview:preview?{stageTrace:preview.stageTrace,phaseTrace:preview.phaseTrace}:null,provider:executed?{stageTrace:executed.stageTrace,phaseTrace:executed.phaseTrace}:null,phaseFailure:error.phaseTrace??null,workspace:workspace??null,simulation:simulation??null,comparison:comparison??null,plan:plan??null,executionReceipt:execution?.receipt??null,rolledBackState:execution?.state??null,proposal:proposal??null,authorityRequest:authorityRequest??null,authorityDecision:authorityDecision??null,providerCalls,rollbacks,ledgerRange:{start:ledgerStart,end:phase.controllerLedger().length}};throw error;}
    finally{busy=false;}
  })();return active;}
  return{environment:'rncs-runtime',binding,
    async compile(compilerFile, sourceFile, outputFile, options = {}) {
      ready();
      const inputs = [compilerFile, sourceFile].map(bindFilePath);
      const destination = bindFilePath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const source = fs.readFileSync(inputs[1]), compiler = fs.readFileSync(inputs[0]);
      if (!Buffer.from(source.toString('utf8')).equals(source)) throw failure('RCLC_RNCS_SOURCE_UTF8');
      const frozen = snapshotFiles([compiler, source]);
      try {
        return await operation('compile', sha(source), sha(compiler), null, () => phase.compile(...frozen.paths), destination, options, inputs);
      } finally { frozen.close(); }
    },
    async execute(file,sourceRoot,options={}){ready();if(!/^[0-9a-f]{64}$/u.test(sourceRoot??''))throw failure('RCLC_RNCS_SOURCE_ROOT_REQUIRED');const bytes=fs.readFileSync(file),frozen=snapshotFiles([bytes]);try{return await operation('execute',sourceRoot,null,sha(bytes),()=>phase.execute(frozen.paths[0],sourceRoot),null,options);}finally{frozen.close();}},
    snapshotCandidate:snapshot,snapshotController:()=>phase.snapshotController(),controllerLedger:()=>phase.controllerLedger(),
    async pause(){ready();return phase.pause();},async resume(){ready();return phase.resume();},
    async dispose(){if(disposed)return disposed;closed=true;disposed=(async()=>{if(active)await active.catch(()=>{});return phase.dispose();})();return disposed;},
  };
}
