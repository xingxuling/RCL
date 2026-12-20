// Apply the existing #278 win and median thresholds to completed, trusted
// benchmark reports. This does not establish equivalence on other inputs.
import fs from 'node:fs';
import { isDeepStrictEqual as same } from 'node:util';
import { createRealitySession } from '../src/runtime.mjs';

const rules = fs.readFileSync(new URL('../src/pipeline-policy.rcl', import.meta.url), 'utf8');
function median2(samples) {
  samples.sort((a, b) => a - b);
  const n = samples.length;
  return samples[Math.floor(n / 2)] + samples[Math.floor((n - 1) / 2)];
}

try {
  const reports = process.argv.slice(2).map(p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')));
  const first = reports[0];
  const execution = first?.schedule != null;
  if ((!execution && !first?.catalog?.length) || !first.task || !Array.isArray(first.baseline)) {
    throw Error('missing comparison report');
  }
  const pairs = [];
  const seeds = new Set();
  for (const r of reports) {
    if (!same(r.schedule ?? null, first.schedule ?? null)
        || (execution && !(r.columnAudit?.auditedColumns > 0))
        || r.task !== first.task || !same(r.catalog, first.catalog) || !same(r.baseline, first.baseline)
        || !same(r.choice?.selected, r.baseline) || !Number.isSafeInteger(r.seed) || seeds.has(r.seed)
        || !(r.traceCount > 0) || !Array.isArray(r.pairsMs) || r.pairsMs.length < 6) {
      throw Error('inconsistent or repeated report');
    }
    seeds.add(r.seed);
    for (const pair of r.pairsMs) {
      if (!Array.isArray(pair) || pair.length !== 2 ||
          !pair.every(v => Number.isFinite(v) && v >= 0.000001 && v <= 1e6)) throw Error('invalid durations');
      pairs.push(pair.map(x => Math.round(x * 1e6)));
    }
  }
  if (pairs.length > 1000) throw Error('too many rounds');
  const a = median2(pairs.map(p => p[0])), b = median2(pairs.map(p => p[1]));
  const wins = pairs.filter(([x, y]) => x > y).length;
  const script = rules.trimEnd().slice(0, -1) + `
    facet gate.keep : Number = accept_trial(${wins * 3}, ${pairs.length * 2}, ${a * 98}, ${b * 100})
  }`;
  const use = createRealitySession(script).snapshot().state['gate.keep'] === 1;
  const candidate = execution ? 'state-execution' : 'layout';
  console.log(JSON.stringify({ task: first.task, seeds: [...seeds], rounds: pairs.length, wins,
    medianMs: [a / 2e6, b / 2e6], speedup: a / b, recommendation: use ? candidate : 'baseline' }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
