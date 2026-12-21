// Intended RCL src/ integration entry; import after installing the four src files.
import {parseReality} from './parser.mjs';
import {runRealityNative} from './native-vm.mjs';
import {createProofOptimizer} from './proof-optimizer.mjs';
const optimizer=createProofOptimizer({parseReality,runRealityNative});
export const optimizeProofRCL=optimizer.optimize;
export const selectProofRCL=optimizer.select;
export {verifyArtifact as verifyRCLProofArtifact} from './proof-kernel.mjs';
