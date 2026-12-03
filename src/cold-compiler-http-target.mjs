import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {isDeepStrictEqual} from 'node:util';
import {buildLinuxResidentCompiler} from './linux-resident-compiler-build.mjs';
import {recordCompilerRequestCleanupError} from './compiler-request-files.mjs';
import {publishBytecode} from './native-bytecode-output.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
import {createResidentCompilerHttpTarget,httpCompilerRuntimeFiles,residentHttpCompilerExecutable} from './resident-compiler-http-target.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
function artifact(file){
  const bytes=fs.readFileSync(path.join(ROOT,file));
  return{path:file,sha256:sha(bytes),bytes:bytes.length};
}

async function linuxArtifacts(){
  const proof=nativeLinuxArtifactBinding(ROOT,'binary');
  const vm={...artifact(proof.relativePath),sourceRoot:proof.sourceRoot};
  if(vm.sha256!==proof.binarySha256)throw new Error('RCLC_COLD_ARTIFACT_CHANGED');
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-cold-compiler-build-'));
  try{
    const build=await buildLinuxResidentCompiler(directory);
    return{vm,compiler:build.binary,compilerSourceBindings:build.sources};
  }finally{fs.rmSync(directory,{recursive:true,force:true});}
}

/** A fresh local HTTP worker and native compiler per call; results follow clean exits. */
export async function createColdCompilerHttpTarget({host='windows'}={}){
  if(host!=='windows'&&host!=='linux')throw new Error('RCLC_COLD_HOST_UNSUPPORTED');
  if(host==='windows'&&process.platform!=='win32')throw new Error('RCLC_COLD_WINDOWS_REQUIRED');
  if(host==='linux'&&(process.platform!=='linux'||process.arch!=='x64'))throw new Error('RCLC_COLD_LINUX_X64_REQUIRED');
  const expected=host==='linux'?await linuxArtifacts():{
    compiler:artifact('native/sequence-compiler/rclcd.exe'),vm:artifact('native/rclvm.exe'),
  };
  const runtimeFiles = httpCompilerRuntimeFiles(expected.vm, expected.compiler, expected.compilerSourceBindings);
  const binding={owner:'RCL_COLD_COMPILER_HTTP',environment:'serverless',transport:'FRESH_AUTHENTICATED_HTTP_LOOPBACK',
    ...structuredClone(expected),
    referenceCompilationUsed:false,referenceExecutionUsed:false,warmReuse:false,
    cloudDeploymentClaimed:false,securitySandboxClaimed:false};
  let closed=false,sequence=0,active,disposed;
  async function invoke(files,operation,outputFile){
    if(closed)throw new Error('RCLC_COLD_CLOSED');
    if(active)throw new Error('RCLC_COLD_BACKPRESSURE');
    const inputs = files.map(bindFilePath);
    const destination = bindFilePath(outputFile);
    const protectedInputs = [...inputs, ...runtimeFiles];
    if (destination) ensureNativeCompilerOutputIsSeparate(destination, protectedInputs);
    let compilerFd;
    active=(async()=>{
      const started=performance.now(),invocation={format:'rcl.cold-compiler-invocation.v1',id:randomUUID(),sequence:++sequence};
      let directory,service,result,failure,compilerInput;
      try{
        const staged=[];
        if(inputs.length)directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-cold-compiler-input-'));
        for(const input of inputs){
          const snapshot=path.join(directory,String(staged.length));
          fs.copyFileSync(input,snapshot);
          staged.push(snapshot);
        }
        service=await createResidentCompilerHttpTarget({host});invocation.service=service.binding;
        if(!isDeepStrictEqual(service.binding.compiler.binary,expected.compiler)||!isDeepStrictEqual(service.binding.vm,expected.vm)||
           (expected.compilerSourceBindings&&!isDeepStrictEqual(service.binding.compiler.sourceBindings,expected.compilerSourceBindings)))throw new Error('RCLC_COLD_ARTIFACT_CHANGED');
        const executable = destination && residentHttpCompilerExecutable(service);
        if (executable) {
          // The worker removes the executable path before the caller can publish.
          compilerFd = fs.openSync(executable, 'r');
          const { dev, ino } = fs.fstatSync(compilerFd, { bigint: true });
          compilerInput = { path: executable, dev, ino };
          protectedInputs.push(executable);
          ensureNativeCompilerOutputIsSeparate(destination, protectedInputs, compilerInput);
        }
        result=await operation(service,...staged);
      }catch(error){failure=error;}
      finally{
        if(service)try{
          invocation.exit=await service.dispose();
          if(invocation.exit.pid!==service.binding.serverPid||invocation.exit.code!==0||invocation.exit.signal!==null||
            invocation.exit.compilerExit?.pid!==service.binding.compiler.pid||invocation.exit.compilerExit.code!==0||invocation.exit.compilerExit.signal!==null)throw new Error('RCLC_COLD_EXIT_BINDING');
          invocation.exitObservedBeforeResult=true;
        }catch(error){if(failure)error.operationFailure={code:failure.code??null,message:failure.message};failure=error;}
        if (directory) {
          try { fs.rmSync(directory, { recursive: true, force: true }); }
          catch (error) {
            if (failure) recordCompilerRequestCleanupError(failure, error);
            else failure = error;
          }
        }
        invocation.ms=performance.now()-started;
      }
      if (failure) {
        failure.coldInvocation = invocation;
        if (result) {
          for (const key of ['httpTrace', 'nativeCompilerTrace', 'nativeExecutionTrace']) {
            if (result[key] !== undefined) failure[key] = result[key];
          }
        }
        throw failure;
      }
      if (destination) {
        try {
          ensureNativeCompilerOutputIsSeparate(destination, protectedInputs, compilerInput);
          publishBytecode(destination, result.bytecode);
        } catch (error) {
          throw Object.assign(error, { coldInvocation: invocation, httpTrace: result.httpTrace, nativeCompilerTrace: result.nativeCompilerTrace });
        }
      }
      return{...result,coldInvocation:invocation,ms:invocation.ms};
    })();
    try { return await active; }
    finally {
      active = undefined;
      if (compilerFd !== undefined) fs.closeSync(compilerFd);
    }
  }
  return{environment:'serverless',binding,
    compile:(compilerFile,sourceFile,outputFile)=>invoke([compilerFile,sourceFile],(service,compiler,source)=>service.compile(compiler,source),outputFile),
    execute:(file,sourceRoot)=>invoke([file],(service,artifact)=>service.execute(artifact,sourceRoot)),
    verifyUnauthorizedRejection:()=>invoke([],async service=>{
      const before=await service.inspectHealth(),unauthorized=await service.verifyUnauthorizedRejection(),after=await service.inspectHealth();
      if(JSON.stringify(before.reply)!==JSON.stringify(after.reply))throw new Error('RCLC_COLD_DENIED_REQUEST_CHANGED_HEALTH');
      return{before,unauthorized,after};
    }),
    dispose(){closed=true;return disposed??=active?.then(()=>{},()=>{})??Promise.resolve();},
  };
}
