import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function publishBytecode(outputPath, bytecode) {
  const temporary = path.join(path.dirname(outputPath), `.rcl-bytecode-${randomUUID()}.rbc`);
  let mode;
  if (process.platform !== 'win32') {
    const existing = fs.lstatSync(outputPath, { throwIfNoEntry: false });
    mode = existing?.isFile() ? existing.mode & 0o777 : 0o666 & ~process.umask();
  }
  const fd = fs.openSync(temporary, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytecode);
      if (mode !== undefined) fs.fchmodSync(fd, mode);
    }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, outputPath);
  } finally { fs.rmSync(temporary, { force: true }); }
}
