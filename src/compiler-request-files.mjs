import fs from 'node:fs';
import path from 'node:path';

function stageCompilerRequestFiles(workspace, files) {
  const directory = fs.mkdtempSync(path.join(workspace, 'request-'));
  const dispose = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    const inputs = files.map(([name, bytes]) => {
      const file = path.join(directory, name);
      fs.writeFileSync(file, bytes);
      return file;
    });
    return { inputs, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export async function withCompilerRequestFiles(workspace, files, run) {
  const { inputs, dispose } = stageCompilerRequestFiles(workspace, files);
  try {
    return await run(...inputs);
  } finally {
    dispose();
  }
}

export function withCompilerRequestFilesSync(workspace, files, run) {
  const { inputs, dispose } = stageCompilerRequestFiles(workspace, files);
  try {
    return run(...inputs);
  } finally {
    dispose();
  }
}
