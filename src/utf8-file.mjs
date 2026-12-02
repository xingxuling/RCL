import fs from 'node:fs';

export function decodeUtf8(bytes, code = 'RCL_SOURCE_UTF8_INVALID', filePath) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw Object.assign(new Error(filePath === undefined ? code : `${code} in ${filePath}`), { code, filePath });
  }
  return text;
}

export function readUtf8File(file, code) {
  return decodeUtf8(fs.readFileSync(file), code, file);
}

export function readUtf8JsonFile(file) {
  return JSON.parse(readUtf8File(file, 'RCL_JSON_UTF8_INVALID'));
}
