import test from 'node:test';
import assert from 'node:assert/strict';
import {runReplicatedCounterNetwork} from '../src/replicated-counter-network.mjs';
import {verifyCounterNetwork} from '../scripts/k400-crdt-network-verifier.mjs';
import {CRDT_PROFILE} from '../scripts/k400-crdt-definitions.mjs';
import {verifyCrdtRowTrace} from '../scripts/k400-crdt-targets.mjs';
import {verifyFamilyBinding} from '../scripts/k400-family-targets.mjs';

const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('three actual HTTP nodes converge through RCL while stale, duplicate and denied packets preserve state',{
  skip:!linuxHost&&process.platform!=='win32',
},async()=>{
  const host=linuxHost?'linux':'windows',result=await runReplicatedCounterNetwork({host});
  if(linuxHost){
    const roots=result.nodeBindings.map(binding=>binding.nativeSourceRoot);
    assert.match(roots[0],/^[0-9a-f]{64}$/u);
    assert.equal(new Set(roots).size,1);
    for(const binding of result.nodeBindings)verifyFamilyBinding(host,binding,result.nodeBindings[0].compilerArtifact.sha256);
  }
  await verifyCounterNetwork(host,result,CRDT_PROFILE.source(),CRDT_PROFILE.oracle,
    (row,binding,value)=>verifyCrdtRowTrace(host,row,binding,value));
  assert.deepEqual(result.partitionVectors,[[8,4,0],[8,4,0],[0,0,7]]);
  assert.deepEqual(result.finalVectors,[[8,4,7],[8,4,7],[8,4,7]]);
  assert.deepEqual(result.packets.slice(-3).map(packet=>packet.httpStatus),[400,400,403]);
  assert.equal(result.multiHostClaimed,false);
  const falsePacket=structuredClone(result);falsePacket.packets[6].after[0]=999;
  await assert.rejects(()=>verifyCounterNetwork(host,falsePacket,CRDT_PROFILE.source(),CRDT_PROFILE.oracle,()=>{}));
  const hiddenExecution=structuredClone(result);delete hiddenExecution.packets[0].observed;
  await assert.rejects(()=>verifyCounterNetwork(host,hiddenExecution,CRDT_PROFILE.source(),CRDT_PROFILE.oracle,()=>{}));
});
