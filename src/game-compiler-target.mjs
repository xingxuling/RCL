import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {createLinuxResidentCompiler} from './linux-resident-compiler.mjs';
import {publishBytecode} from './native-bytecode-output.mjs';
import {bindFilePath} from './atomic-file-output.mjs';
import {ensureNativeCompilerOutputIsSeparate} from './native-vm.mjs';
import {createResidentSequenceCompiler} from './resident-sequence-compiler.mjs';
import {createPortableGameTarget,GAME_FRAME_INPUTS,projectGameMetric,projectGameFrame} from './portable-game-target.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex'),failure=code=>Object.assign(new Error(code),{code});
function capture(bytes){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rcl-game-compiler-'));if(path.dirname(path.resolve(directory))!==path.resolve(os.tmpdir())||!path.basename(directory).startsWith('rcl-game-compiler-'))throw failure('RCLC_GAME_TEMP_SCOPE');const paths=bytes.map((_v,i)=>path.join(directory,'input-'+i)),close=()=>fs.rmSync(directory,{recursive:true,force:true});try{bytes.forEach((v,i)=>fs.writeFileSync(paths[i],v));}catch(error){close();throw error;}return{paths,close};}
export const GAME_COMPILER_METRIC='artifact bytes and executed instructions projected by the original finite-number modulo-17 transport';

/** Supplied complete compiler and native program hooks under the existing native RCL game owner. */
export async function createGameCompilerTarget({host='windows'}={}){
  const game=await createPortableGameTarget({host});
  let compiler;
  try{compiler=await (host==='linux'?createLinuxResidentCompiler():createResidentSequenceCompiler());}
  catch(error){await game.dispose();throw error;}
  const binding={owner:'RCL_COMPLETE_COMPILER_GAME',environment:'game-runtime',compiler:compiler.binding,game:game.binding,compileRootKind:'SHA256_SOURCE_BYTES',executeRootKind:'RCL_PROGRAM_ROOT',compileResultRootKind:'SHA256_ARTIFACT_BYTES',compilerMetric:GAME_COMPILER_METRIC,referenceCompilationUsed:false,referenceExecutionUsed:false,securitySandboxClaimed:false,physicalTimingClaimed:false,browserExecutionClaimed:false,externalEffectsClaimed:false,domainUnderstandingClaimed:false};
  let closed=false,busy=false,active,disposed;
  function ready(){if(closed)throw failure('RCLC_GAME_CLOSED');if(busy)throw failure('RCLC_GAME_BACKPRESSURE');}
  function operate(run){ready();busy=true;active=(async()=>{try{return await run();}finally{busy=false;}})();return active;}
  const preview=(before,resultRoot,metric=0,sourceRoot=before.state['plugin.source_root'])=>({rule:'advanceFrame',mode:'foresee',inputs:{'event.source_root':sourceRoot,'event.result_root':resultRoot,'event.metric':metric,'event.frame':before.state['game.frame']+1,'event.horizontal':0,'event.jump':false}});
  const target={environment:'game-runtime',binding,
    async compile(compilerFile, sourceFile, outputFile, options = {}) {
      ready();
      const inputs = [compilerFile, sourceFile].map(bindFilePath);
      const destination = bindFilePath(outputFile);
      if (destination) ensureNativeCompilerOutputIsSeparate(destination, inputs);
      const source = fs.readFileSync(inputs[1]), seed = fs.readFileSync(inputs[0]);
      if (!Buffer.from(source.toString('utf8')).equals(source)) throw failure('RCLC_GAME_SOURCE_UTF8');
      const inputRoot = sha(source), inputCompilerHash = sha(seed), frozen = capture([seed, source]);
      try {
        return await operate(async () => {
          const started = performance.now(), start = game.controllerLedger().length, before = game.snapshotController();
          let preflight, publication, load, loadAuthorization, compiled, nativeCalled = false, filePublished = false;
          const frames = [];
          try {
            preflight = await game.controlCommand(preview(before, inputRoot, 0, options.admissionRoot ?? before.state['plugin.source_root']));
            if (preflight.status !== 'projected') throw failure('RCLC_GAME_COMPILER_NOT_ADMITTED');
            nativeCalled = true;
            compiled = await compiler.compile(...frozen.paths);
            if (compiled.compilerTrace.compilerHash !== inputCompilerHash || compiled.compilerTrace.sourceHash !== inputRoot) {
              throw failure('RCLC_GAME_COMPILER_BINDING');
            }
            const artifactHash = sha(compiled.bytecode);
            const metrics = { bytes: compiled.bytecode.length, instructions: compiled.compilerTrace.metrics.executedInstructions };
            const metric = projectGameMetric(metrics);
            publication = await game.controlCommand(preview(before, artifactHash, options.invalidPublication ? 17 : metric));
            if (publication.status !== 'projected') throw failure('RCLC_GAME_PUBLICATION_NOT_ADMITTED');

            const loadCommand = { rule: 'loadPlugin', inputs: { 'event.source_root': inputRoot } };
            if (destination) {
              loadAuthorization = await game.previewCommand(loadCommand);
              if (loadAuthorization.status !== 'projected') throw failure('RCLC_GAME_COMPILER_NOT_LOADED');
              ensureNativeCompilerOutputIsSeparate(destination, inputs);
              publishBytecode(destination, compiled.bytecode);
              filePublished = true;
            }
            load = await game.controlCommand(loadCommand);
            if (load.status !== 'realized') throw failure('RCLC_GAME_COMPILER_NOT_LOADED');
            for (const [index, input] of GAME_FRAME_INPUTS.entries()) {
              const previous = game.snapshotController();
              const commit = await game.controlCommand({ rule: 'advanceFrame', inputs: {
                'event.source_root': inputRoot, 'event.result_root': artifactHash, 'event.metric': metric,
                'event.frame': index + 1, 'event.horizontal': input.horizontal, 'event.jump': input.jump,
              } });
              if (commit.status !== 'realized') throw failure('RCLC_GAME_COMPILER_FRAME_NOT_ADMITTED');
              const snapshot = game.snapshotController(), scene = projectGameFrame(snapshot.state);
              frames.push({ index, metric, before: previous, commit, snapshot, scene, sceneHash: sha(JSON.stringify(scene)) });
            }
            return { ...compiled, ms: performance.now() - started, gameCompilerTrace: {
              kind: 'compile', inputRoot, inputCompilerHash, artifactHash, sourceBytes: source.length,
              nativeCalled, before, preflight, metrics, metric, publication, load, frames,
              ...(destination ? { loadAuthorization, filePublished } : {}),
              snapshot: game.snapshotController(), ledgerRange: { start, end: game.controllerLedger().length },
            } };
          } catch (error) {
            error.compilerTrace ??= compiled?.compilerTrace;
            error.gameCompilerFailure = {
              kind: 'compile', inputRoot, inputCompilerHash, artifactHash: compiled ? sha(compiled.bytecode) : null,
              nativeCalled, before, preflight: preflight ?? null, publication: publication ?? null, load: load ?? null, frames,
              ...(destination ? { loadAuthorization: loadAuthorization ?? null, filePublished } : {}),
              snapshot: game.snapshotController(), ledgerRange: { start, end: game.controllerLedger().length },
            };
            throw error;
          }
        });
      } finally { frozen.close(); }
    },
    async execute(file,sourceRoot){ready();if(!/^[0-9a-f]{64}$/u.test(sourceRoot??''))throw failure('RCLC_GAME_SOURCE_ROOT_REQUIRED');const bytes=fs.readFileSync(file),frozen=capture([bytes]);try{return await operate(async()=>{const started=performance.now(),start=game.controllerLedger().length,before=game.snapshotController();let preflight,nativeCalled=false;try{preflight=await game.controlCommand(preview(before,sourceRoot));if(preflight.status!=='projected')throw failure('RCLC_GAME_EXECUTION_NOT_ADMITTED');nativeCalled=true;const result=await game.execute(frozen.paths[0],sourceRoot);return{...result,ms:performance.now()-started,gameExecutionTrace:{kind:'execute',sourceRoot,artifactHash:sha(bytes),nativeCalled,before,preflight,snapshot:game.snapshotController(),ledgerRange:{start,end:game.controllerLedger().length}}};}catch(error){error.gameExecutionFailure={kind:'execute',sourceRoot,artifactHash:sha(bytes),nativeCalled,before,preflight:preflight??null,snapshot:game.snapshotController(),ledgerRange:{start,end:game.controllerLedger().length}};throw error;}});}finally{frozen.close();}},
    controllerLedger:()=>game.controllerLedger(),snapshotController:()=>game.snapshotController(),
    async pause(){return operate(()=>game.pause());},async resume(){return operate(()=>game.resume());},
    async dispose(){if(disposed)return disposed;closed=true;disposed=(async()=>{if(active)await active.catch(()=>{});let compilerExit;try{compilerExit=await compiler.dispose();}finally{await game.dispose();}let absent=false;try{process.kill(binding.game.controller.processId,0);}catch(error){if(error.code==='ESRCH')absent=true;else throw error;}if(!absent)throw failure('RCLC_GAME_CONTROLLER_TERMINATION');return{compiler:compilerExit,controller:{pid:binding.game.controller.processId,terminationObserved:true,exitCode:'UNAVAILABLE_FROM_REUSED_SESSION_API'}};})();return disposed;},
  };return target;
}
