import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const read = fs.readFileSync;

export function observeBoundNativeVm(exec, vm, modeFile, dispatchFile) {
  const mode = () => read(modeFile, 'utf8');
  return (command, args, options, callback) => {
    if (command !== vm) return exec(command, args, options, callback);
    if (mode() === 'spawn-error') return exec(dispatchFile + '.missing-binary', args, options, callback);
    const child = exec(command, args, options, (error, stdout, stderr) => {
      const fault = mode();
      if (fault === 'after') fs.writeFileSync(dispatchFile + '.closed', '');
      if (fault === 'invalid-utf8') stdout = Buffer.concat([stdout, Buffer.from([0x80])]);
      if (fault === 'state-root') stdout = Buffer.from(JSON.stringify({ ...JSON.parse(stdout), stateRoot: '0'.repeat(64) }));
      callback(error, stdout, stderr);
    });
    if (mode() === 'pause') {
      if (child.kill('SIGSTOP')) fs.writeFileSync(dispatchFile, String(child.pid));
    } else fs.appendFileSync(dispatchFile, 'x');
    return child;
  };
}

const vm = process.env.RCL_TEST_BOUND_VM_PATH;
const modeFile = process.env.RCL_TEST_BOUND_VM_MODE;
const dispatchFile = process.env.RCL_TEST_BOUND_VM_DISPATCH;
if (vm && modeFile && dispatchFile) {
  fs.readFileSync = (file, ...args) => {
    if (file === vm) {
      const mode = read(modeFile, 'utf8');
      if (mode === 'before' || (mode === 'after' && fs.existsSync(dispatchFile + '.closed'))) return Buffer.from('different VM bytes');
    }
    return read(file, ...args);
  };
  if (!process.env.RCL_TEST_BOUND_VM_HOST_OWNED) childProcess.execFile = observeBoundNativeVm(childProcess.execFile, vm, modeFile, dispatchFile);
  syncBuiltinESMExports();
}
