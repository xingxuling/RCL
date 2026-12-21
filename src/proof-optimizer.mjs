// Host materializes native RCL proposals; separate kernel checks semantics.
import fs from 'node:fs';
import {hash,analyze,checkStep,verifyArtifact,validateDomain} from './proof-kernel.mjs';
const policy=fs.readFileSync(new URL('./proof-policy.rcl',import.meta.url),'utf8').trim().slice(0,-1);
const ops=new Set(['+','-','*']);
export function createProofOptimizer({parseReality,runRealityNative}){
  function lower(source){
    if(typeof source!=="string"||source.length>8192)throw Error("source budget");const ast=parseReality(source);if(ast.body.length!==1||ast.body[0].kind!=='ReckonDecl')throw Error('expected one pure reckon');
    const fn=ast.body[0],names=fn.params.map(p=>p.name);
    if(fn.returnType!=='Number'||fn.params.some(p=>p.valueType!=='Number')||new Set(names).size!==names.length||names.some(n=>!/^[_a-zA-Z][_a-zA-Z0-9]*$/.test(n)))throw Error('unsupported signature');
    function node(e){if(e.kind==='LiteralExpr'&&e.valueType==='Number'&&Number.isSafeInteger(e.value)&&e.value>=0)return ['n',e.value];if(e.kind==='PathExpr'&&names.includes(e.path))return ['v',names.indexOf(e.path)];if(e.kind==='BinaryExpr'&&ops.has(e.operator))return [e.operator,node(e.left),node(e.right)];throw Error('unsupported IR node '+e.kind)}
    return {names,entry:fn.name,ir:node(fn.expression)};
  }
  const render=(e,names)=>e[0]==='n'?String(e[1]):e[0]==='v'?names[e[1]]:`(${render(e[1],names)} ${e[0]} ${render(e[2],names)})`;
  const source=(e,names,entry='calc')=>`reality Verified { reckon ${entry}(${names.map(n=>n+' : Number').join(',')}) -> Number = ${render(e,names)} }`;
  function optimize(input,bounds,{fuel=2048,maxSteps=16}={}){
    validateDomain(bounds);if(!Number.isInteger(fuel)||fuel<0||fuel>4096||!Number.isInteger(maxSteps)||maxSteps<0||maxSteps>32)throw Error('budget');
    const {names,entry,ir}=lower(input);if(names.length!==bounds.length)throw Error('arity');analyze(ir,bounds);
    let current=ir,spent=0,generated=0,rejected=0,nativeCalls=0;const steps=[];
    const q=JSON.stringify;
    function replace(e,path,newNode){if(!path.length)return newNode;const [head,...tail]=path;return [e[0],head===1?replace(e[1],tail,newNode):e[1],head===2?replace(e[2],tail,newNode):e[2]]}
    const seq=xs=>xs.reduce((s,x)=>`sequence_append(${s},${x})`,"empty_sequence()");
    while(steps.length<maxSteps&&spent<fuel){
      const sites=[];function visit(e,path){
        if(ops.has(e[0])){
          const [op,a,b]=e,parts=x=>ops.has(x[0])?[render(x[1],names),render(x[2],names)]:['',''];
          const tag=x=>({"+":"add","-":"sub","*":"mul"}[x]??x); const args=[tag(op),render(a,names),render(b,names),tag(a[0]),tag(b[0]),...parts(a),...parts(b)].map(q);
          const f=`gen(${[...args,+(a[0]==='n'),+(b[0]==='n'),a[0]==='n'?a[1]:0,b[0]==='n'?b[1]:0].join(',')})`;
          sites.push({path,f});visit(a,[...path,1]);visit(b,[...path,2]);
        }else if(e[0]==='v'&&bounds[e[1]][0]===bounds[e[1]][1])sites.push({path,f:`fixed(${bounds[e[1]][0]})`});
      }visit(current,[]);if(!sites.length)break;
      const limit=Math.min(sites.length,32,Math.max(1,Math.ceil((fuel-spent)/30))),chosen=sites.slice(0,limit);
      const native=runRealityNative(policy+chosen.map((s,i)=>` facet out.p${i} : Sequence = ${s.f}`).join('\n')+' }');nativeCalls++;
      if(native.status!=='ok')throw Error('RCL proposal runtime failed');const accepted=[];
      for(let i=0;i<chosen.length&&spent<fuel;i++){
        const candidates=native.state[`out.p${i}`];if(!Array.isArray(candidates)||candidates.length>32)throw Error('proposal limit');generated+=candidates.length;
        for(const text of new Set(candidates)){
          if(spent>=fuel)break;spent++;if(typeof text!=='string'||!text||text.length>4096){rejected++;continue}
          try{const proposal=lower(`reality Proposal { reckon calc(${names.map(n=>n+' : Number').join(',')}) -> Number = ${text} }`).ir;const after=replace(current,chosen[i].path,proposal),proof=checkStep(current,after,bounds);accepted.push({after,proof});}catch{rejected++}
        }
      }
      if(!accepted.length)break; const scoreRows=seq(accepted.map(({proof:p})=>seq([p.afterCost,p.afterNodes,p.afterFixed]))); const choice=runRealityNative(policy+` facet out.winner : Number = select(${scoreRows},1,0) }`);nativeCalls++; const winner=choice.state?.["out.winner"];if(choice.status!=="ok"||!Number.isInteger(winner)||winner<0||winner>=accepted.length)throw Error("invalid RCL selection");const best=accepted[winner];steps.push({beforeHash:hash([bounds,current]),afterHash:hash([bounds,best.after]),...best});current=best.after;
    }
    const artifact={format:'rcl.proof-chain.v1',bounds,source:ir,target:current,fuel,steps};const verified=verifyArtifact(artifact,ir,bounds);
    if(verified.status!=='verified')throw Error('internal proof rejected '+verified.reason);
    return {artifact,source:source(current,names,entry),original:source(ir,names,entry),stats:{generated,spent,rejected,nativeCalls,steps:steps.length,beforeCost:analyze(ir,bounds).cost,afterCost:verified.cost}};
  }
  // Selection is bound to the caller-supplied original and domain. Never use a
  // target string from an untrusted artifact; emit it from a verified IR.
  function select(input,bounds,artifact,values){
    if(!Array.isArray(values)||!Array.isArray(bounds)||values.length!==bounds.length||!values.every((v,i)=>Number.isSafeInteger(v)&&!Object.is(v,-0)&&Array.isArray(bounds[i])&&v>=bounds[i][0]&&v<=bounds[i][1]))return {status:'fallback',source:input,reason:'input outside exact integer contract'};
    try{const {names,entry,ir}=lower(input);if(names.length!==bounds.length)throw Error('arity');const verdict=verifyArtifact(artifact,ir,bounds);if(verdict.status!=='verified')return {status:'fallback',source:input,reason:verdict.reason};return {status:'verified',source:source(artifact.target,names,entry)};}catch(e){return {status:'fallback',source:input,reason:e.message}}
  }
  return {lower,optimize,select,render,source};
}



