import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { challengeGrid, challengeRepairs, identifyTable } from '../src/active-challenge.mjs';

const input = JSON.parse(fs.readFileSync(0,'utf8'));
function probe(cases) {
  return cases.map(row => identifyTable(input.tables, i => row[i], row.length));
}

function run() {
  switch (input.task) {
    case 'grid': return challengeGrid(input.alphabet, input.width);
    case 'tables': return probe(input.cases);
    case 'challenge': {
      const features = input.rows.map(row => row.slice(0,6));
      const query = i => input.rows[i].slice(6);
      const start = performance.now();
      const result = challengeRepairs(input.seed, features, query, input.options);
      const elapsedMs = performance.now() - start;
      if (!result.bank) return { result, elapsedMs };
      const {action,checked} = challengeRepairs(input.seed, features, query, {previous:result.bank, budget:0});
      return { result, elapsedMs, recheck:{action,checked} };
    }
    default: throw new RangeError('unknown task');
  }
}
console.log(JSON.stringify(run()));
