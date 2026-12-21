// Independent checker: no dependency on the optimizer or the RCL VM.
import { createHash } from 'node:crypto';
const MAX=9007199254740991n, OPS=new Set(['+','-','*']);
export const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const require=(ok,msg)=>{if(!ok)throw new Error(msg)};
export function validateDomain(bounds){
  require(Array.isArray(bounds)&&bounds.length>=1&&bounds.length<=4,'domain arity');
  for(const b of bounds)require(Array.isArray(b)&&b.length===2&&b.every(x=>Number.isSafeInteger(x)&&x>=0&&!Object.is(x,-0))&&b[0]<=b[1],'domain bounds');
}
export function analyze(expr,bounds){
  validateDomain(bounds);let count=0,work=0,fixed=0;
  const zero=Array(bounds.length).fill(0),key=x=>x.join(','),constant=n=>new Map(n===0n?[]:[[key(zero),n]]);
  const term=(m,k,c)=>{const v=(m.get(k)||0n)+c;if(v===0n)m.delete(k);else m.set(k,v);require(m.size<=512,'polynomial term budget')};
  function walk(e,depth){
    require(Array.isArray(e)&&++count<=127&&depth<=24,'IR size/depth');const [op,a,b]=e;
    if(op==='n'){require(e.length===2&&Number.isSafeInteger(a)&&a>=0&&!Object.is(a,-0),'invalid literal');return [BigInt(a),BigInt(a),constant(BigInt(a))]}
    if(op==='v'){
      require(e.length===2&&Number.isInteger(a)&&a>=0&&a<bounds.length,'invalid variable');const [l,h]=bounds[a].map(BigInt);
      if(l===h){fixed++;return [l,h,constant(l)]}const ex=[...zero];ex[a]=1;return [l,h,new Map([[key(ex),1n]])];
    }
    require(OPS.has(op)&&e.length===3,'unsupported/effectful IR');work++;
    const [al,ah,A]=walk(a,depth+1),[bl,bh,B]=walk(b,depth+1);let l,h,m=new Map();
    if(op==='*'){
      l=al*bl;h=ah*bh;
      for(const [ka,ca] of A)for(const [kb,cb] of B){const ex=ka.split(',').map((n,i)=>+n + +kb.split(',')[i]);require(ex.reduce((a,b)=>a+b,0)<=16,'degree budget');term(m,key(ex),ca*cb)}
    }else{
      l=op==='+'?al+bl:al-bh;h=op==='+'?ah+bh:ah-bl;
      for(const [k,c] of A)term(m,k,c);for(const [k,c] of B)term(m,k,op==='+'?c:-c);
      if(op==='-'&&m.size===0)l=h=0n;
    }
    // Refine intervals using the canonical polynomial, preserving correlations
    // that ordinary interval subtraction loses. Each child was checked first.
    if(l<0n||h>MAX){let pl=0n,ph=0n;for(const [k,c] of m){const ex=k.split(',').map(BigInt);let ml=1n,mh=1n;for(let i=0;i<ex.length;i++){ml*=BigInt(bounds[i][0])**ex[i];mh*=BigInt(bounds[i][1])**ex[i]}pl+=c>=0n?c*ml:c*mh;ph+=c>=0n?c*mh:c*ml}if(pl>l)l=pl;if(ph<h)h=ph;}
    require(l>=0n&&h<=MAX,'not proven nonnegative exact IEEE-754 integer');return [l,h,m];
  }
  const [lo,hi,poly]=walk(expr,0),normal=[...poly].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,c])=>[k,c.toString()]);
  return {normal,interval:[lo.toString(),hi.toString()],cost:work,nodes:count,fixed};
}
export function checkStep(before,after,bounds){
  const a=analyze(before,bounds),b=analyze(after,bounds);
  require(JSON.stringify(a.normal)===JSON.stringify(b.normal),'polynomial mismatch');
  require(b.cost<a.cost||(b.cost===a.cost&&(b.nodes<a.nodes||(b.nodes===a.nodes&&b.fixed<a.fixed))),'no strict structural improvement');
  return {normalHash:hash(a.normal),beforeCost:a.cost,afterCost:b.cost,beforeNodes:a.nodes,afterNodes:b.nodes,beforeFixed:a.fixed,afterFixed:b.fixed,intervals:[a.interval,b.interval]};
}
export function verifyArtifact(artifact,expectedSource,expectedBounds){
  try{
    require(artifact?.format==='rcl.proof-chain.v1','format');validateDomain(expectedBounds);
    require(hash(artifact.bounds)===hash(expectedBounds)&&hash(artifact.source)===hash(expectedSource),'source/domain mismatch');
    require(Array.isArray(artifact.steps)&&artifact.steps.length<=32&&Number.isInteger(artifact.fuel)&&artifact.fuel>=0&&artifact.fuel<=4096&&artifact.steps.length<=artifact.fuel,'budget');
    let cur=expectedSource;analyze(cur,expectedBounds);
    for(const s of artifact.steps){require(s.beforeHash===hash([expectedBounds,cur])&&s.afterHash===hash([expectedBounds,s.after]),'broken chain');const proof=checkStep(cur,s.after,expectedBounds);require(hash(proof)===hash(s.proof),'invalid witness');cur=s.after;}
    require(hash(cur)===hash(artifact.target),'target mismatch');return {status:'verified',cost:analyze(cur,expectedBounds).cost,steps:artifact.steps.length};
  }catch(e){return {status:'rejected',reason:e.message}}
}

