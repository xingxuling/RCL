import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createPortableNativeTarget } from './portable-native-vm.mjs';
import { compileReality } from './compiler.mjs';
import { readUtf8File } from './utf8-file.mjs';

export function runPortableCli(args) {
  let target, temporary;
  try {
    if (args.length !== 2 || args.some(arg => arg.startsWith('--'))) throw new Error('Usage: rcl portable-run <windows|wasm-vm|linux|android> <source.rcl>');
    const [environment, file] = args, sourcePath = path.resolve(file);
    const source = readUtf8File(sourcePath);
    const sourceRoot = compileReality(source).programRoot;
    target = createPortableNativeTarget(environment);
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-portable-cli-'));
    const stagedSource = path.join(temporary, 'source.rcl');
    const artifact = path.join(temporary, 'program.rbc');
    fs.writeFileSync(stagedSource, source);
    const compilation = target.compile(stagedSource, artifact);
    const execution = target.execute(artifact, sourceRoot);
    return { ok: true, command: 'portable-run', target: environment, targetBinding: target.binding,
      compiler: 'RCL-authored native-core compiler RBC', artifactHash: createHash('sha256').update(compilation.bytecode).digest('hex'),
      artifactBytes: compilation.bytecode.length, compileMs: compilation.ms, executeMs: execution.ms, result: execution.result };
  } catch (error) {
    return { ok: false, command: 'portable-run', target: args[0], code: error.code ?? 'RCL_PORTABLE_RUN_FAILED', message: error.message };
  } finally {
    try { target?.dispose(); }
    finally { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); }
  }
}
