import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function bindFilePath(file) {
  if (typeof file !== 'string' || file.length === 0) return file;
  if (process.platform === 'win32') return path.resolve(file);
  return path.isAbsolute(file) ? file : `${process.cwd()}/${file}`;
}

export function findOutputInputAlias(outputPath, inputPaths, retainedInput) {
  if (inputPaths.includes(outputPath)) return outputPath;

  const statOptions = { bigint: true, throwIfNoEntry: false };
  const output = fs.statSync(outputPath, statOptions);
  if (!output?.isFile()) return undefined;
  if (retainedInput && output.ino !== 0n && output.dev === retainedInput.dev && output.ino === retainedInput.ino) {
    return retainedInput.path;
  }
  return inputPaths.find(inputPath => {
    const input = fs.statSync(inputPath, statOptions);
    if (!input?.isFile()) return false;
    if (output.ino !== 0n && input.ino !== 0n) return input.dev === output.dev && input.ino === output.ino;
    return fs.realpathSync.native(inputPath) === fs.realpathSync.native(outputPath);
  });
}

export function stageFile(outputPath, content) {
  const existing = fs.lstatSync(outputPath, { throwIfNoEntry: false });
  if (existing?.isDirectory()) {
    throw Object.assign(new Error(`Cannot replace output directory '${outputPath}'`), { code: 'EISDIR', path: outputPath });
  }
  const parent = path.dirname(outputPath);
  const separator = parent.endsWith(path.sep) ? '' : path.sep;
  const temporary = `${parent}${separator}.rcl-output-${randomUUID()}.tmp`;
  let mode;
  if (process.platform !== 'win32') {
    mode = existing?.isFile() ? existing.mode & 0o777 : 0o666 & ~process.umask();
  }
  const fd = fs.openSync(temporary, 'wx', mode === undefined ? 0o666 : 0o600);
  try {
    try {
      fs.writeFileSync(fd, content);
      if (mode !== undefined) fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return {
    publish: () => fs.renameSync(temporary, outputPath),
    dispose: () => fs.rmSync(temporary, { force: true }),
  };
}

export function publishFile(outputPath, content, beforePublish) {
  const staged = stageFile(outputPath, content);
  try {
    beforePublish?.();
    staged.publish();
  } finally {
    staged.dispose();
  }
}
