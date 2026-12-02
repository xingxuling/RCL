import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';

const root = path.resolve(import.meta.dirname, '..');
const packError = error => ({ message: error.message, code: error.code, path: error.path, syscall: error.syscall });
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
