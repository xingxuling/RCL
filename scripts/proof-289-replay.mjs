import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createProofOptimizer} from '../src/proof-optimizer.mjs';
import {verifyArtifact,hash} from '../src/proof-kernel.mjs';
const base=process.env.RCL_BASELINE??path.resolve(import.meta.dirname,'..');
const {parseReality}=await import(pathToFileURL(path.join(base,'src/parser.mjs')).href);
const {runRealityNative}=await import(pathToFileURL(path.join(base,'src/native-vm.mjs')).href);
const optimizer=createProofOptimizer({parseReality,runRealityNative});
const sig='reckon calc(a : Number,b : Number,c : Number,d : Number) -> Number = ';
const cases=[
 ['sprite_transform','((a*b+a*c)+0)*1',[[0,63],[0,63],[0,63],[0,63]]],
 ['warehouse_totals','(a*b + c*b) + (a*d + c*d)',[[0,100],[0,100],[0,100],[0,100]]],
 ['finance_integer_units','((a*3+b*3)*1+0) + (c*2+c*4)',[[0,1000],[0,1000],[0,1000],[0,1000]]],
 ['pixel_stride_specialization','(a*d+b*d) + ((c*2)*0)',[[0,127],[0,127],[0,127],[4,4]]],
 ['nonnegative_difference','((a*b+a*c)-(a*b))+0',[[0,15],[0,15],[0,15],[0,15]]],
 ['constant_folding','((a+0)*(2*3))+((b*0)+0)',[[0,127],[0,127],[0,127],[0,127]]],
 ['multistage','(((a*b+a*c)*1)+(d*0))+((b*2+b*3)+0)',[[0,63],[0,63],[0,63],[0,63]]]
];
const results=[];let checks=0;const test=(ok,msg)=>{assert.ok(ok,msg);checks++};
const exec=(src,rows)=>runRealityNative(src.trim().slice(0,-1)+rows.map((r,i)=>` facet result.v${i} : Number = calc(${r.join(',')})`).join('\n')+' }');
function evalIR(e,args){if(e[0]==='n')return BigInt(e[1]);if(e[0]==='v')return BigInt(args[e[1]]);const a=evalIR(e[1],args),b=evalIR(e[2],args);return e[0]==='+'?a+b:e[0]==='-'?a-b:a*b}
let seed=97136;const rnd=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed};
for(const [name,expr,bounds] of cases){
 const input=`reality Original { ${sig}${expr} }`,t0=performance.now();let opt;
 opt=optimizer.optimize(input,bounds)
 const ms=performance.now()-t0,rows=[bounds.map(x=>x[0]),bounds.map(x=>x[1])];
 for(let i=0;i<126;i++)rows.push(bounds.map(([l,h])=>l+Math.floor(rnd()/4294967296*(h-l+1))));
 const orig=exec(opt.original,rows),target=exec(opt.source,rows);test(orig.status==='ok'&&target.status==='ok','native status');
 for(let i=0;i<rows.length;i++){const expected=Number(evalIR(opt.artifact.source,rows[i]));test(orig.state[`result.v${i}`]===expected&&target.state[`result.v${i}`]===expected,'native value mismatch '+name+' '+i)}
 test(verifyArtifact(opt.artifact,opt.artifact.source,bounds).status==='verified','proof replay');test(opt.stats.afterCost<opt.stats.beforeCost,'no optimization '+name);
 test(optimizer.select(input,bounds,opt.artifact,rows[0]).status==='verified','inside contract');const out=[...rows[0]];out[0]=-1;test(optimizer.select(input,bounds,opt.artifact,out).status==='fallback','out of contract');
 const bad=structuredClone(opt.artifact);bad.steps[0].after=['n',999];bad.steps[0].afterHash=hash([bounds,bad.steps[0].after]);test(verifyArtifact(bad,opt.artifact.source,bounds).status==='rejected','tampered step');test(optimizer.select(input,bounds,bad,rows[0]).status==='fallback','bad proof fallback');
 const broken=structuredClone(opt.artifact);broken.steps[0].beforeHash='0'.repeat(64);test(verifyArtifact(broken,opt.artifact.source,bounds).status==='rejected','broken linkage');
 const other=structuredClone(bounds);other[0][1]++;test(verifyArtifact(opt.artifact,opt.artifact.source,other).status==='rejected','contract tamper');
 const noFuel=optimizer.optimize(input,bounds,{fuel:0});test(noFuel.stats.steps===0&&noFuel.stats.nativeCalls===0,'fuel exhaustion');
 results.push({name,status:'verified',input,optimized:opt.source,stats:opt.stats,proof:opt.artifact,checks:rows.length,originalInstructions:orig.metrics.instructions,optimizedInstructions:target.metrics.instructions,compileSearchMs:ms});
 console.log(name,JSON.stringify({cost:[opt.stats.beforeCost,opt.stats.afterCost],steps:opt.stats.steps,proposals:opt.stats.spent,native:[orig.metrics.instructions,target.metrics.instructions],ms}));
}
for(const [input,bounds] of [[`reality Bad { ${sig}a-b }`,[[0,4],[0,4],[0,4],[0,4]]],[`reality Bad { ${sig}a/2 }`,[[0,4],[0,4],[0,4],[0,4]]],[`reality Bad { ${sig}a*9007199254740991 }`,[[0,4],[0,4],[0,4],[0,4]]]]){assert.throws(()=>optimizer.optimize(input,bounds));checks++}
const report={format:'rcl.proof-289.report.v1',checks,results};if(process.argv[2])fs.writeFileSync(path.resolve(process.argv[2]),JSON.stringify(report,null,2));console.log('checks',checks);



