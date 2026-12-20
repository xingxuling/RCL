import fs from 'node:fs';
import { planPipeline } from '../src/pipeline-planner.mjs';

try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
  console.log(JSON.stringify(planPipeline(input)));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
