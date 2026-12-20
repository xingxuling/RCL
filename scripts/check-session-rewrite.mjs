import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { checkSequenceRewrite, proposeSequenceRewrite } from '../src/sequence-rewrite.mjs';
import { checkSessionRewrite } from '../src/session-rewrite-check.mjs';

// Optional local AnTT byte-judge adapter. The independent structured check
// remains mandatory. Bind the lengths before padding either byte stream.
function encode(value) {
  const bytes = Buffer.from(JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
  }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bytes.length);
  return Buffer.concat([header, bytes]);
}

function byteJudge(executable) {
  if (!path.isAbsolute(executable)) throw new Error('Provide an absolute path to a trusted byte judge');
  const pairs = Buffer.alloc(393216);
  let used = 0, equal = true, blocks = 0;
  function flush() {
    if (!used) return;
    const run = spawnSync(executable, [], {
      input: pairs.subarray(0, used), windowsHide: true, timeout: 20000, encoding: 'utf8',
    });
    if (run.error) throw run.error;
    const reply = run.stdout.trim();
    if (run.status === 2 && /^NO block [0-9]+$/.test(reply)) equal = false;
    else if (run.status !== 0 || reply !== 'YES ' + used / 2) throw new Error('Inconclusive byte judge');
    used = 0;
    blocks++;
  }
  const sha256 = createHash('sha256').update(fs.readFileSync(executable)).digest('hex');
  return {
    observe({ expected, actual }) {
      const left = encode(expected), right = encode(actual);
      for (let i = 0; i < Math.max(left.length, right.length); i++) {
        pairs[used++] = left[i] ?? 0;
        pairs[used++] = right[i] ?? 0;
        if (used === pairs.length) flush();
      }
    },
    finish(matched) {
      flush();
      if (equal !== matched) throw new Error('Byte judge and structured comparison disagree');
      return { sha256, blocks, equal };
    },
  };
}

try {
  const args = process.argv.slice(2);
  const read = file => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (args[0] === '--propose') {
    if (![2, 3].includes(args.length)) throw new Error('Expected --propose original.rcl [entry]');
    const report = proposeSequenceRewrite(read(args[1]), args[2]);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === 'unknown' ? 1 : 0;
  } else if (args[0] === '--sequence') {
    if (![3, 4].includes(args.length)) throw new Error('Expected --sequence original.rcl candidate.rcl [entry]');
    const report = checkSequenceRewrite(read(args[1]), read(args[2]), args[3]);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === 'conditional-match' ? 0 : 1;
  } else {
    await runSession(args, read);
  }
} catch (error) {
  console.error(error.code ?? error.message);
  process.exitCode = 1;
}

async function runSession(args, read) {
  if (args.length !== 3 && !(args.length === 5 && args[3] === '--antt-byte')) {
    throw new Error('Usage: node scripts/check-session-rewrite.mjs original.rcl candidate.rcl (plan.json|--derive) [--antt-byte ABSOLUTE_PATH]');
  }
  const plan = args[2] === '--derive' ? { derive: true } : JSON.parse(read(args[2]));
  const judge = args.length === 5 ? byteJudge(args[4]) : null;
  const report = await checkSessionRewrite(read(args[0]), read(args[1]), plan, {
    observe: judge?.observe,
  });
  if (judge) report.byteJudge = judge.finish(report.matched);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.matched ? 0 : 2;
}
