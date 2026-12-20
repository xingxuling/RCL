import fs from 'node:fs';
import { compileTraceLayout } from '../src/trace-layout.mjs';

try {
  const batch = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(batch) || batch.length > 32) throw new Error('expected at most 32 layouts');
  console.log(JSON.stringify(batch.map(({ rows, calls, distinct }) => compileTraceLayout(rows, calls, distinct))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
