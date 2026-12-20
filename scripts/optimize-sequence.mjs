import fs from 'node:fs';
import { optimizeSequence, verifySequenceOptimization, planSequenceRun } from '../src/sequence-optimizer.mjs';

const read = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
try {
  const args = process.argv.slice(2);
  if (args.length === 3 && args[0] === '--verify') {
    const verified = await verifySequenceOptimization(read(args[1]), JSON.parse(read(args[2])));
    console.log(JSON.stringify({ verified }));
    process.exitCode = verified ? 0 : 2;
  } else if (args.length === 4 && ['--reuse', '--fresh'].includes(args[0])) {
    const result = await planSequenceRun(read(args[1]), {
      profiles: args[2], runs: Number(args[3]), fresh: args[0] === '--fresh',
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'proposed') process.exitCode = 2;
  } else if (args.length === 2 && args[0] === '--rotate') {
    const result = await optimizeSequence(read(args[1]), 'walk', { rotate: true });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'proposed') process.exitCode = 2;
  } else if (args.length === 1 || args.length === 2) {
    const result = await optimizeSequence(read(args[0]), args[1]);
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'proposed') process.exitCode = 2;
  } else {
    throw new Error('Expected original.rcl [entry] or --verify original.rcl artifact.json or --rotate original.rcl or --reuse/--fresh original.rcl profiles runs');
  }
} catch (error) {
  console.error(error.code ?? error.message);
  process.exitCode = 1;
}
