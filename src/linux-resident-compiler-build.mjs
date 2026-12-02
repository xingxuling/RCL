import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const executeFile = promisify(execFile);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const buildInputs = [
  'native/rclvm.c', 'native/rclvm.h', 'native/rclc.c', 'native/semantic_state_v2.h',
  'native/identifier_profile.h', 'native/number_format_ryu.h', 'native/sequence-compiler/compiler-daemon.c',
];
export const LINUX_RESIDENT_BUILD_ARGS = Object.freeze([
  '-O2', '-std=c11', '-DRCLVM_EMBEDDED_ONLY', '-I', 'native', 'native/rclvm.c',
  'native/sequence-compiler/compiler-daemon.c', '-o', 'rclcd', '-lcrypto', '-lm',
]);

export async function buildLinuxResidentCompiler(directory, execBuild = execFile) {
  const stage = path.join(directory, 'build');
  const sources = buildInputs.map(file => {
    const bytes = fs.readFileSync(path.join(root, file));
    const snapshot = path.join(stage, file);
    fs.mkdirSync(path.dirname(snapshot), { recursive: true });
    fs.writeFileSync(snapshot, bytes);
    return { path: file, sha256: sha256(bytes) };
  });
  const args = [...LINUX_RESIDENT_BUILD_ARGS];
  const runBuild = execBuild === execFile ? executeFile : promisify(execBuild);
  try { await runBuild('cc', args, { cwd: stage, timeout: 120_000 }); }
  catch (error) { throw Object.assign(new Error(error.stderr || error.message), { code: 'RCLC_LINUX_RESIDENT_BUILD' }); }
  const executable = path.join(stage, 'rclcd');
  const bytes = fs.readFileSync(executable);
  return { executable, binary: { sha256: sha256(bytes), bytes: bytes.length }, sources, args };
}
