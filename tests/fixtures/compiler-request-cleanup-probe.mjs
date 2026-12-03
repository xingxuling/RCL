import fs from 'node:fs';
import path from 'node:path';

const marker = process.env.RCL_TEST_REQUEST_CLEANUP_MARKER;
if (marker) {
  const scope = path.dirname(marker) + path.sep;
  const remove = fs.rmSync;
  fs.rmSync = (file, options) => {
    if (typeof file === 'string' && file.startsWith(scope) && path.basename(file).startsWith('request-') && fs.existsSync(marker)) {
      throw Object.assign(new Error('controlled request cleanup failure'), { code: 'EIO', path: file });
    }
    return remove(file, options);
  };
}
