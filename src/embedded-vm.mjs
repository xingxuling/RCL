import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultNativeExecutablePath } from './native-vm-materialization.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_NATIVE_DAEMON_PATH = defaultNativeExecutablePath(ROOT, 'rclvmd');

export class EmbeddedNativeVm {
  #exit;
  #closing;
  #failure;

  constructor(bytecodeOrPath, options = {}) {
    this.daemonPath = options.daemonPath ?? DEFAULT_NATIVE_DAEMON_PATH;
    if (!fs.existsSync(this.daemonPath)) throw new Error(`RCL daemon missing at ${this.daemonPath}`);
    this.tempDir = null;
    this.pending = [];
    try {
      if (Buffer.isBuffer(bytecodeOrPath) || bytecodeOrPath instanceof Uint8Array) {
        this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-embedded-'));
        this.bytecodePath = path.join(this.tempDir, 'program.rbc');
        fs.writeFileSync(this.bytecodePath, bytecodeOrPath);
      } else this.bytecodePath = bytecodeOrPath;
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
    this.lines = readline.createInterface({ input: this.process.stdout });
    this.lines.on('line', line => {
      const waiter = this.pending.shift();
      if (!waiter) return;
      try { waiter.resolve(JSON.parse(line)); } catch (error) { waiter.reject(error); }
    });
    this.#exit = new Promise(resolve => this.process.once('close', (code, signal) => {
      this.#fail(new Error(`RCL daemon exited with ${code ?? signal}: ${this.stderr}`));
      resolve();
    }));
    this.process.on('error', error => this.#fail(error));
    this.process.stdin.on('error', error => { this.#fail(error); this.process.kill(); });
    this.ready = this.#next().catch(async error => { await this.close(); throw error; });
    // The caller may close an instance without ever awaiting readiness.
    this.ready.catch(() => {});
  }

  #fail(error) {
    this.#failure ??= error;
    for (const waiter of this.pending.splice(0)) waiter.reject(this.#failure);
  }
  #removeTempDir() {
    if (this.tempDir) fs.rmSync(this.tempDir, { recursive: true, force: true });
  }
  #next() { return new Promise((resolve, reject) => this.pending.push({ resolve, reject })); }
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
