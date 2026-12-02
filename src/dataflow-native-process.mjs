import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { LINUX_RESIDENT_BUILD_ARGS } from './linux-resident-compiler-build.mjs';
import { RCL_SEMANTIC_STATE_ROOT_V2 } from './semantic-state-root.mjs';

const root = path.resolve(import.meta.dirname, '..');
const packError = error => ({ message: error.message, code: error.code, path: error.path, syscall: error.syscall, signal: error.signal });
const unpackError = data => Object.assign(new Error(data.message), data);

export function hostDataflowCompiler(port, directory, platform) {
  let child, exited, started = false, closing;
  const send = (type, details = {}) => port.postMessage({ type, ...details });

  function start(program, args) {
    const [workspace, token] = Array.isArray(args) ? args : [];
    const prefix = platform === 'linux' ? 'rcl-linux-resident-' : 'rcl-compiler-resident-';
    const expected = platform === 'linux' && typeof workspace === 'string'
      ? path.join(workspace, 'build', 'rclcd') : path.join(root, 'native/sequence-compiler/rclcd.exe');
    if (started || closing || typeof workspace !== 'string' || path.dirname(workspace) !== directory
      || !path.basename(workspace).startsWith(prefix) || program !== expected
      || typeof token !== 'string' || !/^[0-9a-f-]{36}$/u.test(token) || args.length !== 2) {
      throw Object.assign(new Error('RCLC_FLOW_COMPILER_PROCESS_BINDING'), { code: 'RCLC_FLOW_COMPILER_PROCESS_BINDING' });
    }
    started = true;
    child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    exited = new Promise(resolve => child.once('close', (code, signal) => {
      send('close', { code, signal });
      resolve({ pid: child.pid, code, signal });
    }));
    send('started', { pid: child.pid });
    child.on('error', error => send('error', { error: packError(error) }));
    child.stdin.on('error', error => send('stdin-error', { error: packError(error) }));
    child.stdout.on('data', bytes => send('stdout', { bytes }));
    child.stderr.on('data', bytes => send('stderr', { bytes }));
  }

  port.on('message', message => {
    if (closing) return;
    switch (message.type) {
      case 'start':
        try { start(message.program, message.args); }
        catch (error) {
          send('error', { error: packError(error) });
          send('close', { code: null, signal: null });
        }
        break;
      case 'write': child?.stdin.write(message.bytes); break;
      case 'end': child?.stdin.end(); break;
      case 'kill': child?.kill(message.signal); break;
    }
  });

  return {
    close() {
      return closing ??= (async () => {
        try {
          if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          return await exited;
        } finally { port.close(); }
      })();
    },
  };
}

export function dataflowCompilerSpawn(port) {
  return (program, args) => {
    const child = new EventEmitter();
    let closed = false;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new Writable({
      write(bytes, _encoding, done) { port.postMessage({ type: 'write', bytes }); done(); },
      final(done) { port.postMessage({ type: 'end' }); done(); },
    });
    child.kill = (signal = 'SIGTERM') => {
      if (closed) return false;
      port.postMessage({ type: 'kill', signal });
      return true;
    };
    port.on('message', message => {
      switch (message.type) {
        case 'started': child.pid = message.pid; break;
        case 'stdout': child.stdout.write(message.bytes); break;
        case 'stderr': child.stderr.write(message.bytes); break;
        case 'error': child.emit('error', unpackError(message.error)); break;
        case 'stdin-error': child.stdin.destroy(unpackError(message.error)); break;
        case 'close':
          closed = true;
          child.stdout.end();
          child.stderr.end();
          child.emit('close', message.code, message.signal);
          port.close();
          break;
      }
    });
    port.postMessage({ type: 'start', program, args });
    return child;
  };
}

function launchBufferedProcess({ program, args, options }, callback) {
  const child = execFile(program, args, options, callback);
  return { child, stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  } };
}

function launchLinuxBuild({ program, args, options: { cwd, env, timeout } }, callback) {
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
    callback(failure, stdout, stderr);
  });
  return { child, stop };
}

function hostBufferedProcess(port, operation, bindingErrorCode, prepare, launch = launchBufferedProcess) {
  let active, closing;
  const send = (type, id, details = {}) => port.postMessage({ type, id, ...details });

  port.on('message', message => {
    if (closing) return;
    const { type, id } = message;
    if (type === 'kill') {
      if (active?.id === id && message.signal === 'SIGKILL') active.stop();
      return;
    }
    if (type !== operation) return;
    const command = active ? null : prepare(message);
    if (!command) {
      const error = Object.assign(new Error(bindingErrorCode), { code: bindingErrorCode });
      send('result', id, { error: packError(error) });
      return;
    }

    let output;
    const received = new Promise(resolve => { output = resolve; });
    let child, stop;
    try {
      ({ child, stop } = launch(command,
        (error, stdout, stderr) => output({ error: error ? packError(error) : null, stdout, stderr })));
    } catch (error) {
      send('result', id, { error: packError(error) });
      return;
    }
    const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ pid: child.pid, code, signal })));
    active = { id, stop, exited };
    send('started', id, { pid: child.pid });
    Promise.all([received, exited]).then(([result]) => {
      active = undefined;
      if (!closing) send('result', id, result);
    });
  });

  return {
    close() {
      return closing ??= (async () => {
        try {
          const running = active;
          if (!running) return;
          running.stop();
          return await running.exited;
        } finally { port.close(); }
      })();
    },
  };
}

export function hostDataflowVm(port, directory, platform) {
  const binary = path.join(root, platform === 'linux' ? 'native/linux/rclvm' : 'native/rclvm.exe');
  return hostBufferedProcess(port, 'execute', 'RCLC_FLOW_VM_PROCESS_BINDING', message => {
    const [file] = Array.isArray(message.args) ? message.args : [];
    const workspace = typeof file === 'string' ? path.dirname(file) : '';
    if (message.program !== binary || path.dirname(workspace) !== directory || !path.basename(workspace).startsWith('request-')
      || !/^[0-9a-f]{64}\.rbc$/u.test(path.basename(file)) || message.args.length !== 1) return null;
    return { program: binary, args: [file], options: {
      encoding: 'buffer', windowsHide: true, timeout: 300_000, maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, RCL_SEMANTIC_STATE_ROOT_ALGORITHM: RCL_SEMANTIC_STATE_ROOT_V2 },
    } };
  });
}

export function hostDataflowBuild(port, directory) {
  const env = { ...process.env, TMPDIR: directory, TEMP: directory, TMP: directory };
  return hostBufferedProcess(port, 'build', 'RCLC_FLOW_BUILD_PROCESS_BINDING', message => {
    const cwd = message.cwd;
    const workspace = typeof cwd === 'string' ? path.dirname(cwd) : '';
    if (message.program !== 'cc' || path.dirname(workspace) !== directory || !path.basename(workspace).startsWith('rcl-linux-resident-')
      || path.basename(cwd) !== 'build' || !isDeepStrictEqual(message.args, LINUX_RESIDENT_BUILD_ARGS)) return null;
    return { program: 'cc', args: LINUX_RESIDENT_BUILD_ARGS, options: { cwd, env, timeout: 120_000 } };
  }, launchLinuxBuild);
}

const unpackOutput = data => typeof data === 'string' ? data : data && Buffer.from(data);

export function dataflowExecFile(port, operation) {
  let sequence = 0, pending;
  port.on('message', message => {
    if (!pending || message.id !== pending.id) return;
    if (message.type === 'started') pending.child.pid = message.pid;
    if (message.type !== 'result') return;
    const { callback } = pending;
    pending = undefined;
    const stdout = unpackOutput(message.stdout), stderr = unpackOutput(message.stderr);
    const error = message.error ? Object.assign(unpackError(message.error), { stdout, stderr }) : null;
    callback(error, stdout, stderr);
  });
  return (program, args, options, callback) => {
    if (pending) throw new Error('RCLC_FLOW_PROCESS_ALREADY_ACTIVE');
    const id = ++sequence;
    const child = { kill(signal) {
      if (pending?.id !== id) return false;
      port.postMessage({ type: 'kill', id, signal });
      return true;
    } };
    pending = { id, child, callback };
    port.postMessage({ type: operation, id, program, args, cwd: options?.cwd });
    return child;
  };
}
