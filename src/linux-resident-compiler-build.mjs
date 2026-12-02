import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const executeBuild = promisify(launchLinuxCompilerBuild);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const buildInputs = [
  'native/rclvm.c', 'native/rclvm.h', 'native/rclc.c', 'native/semantic_state_v2.h',
  'native/identifier_profile.h', 'native/number_format_ryu.h', 'native/sequence-compiler/compiler-daemon.c',
];
export const LINUX_RESIDENT_BUILD_ARGS = Object.freeze([
  '-O2', '-std=c11', '-DRCLVM_EMBEDDED_ONLY', '-I', 'native', 'native/rclvm.c',
  'native/sequence-compiler/compiler-daemon.c', '-o', 'rclcd', '-lcrypto', '-lm',
]);

export function launchLinuxCompilerBuild(program, args, { cwd, env, timeout }, callback) {
  // Compiler drivers can leave a tool running with the output pipes open after they exit.
  const child = spawn(program, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: [], stderr: [] };
  const maxBuffer = 1024 * 1024;
  let failure, stopping = false;
  function stop() {
    if (stopping || !child.pid) return;
    stopping = true;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) {
      if (error.code !== 'ESRCH') failure ??= error;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } finally {
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }
  for (const [name, chunks] of Object.entries(output)) {
    let remaining = maxBuffer;
    child[name].on('data', bytes => {
      if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
      remaining -= bytes.length;
      if (remaining >= 0 || failure) return;
      failure = Object.assign(new Error(`${name} maxBuffer length exceeded`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      stop();
    });
  }
  const timer = setTimeout(() => {
    failure ??= Object.assign(new Error(`C compiler exceeded its ${timeout}ms build deadline`), { code: 'ETIMEDOUT' });
    stop();
  }, timeout);
  child.on('error', error => { failure ??= error; });
  child.once('close', (code, signal) => {
    clearTimeout(timer);
    const stdout = Buffer.concat(output.stdout).toString('utf8');
    const stderr = Buffer.concat(output.stderr).toString('utf8');
    if (!failure && code !== 0) {
      failure = Object.assign(new Error(`Command failed: ${program} ${args.join(' ')}\n${stderr}`), { code, signal });
    }
    if (failure) Object.assign(failure, { stdout, stderr });
    callback(failure, stdout, stderr);
  });
  return { child, stop };
}

export async function buildLinuxResidentCompiler(directory, execBuild) {
  const stage = path.join(directory, 'build');
  const sources = buildInputs.map(file => {
    const bytes = fs.readFileSync(path.join(root, file));
    const snapshot = path.join(stage, file);
    fs.mkdirSync(path.dirname(snapshot), { recursive: true });
    fs.writeFileSync(snapshot, bytes);
    return { path: file, sha256: sha256(bytes) };
  });
  const args = [...LINUX_RESIDENT_BUILD_ARGS];
  const runBuild = execBuild ? promisify(execBuild) : executeBuild;
  try { await runBuild('cc', args, { cwd: stage, timeout: 120_000 }); }
  catch (error) { throw Object.assign(new Error(error.stderr || error.message), { code: 'RCLC_LINUX_RESIDENT_BUILD' }); }
  const executable = path.join(stage, 'rclcd');
  const bytes = fs.readFileSync(executable);
  return { executable, binary: { sha256: sha256(bytes), bytes: bytes.length }, sources, args };
}
