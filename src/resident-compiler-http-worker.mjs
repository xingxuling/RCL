import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createHash,randomUUID} from 'node:crypto';
import {compilerRequestCleanupDetails,withCompilerRequestFiles} from './compiler-request-files.mjs';
import {createLinuxResidentCompiler} from './linux-resident-compiler.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {createResidentSequenceCompiler} from './resident-sequence-compiler.mjs';
import {runBoundNativeProcessAsync} from './native-vm-process.mjs';
import {dataflowCompilerSpawn,dataflowExecFile,processMessagePort} from './dataflow-native-process.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const [directory,token,host='windows',stageRoot=os.tmpdir()]=process.argv.slice(2),owned=path.resolve(directory??'');
if(path.dirname(owned)!==path.resolve(stageRoot)||!path.basename(owned).startsWith('rcl-resident-http-')||!/^[0-9a-f]{64}$/u.test(token??''))throw new Error('RCLC_HTTP_OWNED_SCOPE');
const vmPath=host==='linux'?'native/linux/rclvm':'native/rclvm.exe',vm=path.join(ROOT,vmPath);
const vmBytes=fs.readFileSync(vm),vmBinding={path:vmPath,sha256:sha(vmBytes),bytes:vmBytes.length};
if(host==='linux'){
  const proof=nativeLinuxArtifactBinding(ROOT,'binary');
  if(proof.binarySha256!==vmBinding.sha256)throw new Error('RCLC_HTTP_VM_BINARY_BINDING');
  vmBinding.sourceRoot=proof.sourceRoot;
}
const useNativeHost = host === 'linux' && process.connected;
const buildPort = useNativeHost ? processMessagePort(process, 'build') : undefined;
let compiler;
try {
  const execBuild = buildPort ? dataflowExecFile(buildPort, 'build') : undefined;
  const spawnProcess = useNativeHost ? dataflowCompilerSpawn(processMessagePort(process, 'compiler')) : undefined;
  compiler = await (host === 'linux' ? createLinuxResidentCompiler({ execBuild, spawnProcess }) : createResidentSequenceCompiler());
} finally { buildPort?.close(); }
const executeFile = useNativeHost ? dataflowExecFile(processMessagePort(process, 'vm'), 'execute') : undefined;
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
let active, closing=false, sequence=0;
const binding={owner:'RCL_RESIDENT_COMPILER_HTTP',serverPid:process.pid,compiler:compiler.binding,
  vm:vmBinding,
  transport:'AUTHENTICATED_HTTP_LOOPBACK',referenceCompilationUsed:false,referenceExecutionUsed:false,hostedDeploymentClaimed:false,securitySandboxClaimed:false};
function send(response,status,body){response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({serverPid:process.pid,...body}));}
function decode(body,name,hash){if(typeof body[name]!=='string'||!/^[0-9a-f]{64}$/u.test(body[hash]??''))throw new Error('RCLC_HTTP_INPUT_FORMAT');const bytes=Buffer.from(body[name],'base64');if(sha(bytes)!==body[hash])throw new Error('RCLC_HTTP_INPUT_BINDING');return bytes;}
const server=http.createServer(async(request,response)=>{
  if(request.headers.authorization!=='Bearer '+token)return send(response,403,{ok:false,code:'RCLC_HTTP_AUTHORITY_DENIED'});
  if(request.method==='GET'&&request.url==='/health')return send(response,200,{ok:true,binding,sequence,busy:Boolean(active||closing)});
  if(request.method!=='POST'||!['/compile','/execute','/shutdown'].includes(request.url))return send(response,404,{ok:false,code:'RCLC_HTTP_ROUTE_UNKNOWN'});
  const shutdown = request.url === '/shutdown';
  if(closing||(active&&!shutdown))return send(response,409,{ok:false,code:'RCLC_HTTP_BACKPRESSURE'});
  let work, finish, shutdownStarted = false;
  let nativeCompilerTrace, nativeExecutionTrace;
  function cancelDisconnectedExecution() {
    if (!response.writableEnded) work.cancellation.abort();
  }
  if (shutdown) closing = true;
  else {
    const finished = new Promise(resolve => { finish = resolve; });
    active = work = { route: request.url, cancellation: new AbortController(), finished };
    if (request.url === '/execute') response.once('close', cancelDisconnectedExecution);
  }
  try{
    const chunks=[];let size=0;for await(const chunk of request){size+=chunk.length;if(size>8*1024*1024)throw new Error('RCLC_HTTP_INPUT_LIMIT');chunks.push(chunk);}
    const bytes=Buffer.concat(chunks),body=JSON.parse(utf8.decode(bytes)||'{}');
    if(!/^[0-9a-f-]{36}$/u.test(body.requestId??''))throw new Error('RCLC_HTTP_REQUEST_ID');
    const requestId=body.requestId,requestHash=sha(bytes),requestSequence=++sequence;
    if(shutdown){
      shutdownStarted = true;
      const interrupted = active;
      interrupted?.cancellation.abort();
      const [compilerResult] = await Promise.allSettled([
        compiler.dispose({ cancelActive: interrupted?.route === '/compile' }),
        interrupted?.finished,
      ]);
      if (compilerResult.status === 'rejected') throw compilerResult.reason;
      const compilerExit = compilerResult.value;
      const interruptedCompile = interrupted?.route === '/compile' && compilerExit.code === null && compilerExit.signal === 'SIGKILL'
        ? { requestId: interrupted.requestId, requestHash: interrupted.requestHash } : undefined;
      function stopServer() {
        response.off('finish', stopServer);
        response.off('close', stopServer);
        server.close(() => process.exit(0));
        server.closeAllConnections();
      }
      if (response.destroyed) {
        stopServer();
        return;
      }
      response.once('finish', stopServer);
      response.once('close', stopServer);
      response.setHeader('connection', 'close');
      send(response,200,{ok:true,requestId,requestHash,requestSequence,compilerExit,interruptedCompile});
      return;
    }
    work.cancellation.signal.throwIfAborted();
    work.requestId = requestId;
    work.requestHash = requestHash;
    if(request.url==='/compile'){
      const seed=decode(body,'compilerBase64','compilerHash');
      if(typeof body.source!=='string')throw new Error('RCLC_HTTP_SOURCE_BINDING');
      const sourceBytes=Buffer.from(body.source,'utf8');
      if(sourceBytes.toString('utf8')!==body.source||sha(sourceBytes)!==body.sourceHash)throw new Error('RCLC_HTTP_SOURCE_BINDING');
      const result=await withCompilerRequestFiles(owned,[[body.compilerHash+'.rbc',seed],[body.sourceHash+'.rcl',sourceBytes]],
        async (input, source) => {
          const compiled = await compiler.compile(input, source);
          nativeCompilerTrace = compiled.compilerTrace;
          return compiled;
        });
      send(response,200,{ok:true,requestId,requestHash,requestSequence,
        sourceHash:body.sourceHash,compilerHash:body.compilerHash,artifactHash:sha(result.bytecode),bytecodeBase64:result.bytecode.toString('base64'),nativeCompilerTrace:result.compilerTrace});return;
    }
    const artifact=decode(body,'bytecodeBase64','artifactHash');if(!/^[0-9a-f]{64}$/u.test(body.sourceRoot??''))throw new Error('RCLC_HTTP_SOURCE_ROOT');
    const executed = await withCompilerRequestFiles(owned, [[body.artifactHash + '.rbc', artifact]], async file => {
      const result = await runBoundNativeProcessAsync(vm, file, body.sourceRoot, {
        binaryDigest: vmBinding.sha256,
        binaryErrorCode: 'RCLC_HTTP_VM_BINARY_BINDING',
        utf8ErrorCode: 'RCLC_HTTP_NATIVE_UTF8_INVALID',
        sourceRootErrorMessage: 'RCLC_HTTP_EXECUTION_SOURCE_BINDING',
        abortSignal: work.cancellation.signal,
        executeFile,
      });
      nativeExecutionTrace = result.trace;
      return result;
    });
    send(response,200,{ok:true,requestId,requestHash,requestSequence,artifactHash:body.artifactHash,
      result:executed.result,nativeExecutionTrace:executed.trace});
  }catch(error){
    if (!response.destroyed) send(response,400,{ok:false,code:error.code??'RCLC_HTTP_REQUEST_FAILED',message:error.message,
      nativeCompilerTrace:error.compilerTrace??nativeCompilerTrace??null,nativeExecutionTrace:error.nativeExecutionTrace??nativeExecutionTrace??null,
      cleanupError:compilerRequestCleanupDetails(error)});
  }finally{
    if (work) {
      response.off('close', cancelDisconnectedExecution);
      active = undefined;
      finish();
    } else if (!shutdownStarted) closing = false;
  }
});
server.on('error',async error=>{process.stderr.write(String(error.stack));try{await compiler.dispose();}finally{process.exit(1);}});
server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({status:'ready',pid:process.pid,port:server.address().port,binding})+'\n'));
