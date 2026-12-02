import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const spawn = childProcess.spawn;
childProcess.spawn = (program, args, options) => {
  const child = spawn(program, args, options);
  if (path.basename(program) !== 'rclcd') return child;
  const write = child.stdin.write;
  child.stdin.write = function (frame, ...args) {
    if (typeof frame === 'string' && frame.startsWith('COMPILE\t') && child.kill('SIGSTOP')) {
      fs.writeFileSync(process.env.RCL_TEST_PAUSED_COMPILER, String(child.pid));
    }
    return write.call(this, frame, ...args);
  };
  return child;
};
syncBuiltinESMExports();
