import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {isDeepStrictEqual} from 'node:util';
import {recordCompilerRequestCleanupError,withCompilerRequestFiles} from './compiler-request-files.mjs';
import {publishBytecode} from './native-bytecode-output.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
import {createResidentCompilerHttpTarget,residentHttpRuntimeFiles} from './resident-compiler-http-target.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');

/** Two actual HTTP/native compiler peers; publication requires both complete results. */
export async function createReplicatedCompilerTarget({host='windows'}={}){
  const peers=[],session=randomUUID(),directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-replica-compiler-'));let closed=false,busy=false,active,disposed;
  function cleanup(){if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-replica-compiler-'))throw new Error('RCLC_REPLICA_CLEANUP_SCOPE');fs.rmSync(directory,{recursive:true,force:true});}
  try{
    for(let i=0;i<2;i++)peers.push(await createResidentCompilerHttpTarget({host}));
    if(peers[0].binding.serverPid===peers[1].binding.serverPid||peers[0].binding.compiler.pid===peers[1].binding.compiler.pid)throw new Error('RCLC_REPLICA_DISTINCT_PEERS_REQUIRED');
  }catch(error){await Promise.allSettled(peers.map(peer=>peer.dispose()));cleanup();throw error;}
  const peerBindings = peers.map(peer => structuredClone(peer.binding));
  const runtimeFiles = new Set(peers.flatMap(residentHttpRuntimeFiles));
  const binding={owner:'RCL_COMPLETE_COMPILER_REPLICA',environment:'distributed-runtime',session,peers:structuredClone(peerBindings),quorum:2,
    referenceCompilationUsed:false,referenceExecutionUsed:false,multiHostClaimed:false,independentImplementationClaimed:false,securitySandboxClaimed:false};
  async function flow(operation){if(closed)throw new Error('RCLC_REPLICA_CLOSED');if(busy)throw new Error('RCLC_REPLICA_BACKPRESSURE');busy=true;active=(async()=>{try{return await operation();}finally{busy=false;}})();return active;}
  async function broadcast(kind,compilerFile,sourceFile,artifactFile,sourceRoot,outputFile){
    const [seedPath, sourcePath] = [compilerFile, sourceFile].map(bindFilePath);
    const inputs = [seedPath, sourcePath, ...runtimeFiles];
    const destination = bindFilePath(outputFile);
    if (kind === 'compile' && destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
    const started=performance.now(),id=randomUUID(),input=fs.readFileSync(kind==='compile'?seedPath:artifactFile),inputHash=sha(input);
    const source=kind==='compile'?fs.readFileSync(sourcePath):null,sourceHash=source===null?null:sha(source);
    const files=[[id+'.rbc',input]];
    if(source!==null)files.push([id+'.rcl',source]);
    let outcomes, cleanupError;
    try {
      await withCompilerRequestFiles(directory, files, async (ownedInput, ownedSource) => {
        outcomes = await Promise.allSettled(peers.map(peer => kind === 'compile'
          ? peer.compile(ownedInput, ownedSource) : peer.execute(ownedInput, sourceRoot)));
      });
    } catch (error) {
      if (!outcomes) throw error;
      cleanupError = error;
    }
    const trace={id,session,kind,inputHash,sourceHash,sourceRoot:sourceRoot??null,quorum:2,peers:outcomes.map((o,index)=>{
      const value=o.status==='fulfilled'?o.value:o.reason;return{index,binding:structuredClone(peerBindings[index]),status:o.status==='fulfilled'?'OK':'ERROR',httpTrace:value.httpTrace??null,
        nativeCompilerTrace:kind==='compile'?(value.nativeCompilerTrace??value.httpTrace?.reply.nativeCompilerTrace??null):null,
        nativeExecutionTrace:kind==='execute'?(value.nativeExecutionTrace??value.httpTrace?.reply.nativeExecutionTrace??null):null,
        artifactHash:o.status==='fulfilled'&&kind==='compile'?sha(value.bytecode):null,result:o.status==='fulfilled'&&kind==='execute'?value.result:null,
        error:o.status==='rejected'?{code:value.code??null,message:value.message}:null};})};
    function tracedFailure(error) {
      if (cleanupError && error !== cleanupError) recordCompilerRequestCleanupError(error, cleanupError);
      return Object.assign(error, { replicaTrace: trace });
    }
    const failures = outcomes.filter(outcome => outcome.status === 'rejected');
    if (failures.length) {
      const error = failures.length === 2 && failures[0].reason.message === failures[1].reason.message
        ? failures[0].reason : new Error('RCLC_REPLICA_INCOMPLETE_QUORUM');
      throw tracedFailure(error);
    }
    const [left,right]=outcomes.map(o=>o.value);
    if(kind==='compile'){
      if(!left.bytecode.equals(right.bytecode))throw tracedFailure(new Error('RCLC_REPLICA_COMPILER_DISAGREEMENT'));
      if (cleanupError) throw tracedFailure(cleanupError);
      if (destination) {
        try {
          ensureNativeCompilerOutputIsSeparate(destination, inputs);
          publishBytecode(destination, left.bytecode);
        } catch (error) {
          error.replicaTrace = trace;
          throw error;
        }
      }
      return{bytecode:left.bytecode,replicaTrace:trace,ms:performance.now()-started};
    }
    if(!isDeepStrictEqual(left.result,right.result))throw tracedFailure(new Error('RCLC_REPLICA_EXECUTION_DISAGREEMENT'));
    if (cleanupError) throw tracedFailure(cleanupError);
    return{result:left.result,replicaTrace:trace,ms:performance.now()-started};
  }
  return{environment:'distributed-runtime',binding,
    compile:(compilerFile,sourceFile,outputFile)=>flow(()=>broadcast('compile',compilerFile,sourceFile,null,null,outputFile)),
    execute:(artifactFile,sourceRoot)=>flow(()=>broadcast('execute',null,null,artifactFile,sourceRoot)),
    verifyPeerRecovery:(compilerFile,sourceFile)=>flow(async()=>{
      const lost=peerBindings[1],exit=await peers[1].dispose(),unpublished=path.join(directory,'unpublished-'+randomUUID()+'.rbc');let failure;
      try{await broadcast('compile',compilerFile,sourceFile,null,null,unpublished);}catch(error){if(error.message==='RCLC_REPLICA_INCOMPLETE_QUORUM')failure={message:error.message,replicaTrace:error.replicaTrace};else throw error;}
      if(!failure||fs.existsSync(unpublished))throw new Error('RCLC_REPLICA_PARTIAL_RESULT_PUBLISHED');
      const replacement=await createResidentCompilerHttpTarget({host});
      const replacementBinding = structuredClone(replacement.binding);
      if(replacementBinding.compiler.token===lost.compiler.token||replacementBinding.serverPid===peerBindings[0].serverPid||replacementBinding.compiler.pid===peerBindings[0].compiler.pid){
        await replacement.dispose();
        throw new Error('RCLC_REPLICA_RECOVERY_IDENTITY');
      }
      for (const file of residentHttpRuntimeFiles(replacement)) runtimeFiles.add(file);
      peers[1]=replacement;
      peerBindings[1] = replacementBinding;
      return{lost:structuredClone(lost),exit,partialFailure:failure,artifactPublished:false,replacement:structuredClone(replacementBinding)};
    }),
    dispose(){if(disposed)return disposed;closed=true;disposed=(async()=>{
      await active?.catch(()=>{});
      try{
        const ended=await Promise.allSettled(peers.map(peer=>peer.dispose()));
        const failure=ended.find(result=>result.status==='rejected');
        if(failure)throw failure.reason;
        return ended.map(result=>result.value);
      }finally{cleanup();}
    })();return disposed;},
  };
}
