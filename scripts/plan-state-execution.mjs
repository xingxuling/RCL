import fs from 'node:fs';
import { planStateExecution } from '../src/state-execution.mjs';

try {
  const data = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  console.log(JSON.stringify(planStateExecution(data)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
