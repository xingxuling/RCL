import fs from 'node:fs';
import path from 'node:path';
export function pauseResidentCompiler(spawn, marker) {
  return (program, args, options) => {
    const child = spawn(program, args, options);
    if (path.basename(program) !== 'rclcd') return child;
    const write = child.stdin.write;
    child.stdin.write = function (frame, ...args) {
      const text = typeof frame === 'string' ? frame : Buffer.from(frame).toString('utf8');
      if (text.startsWith('COMPILE\t') && child.kill('SIGSTOP')) fs.writeFileSync(marker, String(child.pid));
      return write.call(this, frame, ...args);
    };
    return child;
  };
}
