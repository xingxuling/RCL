import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCompilerDataflowTarget } from '../../src/compiler-dataflow-target.mjs';
import { createLinuxResidentCompiler } from '../../src/linux-resident-compiler.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-flow-build-child-'));
const compiler = path.join(directory, 'cc');
const marker = path.join(directory, 'pids');
const schedule = setTimeout;
const standalone = process.argv[2] === 'resident';
try {
  fs.writeFileSync(compiler, `#!/bin/sh
/bin/sleep 8 &
printf '%s %s\\n' "$$" "$!" > "$RCL_TEST_BUILD_PIDS"
exit 0
`, { mode: 0o700 });
  process.env.TMPDIR = directory;
  process.env.PATH = [directory, process.env.PATH].filter(Boolean).join(path.delimiter);
  process.env.RCL_TEST_BUILD_PIDS = marker;
  const deadline = standalone ? 120_000 : 135_000;
  globalThis.setTimeout = (callback, delay, ...args) =>
    schedule(callback, delay === deadline ? 1000 : delay, ...args);
  const started = performance.now();
  const target = standalone ? createLinuxResidentCompiler() : createCompilerDataflowTarget({ host: 'linux' });
  await assert.rejects(target, standalone
    ? { code: 'RCLC_LINUX_RESIDENT_BUILD', message: /build deadline/u }
    : { code: 'RCLC_FLOW_STARTUP_TIMEOUT' });
  assert.ok(performance.now() - started < 5000, 'the compiler child must not extend the deadline');
  const [driver, tool] = fs.readFileSync(marker, 'utf8').trim().split(' ').map(Number);
  assert.ok([driver, tool].every(pid => Number.isSafeInteger(pid) && pid > 0));
  assert.throws(() => process.kill(driver, 0), { code: 'ESRCH' });
  const toolState = () => fs.readFileSync(`/proc/${tool}/stat`, 'utf8').split(') ').at(-1).split(' ')[0];
  const exitDeadline = performance.now() + 1000;
  while (toolState() !== 'Z' && performance.now() < exitDeadline) await delay(10);
  assert.equal(toolState(), 'Z');
  assert.deepEqual(fs.readdirSync(directory).sort(), ['cc', 'pids']);
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
