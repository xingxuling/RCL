import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {publishBytecode} from './native-bytecode-output.mjs';
import {ensureNativeCompilerOutputIsSeparate, validateNativeCompilerArtifact} from './native-vm.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {verifyNativeSemanticStateRoot} from './semantic-state-root.mjs';
import {decodeUtf8} from './utf8-file.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const descriptor=file=>({path:file,sha256:sha(fs.readFileSync(path.join(ROOT,file)))});
/** Observable RCL-authored compiler -> RBC -> native VM pipeline, without fallback. */
export function createPortableCompilerTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw new Error('RCL_COMPILER_PIPELINE_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw new Error('RCL_COMPILER_PIPELINE_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw new Error('RCL_COMPILER_PIPELINE_LINUX_X64_REQUIRED');
  const compiler=descriptor(host==='linux'?'native/linux/rclc':'native/rclc.exe');
  const vm=descriptor(host==='linux'?'native/linux/rclvm':'native/rclvm.exe');
  const artifact='selfhost/compiler.rbc',seed=fs.readFileSync(path.join(ROOT,artifact));
  const compilerArtifact={path:artifact,sha256:sha(seed)},session=randomUUID(),ledger=[];
  let nativeSourceRoot,disposed=false;
  if(host==='linux'){
    const compilerProof=nativeLinuxArtifactBinding(ROOT,'compiler'),vmProof=nativeLinuxArtifactBinding(ROOT,'binary');
    if(compilerProof.sourceRoot!==vmProof.sourceRoot||compilerProof.binarySha256!==compiler.sha256||
       vmProof.binarySha256!==vm.sha256)throw new Error('RCL_COMPILER_PIPELINE_SOURCE_BINDING');
    nativeSourceRoot=vmProof.sourceRoot;
  }
  const binding={context:'compiler-runtime',os:process.platform,arch:process.arch,execution:'Actual RCL compiler RBC and native VM processes',runtimeOwner:'RCL_COMPILER_PIPELINE',session,
    binary:{...vm},compilerBinary:{...compiler},compilerArtifact:{...compilerArtifact},...(nativeSourceRoot?{nativeSourceRoot}:{}),
    referenceCompilationUsed:false,referenceExecutionUsed:false,externalEffectsClaimed:false,securitySandboxClaimed:false};
  function withWorkspace(run){
    if(disposed)throw new Error('RCL_COMPILER_PIPELINE_CLOSED');
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-compiler-pipeline-'));
    try{return run(directory);}finally{fs.rmSync(directory,{recursive:true,force:true});}
  }
  function rejectReceipt(record, code, cause) {
    record.rejection = code;
    return Object.assign(new Error(code, { cause }), { code, pipelineFailure: structuredClone(record) });
  }
  function verifyBinary(binary, expected) {
    const code = 'RCL_COMPILER_PIPELINE_BINARY_BINDING';
    let actual;
    try { actual = sha(fs.readFileSync(binary)); }
    catch (cause) { throw Object.assign(new Error(code, { cause }), { code }); }
    if (actual !== expected) throw Object.assign(new Error(code), { code });
  }
  function invoke(kind,executable,args,fields){
    const binary=path.join(ROOT,executable.path);
    verifyBinary(binary, executable.sha256);
    const started=performance.now();
    const child=spawnSync(binary,args,{windowsHide:true,maxBuffer:64*1024*1024,timeout:60000,
      env:{...process.env,RCLC_OUTPUT_STATE:'compiler.output',RCL_SEMANTIC_STATE_ROOT_ALGORITHM:'rcl.semantic-state-root.v2'}});
    const ended=performance.now();
    const stdoutBytes = child.stdout ?? Buffer.alloc(0), stderrBytes = child.stderr ?? Buffer.alloc(0);
    const succeeded = !child.error && child.status === 0 && child.signal === null;
    let stdout, receiptError;
    try {
      stdout = succeeded ? decodeUtf8(stdoutBytes, 'RCL_COMPILER_PIPELINE_STDOUT_UTF8_INVALID') : stdoutBytes.toString('utf8');
    } catch (error) {
      receiptError = error;
      stdout = stdoutBytes.toString('utf8');
    }
    const record = { index: ledger.length, session, kind, nonce: randomUUID(), ...fields,
      process: { pid: child.pid, started, ended, exitObserved: child.status !== null || child.signal !== null,
        status: child.status, signal: child.signal, stdoutHash: sha(stdoutBytes), stderrHash: sha(stderrBytes) },
      stdout, stderr: stderrBytes.toString('utf8') };
    ledger.push(record);
    if (receiptError) throw rejectReceipt(record, receiptError.code, receiptError);
    if (!succeeded) throw Object.assign(new Error(record.stderr || record.stdout || child.error?.message), { pipelineFailure: structuredClone(record) });
    try { verifyBinary(binary, executable.sha256); }
    catch (error) { throw rejectReceipt(record, error.code, error); }
    return record;
  }
  return{environment:'compiler-runtime',binding,
    compile(source,output){return withWorkspace(directory=>{
      const inputs = [source, ...[artifact, compiler.path, vm.path].map(file => path.join(ROOT, file))];
      ensureNativeCompilerOutputIsSeparate(output, inputs);
      const bytes=fs.readFileSync(source),text=bytes.toString('utf8');
      if(!Buffer.from(text,'utf8').equals(bytes))throw new Error('RCL_COMPILER_PIPELINE_SOURCE_UTF8');
      const stagedSeed=path.join(directory,'compiler.rbc'),stagedSource=path.join(directory,'source.rcl'),stagedOutput=path.join(directory,'output.rbc');
      fs.writeFileSync(stagedSeed,seed);fs.writeFileSync(stagedSource,bytes);
      const record=invoke('compile',compiler,[stagedSeed,stagedSource,stagedOutput],{source:text,sourceHash:sha(bytes),compilerHash:compiler.sha256,compilerArtifactHash:compilerArtifact.sha256});
      const metrics=JSON.parse(record.stdout),bytecode=fs.readFileSync(stagedOutput);
      if(metrics.status!=='ok'||metrics.outputState!=='compiler.output'||metrics.output!==stagedOutput||metrics.bytes!==bytecode.length||
         !Number.isSafeInteger(metrics.executedInstructions)||!Number.isSafeInteger(metrics.instructionBudget)||
         metrics.executedInstructions<=0||metrics.executedInstructions>metrics.instructionBudget)throw new Error('RCL_COMPILER_PIPELINE_METRICS');
      record.metrics = metrics;
      try { validateNativeCompilerArtifact(bytecode); }
      catch (cause) { throw rejectReceipt(record, 'RCL_COMPILER_PIPELINE_OUTPUT_INVALID', cause); }
      record.artifactHash=sha(bytecode);record.byteLength=bytecode.length;
      ensureNativeCompilerOutputIsSeparate(output, inputs);
      publishBytecode(output,bytecode);
      return{bytecode,ms:record.process.ended-record.process.started,compilerCompileTrace:structuredClone(record)};
    });},
    execute(file,sourceRoot){return withWorkspace(directory=>{
      const bytes=fs.readFileSync(file),stagedInput=path.join(directory,'program.rbc');
      fs.writeFileSync(stagedInput,bytes);
      const record=invoke('execute',vm,[stagedInput],{artifactHash:sha(bytes),expectedSourceRoot:sourceRoot}),payload=JSON.parse(record.stdout);
      const result=verifyNativeSemanticStateRoot(payload,{requireNativeRoot:true,expectedAlgorithm:'rcl.semantic-state-root.v2'});
      record.sourceRoot=result.sourceRoot;record.stateRoot=result.stateRoot;record.value={state:result.state,stateRoot:result.stateRoot,history:result.history??[],projections:result.projections??[]};
      if(result.sourceRoot!==sourceRoot){record.rejection='RCL_PORTABLE_SOURCE_ROOT_MISMATCH';throw new Error(record.rejection);}
      return{result,ms:record.process.ended-record.process.started,compilerTrace:structuredClone(record)};
    });},
    pipelineLedger:()=>structuredClone(ledger),dispose(){disposed=true;},
  };
}
