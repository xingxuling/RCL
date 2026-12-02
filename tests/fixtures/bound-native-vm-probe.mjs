import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const vm = process.env.RCL_TEST_BOUND_VM_PATH;
const modeFile = process.env.RCL_TEST_BOUND_VM_MODE;
const dispatchFile = process.env.RCL_TEST_BOUND_VM_DISPATCH;
const read = fs.readFileSync;
const exec = childProcess.execFile;
const mode = () => read(modeFile, 'utf8');
let finished = false;

fs.readFileSync = (file, ...args) => {
  if (file === vm && (mode() === 'before' || (mode() === 'after' && finished))) {
    return Buffer.from('different VM bytes');
  }
  return read(file, ...args);
};

childProcess.execFile = (command, args, options, callback) => {
  if (command !== vm) return exec(command, args, options, callback);
  const child = exec(command, args, options, (error, stdout, stderr) => {
    const fault = mode();
    if (fault === 'after') finished = true;
    if (fault === 'invalid-utf8') stdout = Buffer.concat([stdout, Buffer.from([0x80])]);
    if (fault === 'state-root') stdout = Buffer.from(JSON.stringify({ ...JSON.parse(stdout), stateRoot: '0'.repeat(64) }));
    callback(error, stdout, stderr);
  });
  if (mode() === 'pause') {
    if (child.kill('SIGSTOP')) fs.writeFileSync(dispatchFile, String(child.pid));
  } else fs.appendFileSync(dispatchFile, 'x');
  return child;
};

syncBuiltinESMExports();
