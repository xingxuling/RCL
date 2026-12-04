import {createPortableHttpTarget} from './portable-http-target.mjs';
import {createPortableEmbeddedTarget} from './portable-embedded-target.mjs';
import {createPortableReplicaTarget} from './portable-replica-target.mjs';
export function createExecutionContextTarget(environment, options){
  if(environment==='server')return createPortableHttpTarget(options);
  if(environment==='embedded-runtime')return createPortableEmbeddedTarget(options);
  if(environment==='distributed-runtime')return createPortableReplicaTarget(options);
  throw new Error('RCL_EXECUTION_CONTEXT_UNKNOWN:'+environment);
}
