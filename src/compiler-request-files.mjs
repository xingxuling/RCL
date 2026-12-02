import fs from 'node:fs';
import path from 'node:path';

export async function withCompilerRequestFiles(workspace, files, run) {
  const directory = fs.mkdtempSync(path.join(workspace, 'request-'));
  try {
    const inputs = files.map(([name, bytes]) => {
      const file = path.join(directory, name);
      fs.writeFileSync(file, bytes);
      return file;
    });
    return await run(...inputs);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
