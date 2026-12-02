import fs from 'node:fs';

export function decodeUtf8(bytes, code = 'RCL_SOURCE_UTF8_INVALID', file) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw Object.assign(new Error(file === undefined ? code : `${code} in ${file}`), { code });
  }
  return text;
}

export function readUtf8File(file, code) {
  return decodeUtf8(fs.readFileSync(file), code, file);
}
