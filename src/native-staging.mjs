import fs from 'node:fs';
import path from 'node:path';

export function createNativeStaging(directory, cleanupCode) {
  const files = [];
  let outputName;

  return {
    write(name, bytes) {
      const file = path.join(directory, name);
      const fd = fs.openSync(file, 'wx');
      files.push(file);
      try { fs.writeFileSync(fd, bytes); }
      finally { fs.closeSync(fd); }
      return file;
    },
    output(name) {
      const file = path.join(directory, name);
      if (fs.lstatSync(file, { throwIfNoEntry: false })) {
        throw Object.assign(new Error(`Native staging output already exists: ${file}`), { code: 'EEXIST', path: file });
      }
      outputName = name;
      files.push(file);
      return file;
    },
    cleanup(failure, evidence) {
      const errors = [];
      if (outputName) {
        try {
          const prefix = `${outputName}.tmp.`;
          files.push(...fs.readdirSync(directory).filter(name => name.startsWith(prefix)).map(name => path.join(directory, name)));
        } catch (error) { errors.push(error); }
      }
      for (const file of files) {
        try { fs.rmSync(file, { force: true }); }
        catch (error) { errors.push(error); }
      }
      if (errors.length) {
        const error = Object.assign(new AggregateError(errors, cleanupCode), { code: cleanupCode }, evidence);
        if (failure) failure.cleanupError = error;
        else throw error;
      }
    },
  };
}
