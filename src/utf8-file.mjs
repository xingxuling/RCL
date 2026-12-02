import fs from 'node:fs';

export function readUtf8File(file, code = 'RCL_SOURCE_UTF8_INVALID') {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw Object.assign(new Error(code), { code });
  return text;
}
