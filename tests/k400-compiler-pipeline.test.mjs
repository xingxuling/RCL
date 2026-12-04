import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {createPortableCompilerTarget} from '../src/portable-compiler-target.mjs';
import {compileReality} from '../src/compiler.mjs';
import {compileRealityToBytecode} from '../src/bytecode.mjs';
import {COMPILER_PROFILES,COMPILER_DIRECTORY} from '../scripts/k400-compiler-definitions.mjs';
import {verifyFamilyProfile} from '../scripts/k400-compiler-engine.mjs';
import {evidenceRoot} from '../src/universal-program-stress.mjs';
const read=id=>JSON.parse(fs.readFileSync(COMPILER_DIRECTORY+'/'+id+'-runtime.json','utf8'));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('callable compiler pipeline observes separate native compilation and execution, roots and terminal state',{
  skip:!linuxHost&&process.platform!=='win32',
},()=>{
  const target=createPortableCompilerTarget({host:linuxHost?'linux':'windows'});
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-pipeline-test-'));
  const source='\uFEFFreality PipelineExample {\r\n  facet result : Number = 3 * 7\r\n  facet label : Text = "中国😀"\r\n}\r\n';
  const file=path.join(dir,'source.rcl'),out=file+'.rbc',root=compileReality(source).programRoot;
  try{
    if(linuxHost){
      assert.equal(target.binding.compilerBinary.path,'native/linux/rclc');
      assert.equal(target.binding.binary.path,'native/linux/rclvm');
      assert.match(target.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);
    }
    fs.writeFileSync(file,source);
    assert.throws(() => target.compile(file, file), { code: 'RCL_NATIVE_COMPILER_INPUT_COLLISION' });
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    assert.deepEqual(target.pipelineLedger(), []);
    const c=target.compile(file,out);
    assert.deepEqual(c.bytecode,compileRealityToBytecode(source));
    assert.equal(c.compilerCompileTrace.sourceHash,sha(fs.readFileSync(file)));
    assert.equal(c.compilerCompileTrace.artifactHash,sha(c.bytecode));
    assert.ok(c.compilerCompileTrace.metrics.executedInstructions>0);
    assert.equal(c.compilerCompileTrace.process.exitObserved,true);
    const e=target.execute(out,root);
    assert.deepEqual(e.result.state,{result:21,label:'中国😀'});
    assert.equal(e.result.stateRootVerified,true);
    assert.equal(e.compilerTrace.artifactHash,c.compilerCompileTrace.artifactHash);
    assert.notEqual(c.compilerCompileTrace.process.pid,e.compilerTrace.process.pid);
    assert.equal(target.binding.referenceCompilationUsed,false);
    assert.equal(target.binding.referenceExecutionUsed,false);
    fs.appendFileSync(file,Buffer.from([0x80]));
    assert.throws(()=>target.compile(file,out),/PIPELINE_SOURCE_UTF8/u);
    assert.equal(target.pipelineLedger().length,2);
    fs.writeFileSync(file,'realty Invalid {}');
    assert.throws(()=>target.compile(file,out),error=>{
      assert.equal(error.pipelineFailure.process.exitObserved,true);
      assert.ok(error.pipelineFailure.process.status>0);
      assert.match(error.message,/RCL_SEMANTIC_ASSERT/u);
      return true;
    });
    assert.deepEqual(fs.readFileSync(out),c.bytecode);
    assert.throws(()=>target.execute(out,'0'.repeat(64)),/SOURCE_ROOT_MISMATCH/u);
    assert.equal(target.pipelineLedger().at(-1).rejection,'RCL_PORTABLE_SOURCE_ROOT_MISMATCH');
    assert.equal(target.execute(out,root).result.stateRoot,e.result.stateRoot);
    target.dispose();
    assert.throws(()=>target.compile(file,out),/PIPELINE_CLOSED/u);
  }finally{target.dispose();fs.rmSync(dir,{recursive:true,force:true});}
});
for(const p of COMPILER_PROFILES)test('native compiler workflow independently admits '+p.id,async()=>{const a=await verifyFamilyProfile(p);assert.equal(a.admitted,true);assert.equal(a.claims.length,1);});
const edits=[
  ['compiler instruction proof',(r,b)=>{b.rounds[0].compileTrace.metrics.executedInstructions=0;}],
  ['process exit',(r,b)=>{b.rounds[0].runtimeTrace.process.exitObserved=false;}],
  ['source parity',(r,b)=>{b.rounds[0].compileTrace.sourceHash='0'.repeat(64);} ],
  ['ledger binding',(r,b)=>{b.compilerLedger=[];}],
  ['wrong-root rejection',(r,b)=>{b.runtimeControl.wrongRootRejected=false;}],
  ['missing gate',(r,b)=>{b.gates.AI_GENERATE='UNTESTED';}],
];
for(const[name,edit]of edits)test('forged '+name+' is rejected even after report rehash',async()=>{const p=COMPILER_PROFILES.find(p=>p.id==='media'),r=read(p.id);edit(r,r.backends['compiler-runtime']);r.reportRoot=evidenceRoot({...r,generatedAt:undefined,reportRoot:undefined});await assert.rejects(()=>verifyFamilyProfile(p,r));});
test('noncanonical member repair needs every sealed case',async()=>{const p=COMPILER_PROFILES.find(p=>p.id==='replicated-counter'),r=read(p.id);assert.equal(r.backends['compiler-runtime'].trials[1].exactCanonicalRestoration,false);assert.equal(r.backends['compiler-runtime'].trials[1].semanticRepairCases.length,10);r.backends['compiler-runtime'].trials[1].semanticRepairCases.pop();r.reportRoot=evidenceRoot({...r,generatedAt:undefined,reportRoot:undefined});await assert.rejects(()=>verifyFamilyProfile(p,r));});
test('three-node HTTP evidence cannot be replaced with a successful label',async()=>{const p=COMPILER_PROFILES.find(p=>p.id==='replicated-counter'),r=read(p.id);r.backends['compiler-runtime'].networkControl.pipelineLedgers[0]=[];r.reportRoot=evidenceRoot({...r,generatedAt:undefined,reportRoot:undefined});await assert.rejects(()=>verifyFamilyProfile(p,r));});
