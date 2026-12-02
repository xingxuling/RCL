import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {withCompilerRequestFiles} from './compiler-request-files.mjs';
import {createLinuxResidentCompiler} from './linux-resident-compiler.mjs';
import {nativeLinuxArtifactBinding} from './native-linux-build-contract.mjs';
import {createResidentSequenceCompiler} from './resident-sequence-compiler.mjs';
import {verifyNativeSemanticStateRoot} from './semantic-state-root.mjs';
import {decodeUtf8} from './utf8-file.mjs';
const ROOT=path.resolve(import.meta.dirname,'..'),sha=b=>createHash('sha256').update(b).digest('hex');
const [directory,token,host='windows']=process.argv.slice(2),owned=path.resolve(directory??'');
if(path.dirname(owned)!==path.resolve(os.tmpdir())||!path.basename(owned).startsWith('rcl-resident-http-')||!/^[0-9a-f]{64}$/u.test(token??''))throw new Error('RCLC_HTTP_OWNED_SCOPE');
const vmPath=host==='linux'?'native/linux/rclvm':'native/rclvm.exe',vm=path.join(ROOT,vmPath);
const vmBytes=fs.readFileSync(vm),vmBinding={path:vmPath,sha256:sha(vmBytes),bytes:vmBytes.length};
if(host==='linux'){
  const proof=nativeLinuxArtifactBinding(ROOT,'binary');
  if(proof.binarySha256!==vmBinding.sha256)throw new Error('RCLC_HTTP_VM_BINARY_BINDING');
  vmBinding.sourceRoot=proof.sourceRoot;
}
function verifyVmBinding() {
  const code = 'RCLC_HTTP_VM_BINARY_BINDING';
  let actual;
  try { actual = sha(fs.readFileSync(vm)); }
  catch (cause) { throw Object.assign(new Error(code, { cause }), { code }); }
  if (actual !== vmBinding.sha256) throw Object.assign(new Error(code), { code });
}
const compiler=await (host==='linux'?createLinuxResidentCompiler():createResidentSequenceCompiler());
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
let busy=false,sequence=0;
const binding={owner:'RCL_RESIDENT_COMPILER_HTTP',serverPid:process.pid,compiler:compiler.binding,
  vm:vmBinding,
  transport:'AUTHENTICATED_HTTP_LOOPBACK',referenceCompilationUsed:false,referenceExecutionUsed:false,hostedDeploymentClaimed:false,securitySandboxClaimed:false};
function send(response,status,body){response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify({serverPid:process.pid,...body}));}
function decode(body,name,hash){if(typeof body[name]!=='string'||!/^[0-9a-f]{64}$/u.test(body[hash]??''))throw new Error('RCLC_HTTP_INPUT_FORMAT');const bytes=Buffer.from(body[name],'base64');if(sha(bytes)!==body[hash])throw new Error('RCLC_HTTP_INPUT_BINDING');return bytes;}
const server=http.createServer(async(request,response)=>{
  if(request.headers.authorization!=='Bearer '+token)return send(response,403,{ok:false,code:'RCLC_HTTP_AUTHORITY_DENIED'});
  if(request.method==='GET'&&request.url==='/health')return send(response,200,{ok:true,binding,sequence,busy});
  if(request.method!=='POST'||!['/compile','/execute','/shutdown'].includes(request.url))return send(response,404,{ok:false,code:'RCLC_HTTP_ROUTE_UNKNOWN'});
  if(busy)return send(response,409,{ok:false,code:'RCLC_HTTP_BACKPRESSURE'});
  busy=true;
  try{
    const chunks=[];let size=0;for await(const chunk of request){size+=chunk.length;if(size>8*1024*1024)throw new Error('RCLC_HTTP_INPUT_LIMIT');chunks.push(chunk);}
    const bytes=Buffer.concat(chunks),body=JSON.parse(utf8.decode(bytes)||'{}');
    if(!/^[0-9a-f-]{36}$/u.test(body.requestId??''))throw new Error('RCLC_HTTP_REQUEST_ID');
    const requestId=body.requestId,requestHash=sha(bytes),requestSequence=++sequence;
    if(request.url==='/shutdown'){
      const compilerExit=await compiler.dispose();send(response,200,{ok:true,requestId,requestHash,requestSequence,compilerExit});server.close(()=>process.exit(0));return;
    }
    if(request.url==='/compile'){
      const seed=decode(body,'compilerBase64','compilerHash');
      if(typeof body.source!=='string')throw new Error('RCLC_HTTP_SOURCE_BINDING');
      const sourceBytes=Buffer.from(body.source,'utf8');
      if(sourceBytes.toString('utf8')!==body.source||sha(sourceBytes)!==body.sourceHash)throw new Error('RCLC_HTTP_SOURCE_BINDING');
      const result=await withCompilerRequestFiles(owned,[[body.compilerHash+'.rbc',seed],[body.sourceHash+'.rcl',sourceBytes]],
        (input,source)=>compiler.compile(input,source));
      send(response,200,{ok:true,requestId,requestHash,requestSequence,
        sourceHash:body.sourceHash,compilerHash:body.compilerHash,artifactHash:sha(result.bytecode),bytecodeBase64:result.bytecode.toString('base64'),nativeCompilerTrace:result.compilerTrace});return;
    }
    const artifact=decode(body,'bytecodeBase64','artifactHash');if(!/^[0-9a-f]{64}$/u.test(body.sourceRoot??''))throw new Error('RCLC_HTTP_SOURCE_ROOT');
    const { stdoutBytes, stderrBytes, ...execution } = await withCompilerRequestFiles(owned, [[body.artifactHash + '.rbc', artifact]], file => {
      verifyVmBinding();
      return new Promise(resolve => {
        const child=execFile(vm,[file],{encoding:'buffer',windowsHide:true,timeout:300000,maxBuffer:32*1024*1024,
          env:{...process.env,RCL_SEMANTIC_STATE_ROOT_ALGORITHM:'rcl.semantic-state-root.v2'}},
          (error, stdout, stderr) => resolve({ pid: child.pid, command: vm, args: [file], status: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
            signal: error?.signal ?? null, stdoutBytes: stdout ?? Buffer.alloc(0), stderrBytes: stderr ?? Buffer.alloc(0) }));
      });
    });
    const native = { ...execution, stdout: undefined, stderr: undefined, stdoutHash: sha(stdoutBytes), stderrHash: sha(stderrBytes) };
    try {
      if (native.status !== 0) throw new Error(stdoutBytes.toString('utf8') + '\n' + stderrBytes.toString('utf8'));
      native.stdout = decodeUtf8(stdoutBytes, 'RCLC_HTTP_NATIVE_UTF8_INVALID');
      native.stderr = decodeUtf8(stderrBytes, 'RCLC_HTTP_NATIVE_UTF8_INVALID');
      verifyVmBinding();
      const result=verifyNativeSemanticStateRoot(JSON.parse(native.stdout),{requireNativeRoot:true,expectedAlgorithm:'rcl.semantic-state-root.v2'});
      if(result.sourceRoot!==body.sourceRoot)throw new Error('RCLC_HTTP_EXECUTION_SOURCE_BINDING');
      send(response,200,{ok:true,requestId,requestHash,requestSequence,artifactHash:body.artifactHash,result,nativeExecutionTrace:native});
    } catch (error) {
      native.stdout ??= stdoutBytes.toString('utf8');
      native.stderr ??= stderrBytes.toString('utf8');
      throw Object.assign(error, { nativeExecutionTrace: native });
    }
  }catch(error){send(response,400,{ok:false,code:error.code??'RCLC_HTTP_REQUEST_FAILED',message:error.message,
    nativeCompilerTrace:error.compilerTrace??null,nativeExecutionTrace:error.nativeExecutionTrace??null});}
  finally{busy=false;}
});
server.on('error',async error=>{process.stderr.write(String(error.stack));try{await compiler.dispose();}finally{process.exit(1);}});
server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({status:'ready',pid:process.pid,port:server.address().port,binding})+'\n'));
