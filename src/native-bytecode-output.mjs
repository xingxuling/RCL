import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function publishBytecode(outputPath, bytecode) {
  const temporary = path.join(path.dirname(outputPath), `.rcl-bytecode-${randomUUID()}.rbc`);
  const fd = fs.openSync(temporary, 'wx');
  try {
    try { fs.writeFileSync(fd, bytecode); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, outputPath);
  } finally { fs.rmSync(temporary, { force: true }); }
}
