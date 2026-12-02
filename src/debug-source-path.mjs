import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function parseDebugSourcePath(file) {
  if (file.startsWith('file://')) {
    const url = new URL(file);
    const windows = Boolean(url.hostname) || /^\/[A-Za-z]:\//u.test(url.pathname);
    return { file: fileURLToPath(url, { windows }), pathStyle: windows ? path.win32 : path.posix };
  }
  if (/^[A-Za-z]:[\\/]|^\\\\|^\/\/[^/]+\/[^/]+/u.test(file)) return { file, pathStyle: path.win32 };
  return { file, pathStyle: path.posix.isAbsolute(file) ? path.posix : null };
}

export function matchesDebugSourceFile(source, requested) {
  if (typeof source !== 'string' || !source || typeof requested !== 'string') return false;
  try {
    const actual = parseDebugSourcePath(source);
    const selector = parseDebugSourcePath(requested);
    const relativeSelector = selector.pathStyle === null;
    const actualPath = actual.pathStyle ? actual.file : actual.file.replaceAll('\\', '/');
    const selectorPath = relativeSelector ? selector.file.replaceAll('\\', '/') : selector.file;
    const pathStyle = actual.pathStyle ?? path.posix;
    if (relativeSelector && !selectorPath.includes('/')) return selectorPath === pathStyle.basename(actualPath);
    return selector.pathStyle === actual.pathStyle && pathStyle.normalize(selectorPath) === pathStyle.normalize(actualPath);
  } catch {
    return false;
  }
}
