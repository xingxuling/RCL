import { identifyTable, tuneTableSelector } from '../src/active-challenge.mjs';
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';

const {tables,cases} = JSON.parse(fs.readFileSync(0,'utf8'));
const start = performance.now();
const {identify,baseline,...plan} = tuneTableSelector(tables,32);
const setup = performance.now() - start;
const expected = cases.map(row => identifyTable(tables,i => row[i],32));
if (!expected.every((v,i) => isDeepStrictEqual(v.prediction,cases[i]))) throw Error('reference mismatch');
const pairs = [];
for (let round=0; round<8; round++) {
  const pair = [];
  for (const k of round % 2 ? [1,0] : [0,1]) {
    const fn = k ? identify : baseline;
    const tick = performance.now();
    const result = cases.map(row => fn(i => row[i]));
    pair[k] = performance.now() - tick;
    if (!isDeepStrictEqual(result,expected)) throw Error('changed transcript');
  }
  pairs.push(pair);
}
// Control: cache exactly the same decisions lazily, with no RCL planning.
// The reference transcripts supply a miss only for this benchmark.
const cache = new Map();
const memo = [];
for (let r=0;r<9;r++) {
  const tick = performance.now();
  const result = cases.map((row,index) => {
    let key = '', active = tables;
    const log = [];
    while (active.length > 1) {
      if (!cache.has(key)) cache.set(key, expected[index].log[log.length].id);
      const id = cache.get(key), answer = row[id];
      key += answer;
      active = active.filter(t => t[id] === answer);
      log.push({id,answer,remaining:active.length});
    }
    return {prediction:active[0].slice(),log};
  });
  const elapsed = performance.now()-tick;
  if (r) memo.push(elapsed);
  if (!isDeepStrictEqual(result,expected)) throw Error('cache mismatch');
}
console.log(JSON.stringify({plan,setup,pairs,memo,cases:cases.length,queries:expected.reduce((n,r)=>n+r.log.length,0)}));
