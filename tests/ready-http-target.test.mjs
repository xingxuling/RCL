import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadyHttpTarget} from '../src/ready-http-target.mjs';
const linuxHost=process.platform==='linux'&&process.arch==='x64';
test('twenty complete startup publications expose valid health and deny unauthorized requests',{skip:process.platform!=='win32'&&!linuxHost},()=>{
  const pids=new Set();
  for(let i=0;i<20;i++){
    const target=createReadyHttpTarget(linuxHost?{host:'linux'}:undefined);
    try{
      const health=target.inspectHealth();
      assert.equal(health.pid,target.binding.workerPid);
      assert.ok(!pids.has(health.pid));pids.add(health.pid);
      if(linuxHost)assert.match(health.binding.nativeSourceRoot,/^[0-9a-f]{64}$/u);
      assert.equal(target.assertUnauthorizedRejected(),true);
    }finally{target.dispose();}
  }
  assert.equal(pids.size,20);
});
