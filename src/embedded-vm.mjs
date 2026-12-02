import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defaultNativeExecutablePath } from './native-vm-materialization.mjs';
import { readNativeUtf8Lines } from './native-utf8-lines.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_NATIVE_DAEMON_PATH = defaultNativeExecutablePath(ROOT, 'rclvmd');
const daemonDigest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const daemonChanged = () => Object.assign(new Error('The embedded VM daemon changed during launch'), { code: 'RCL_EMBEDDED_VM_DAEMON_CHANGED' });

export class EmbeddedNativeVm {
  #exit;
  #closing;
  #failure;
  #timeout;

  constructor(bytecodeOrPath, options = {}) {
    const inMemory = Buffer.isBuffer(bytecodeOrPath) || bytecodeOrPath instanceof Uint8Array;
    if (!inMemory && typeof bytecodeOrPath !== 'string') throw new TypeError('EmbeddedNativeVm expects bytecode or a file path');
    this.#timeout = options.timeout ?? 30_000;
    if (!Number.isInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 2_147_483_647) throw new RangeError('Embedded VM timeout must be a positive millisecond interval');
    this.daemonPath = options.daemonPath ?? DEFAULT_NATIVE_DAEMON_PATH;
    if (!fs.existsSync(this.daemonPath)) throw new Error(`RCL daemon missing at ${this.daemonPath}`);
    const observedDaemonSha256 = fs.statSync(this.daemonPath).isFile() ? daemonDigest(this.daemonPath) : undefined;
    if (options.expectedDaemonSha256 !== undefined && observedDaemonSha256 !== options.expectedDaemonSha256) throw daemonChanged();
    this.tempDir = null;
    this.pending = [];
    try {
      this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-embedded-'));
      this.bytecodePath = path.join(this.tempDir, 'program.rbc');
      if (inMemory) fs.writeFileSync(this.bytecodePath, bytecodeOrPath);
      else fs.copyFileSync(bytecodeOrPath, this.bytecodePath);
      this.process = spawn(this.daemonPath, [this.bytecodePath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...options.env },
      });
    } catch (error) {
      this.#removeTempDir();
      throw error;
    }
    this.stderr = '';
    this.process.stderr.setEncoding('utf8');
    this.process.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4096); });
    this.lines = readNativeUtf8Lines(this.process.stdout, {
      maxLineBytes: 16 * 1024 * 1024,
      limitCode: 'RCL_EMBEDDED_VM_OUTPUT_LIMIT',
      invalidCode: 'RCL_EMBEDDED_VM_OUTPUT_INVALID',
      onLine: line => {
        if (!this.pending.length) throw Object.assign(new Error('Unexpected embedded VM reply'), { code: 'RCL_EMBEDDED_VM_UNEXPECTED_REPLY' });
        const payload = JSON.parse(line);
        const waiter = this.pending.shift();
        clearTimeout(waiter.timer);
        waiter.resolve(payload);
      },
      onError: error => {
        this.#abort(error.code ? error : Object.assign(error, { code: 'RCL_EMBEDDED_VM_OUTPUT_INVALID' }));
      },
    });
    this.#exit = new Promise(resolve => this.process.once('close', (code, signal) => {
      this.#fail(new Error(`RCL daemon exited with ${code ?? signal}: ${this.stderr}`));
      resolve();
    }));
    this.process.on('error', error => this.#fail(error));
    this.process.stdin.on('error', error => this.#abort(error));
    this.ready = this.#next().then(reply => {
      if (reply?.status !== 'ready') throw Object.assign(new Error('Embedded VM did not become ready'), { code: 'RCL_EMBEDDED_VM_NOT_READY' });
      let current;
      try { current = daemonDigest(this.daemonPath); }
      catch { /* A disappeared or unreadable executable fails the identity check. */ }
      if (current === undefined || current !== observedDaemonSha256) {
        this.process.kill();
        throw daemonChanged();
      }
      return reply;
    }).catch(async error => { await this.close(); throw error; });
    // The caller may close an instance without ever awaiting readiness.
    this.ready.catch(() => {});
  }

  #fail(error) {
    this.#failure ??= error;
    this.lines.close();
    for (const waiter of this.pending.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(this.#failure);
    }
  }
  #abort(error) {
    this.#fail(error);
    this.process.kill();
    this.close().catch(() => {});
  }
  #removeTempDir() {
    if (this.tempDir) fs.rmSync(this.tempDir, { recursive: true, force: true });
  }
  #next() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#abort(Object.assign(new Error('Embedded VM did not respond in time'), { code: 'RCL_EMBEDDED_VM_TIMEOUT' }));
      }, this.#timeout);
      this.pending.push({ resolve, reject, timer });
    });
  }
  async #command(command) {
    await this.ready;
    if (this.#closing) throw Object.assign(new Error('RCL embedded VM is closing or closed'), { code: 'RCL_EMBEDDED_VM_CLOSED' });
    if (this.#failure) throw this.#failure;
    const response = this.#next();
    this.process.stdin.write(`${command}\n`);
    return response;
  }
  async run({ resetState = false } = {}) { return this.#command(resetState ? 'RUN_RESET' : 'RUN'); }
  async reset() { return this.#command('RESET'); }
  close() {
    this.#closing ??= this.#close();
    return this.#closing;
  }
  async #close() {
    if (!this.process.killed && this.process.pid !== undefined && this.process.exitCode === null && this.process.signalCode === null) {
      this.process.stdin.end('QUIT\n');
    }
    const timer = setTimeout(() => this.process.kill('SIGKILL'), 3000);
    try { await this.#exit; }
    finally {
      clearTimeout(timer);
      this.lines.close();
      this.#removeTempDir();
    }
  }
}
