"""Interleaved Windows RCL VM measurements for trusted, deterministic fold programs."""
import argparse
import ctypes as c
import hashlib
import json
from pathlib import Path
import statistics
import subprocess
import tempfile
import time
from contextlib import ExitStack, contextmanager

ROOT = Path(__file__).resolve().parents[1]
LANES = ('original', 'readSharing', 'planner')
PREPARE = r"""
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { compileRealityToBytecode } from './src/bytecode.mjs';
import { proposeSequenceRewrite } from './src/sequence-rewrite.mjs';
import { optimizeSequence, verifySequenceOptimization } from './src/sequence-optimizer.mjs';
const [out, adaptive, ...files] = process.argv.slice(1);
const rows = [];
for (const file of files) {
  const source = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const start = performance.now();
  const next = await optimizeSequence(source, 'walk', { rotate: adaptive === '1' ? 'first' : false });
  const searchMs = performance.now() - start;
  if (!next.baseline || next.metric !== 'replayed-instructions') throw Error('Expected an executable fold without session rules');
  const verifyStart = performance.now();
  const selected = next.status === 'proposed';
  if (selected && !await verifySequenceOptimization(source, next)) throw Error('Certificate replay failed');
  const verifyMs = performance.now() - verifyStart;
  const previous = adaptive === '1' ? await optimizeSequence(source) : proposeSequenceRewrite(source);
  const shared = adaptive === '1' ? previous.status === 'proposed' : previous.recommendation === 'review-candidate';
  if (adaptive === '1' && selected) fs.writeFileSync(path.join(out, rows.length + '.json'), JSON.stringify(next));
  const variants = [source, shared ? previous.source : source, next.source];
  variants.forEach((text, i) => fs.writeFileSync(path.join(out, rows.length + '-' + i + '.rbc'), compileRealityToBytecode(text)));
  rows.push({ name: path.basename(file), hash: createHash('sha256').update(source).digest('hex'),
    searchMs, verifyMs, shared, selected, trials: next.trials.length, mode: next.certificate?.mode ?? null });
}
console.log(JSON.stringify(rows));
"""


def library():
    native = ROOT / 'native'
    manifest = json.loads((native / 'native-windows-manifest.json').read_bytes())
    dll = native / 'rclvm.dll'
    expected = next(a for a in manifest['artifacts'] if a['path'] == 'native/rclvm.dll')
    if hashlib.sha256(dll.read_bytes()).hexdigest() != expected['sha256']:
        raise RuntimeError('Unexpected VM library')
    vm = c.CDLL(str(dll))
    ptr, text = c.c_void_p, c.c_char_p
    for key, ret, args in [
        ('instance_create', ptr, []), ('instance_destroy', None, [ptr]),
        ('instance_load_file', c.c_int, [ptr, text, text, c.c_size_t]),
        ('instance_run', c.c_int, [ptr, c.c_int, c.POINTER(ptr), text, c.c_size_t]),
        ('free_string', None, [ptr]),
    ]:
        f = getattr(vm, 'rclvm_' + key)
        f.argtypes, f.restype = args, ret
    return vm, expected['sha256']


@contextmanager
def load(vm, filename):
    obj = vm.rclvm_instance_create()
    if not obj:
        raise RuntimeError('VM allocation failed')
    err = c.create_string_buffer(1024)
    try:
        if not vm.rclvm_instance_load_file(obj, str(filename).encode(), err, len(err)):
            raise RuntimeError(err.value)

        def run(capture=False):
            buf = c.c_void_p() if capture else None
            try:
                if not vm.rclvm_instance_run(obj, 1, c.byref(buf) if capture else None, err, len(err)):
                    raise RuntimeError(err.value)
                if capture:
                    result = json.loads(c.string_at(buf))
                    return result['state'], result['stateRoot'], result['metrics']['instructions']
            finally:
                if buf and buf.value:
                    vm.rclvm_free_string(buf)
        yield run
    finally:
        vm.rclvm_instance_destroy(obj)


def measure(vm, folder, row, rounds, repeats):
    with ExitStack() as stack:
        runs = [stack.enter_context(load(vm, folder / f'{row}-{i}.rbc')) for i in range(3)]
        before = [run(True) for run in runs]
        if any(result[:2] != before[0][:2] for result in before):
            raise RuntimeError('Outputs differ')
        samples = []
        for r in range(-3, rounds):
            order = [0, 1, 2] if r % 2 == 0 else [2, 1, 0]
            shift = r % 3
            times = [0] * 3
            for i in order[shift:] + order[:shift]:
                run = runs[i]
                start = time.perf_counter_ns()
                for _ in range(repeats):
                    run()
                times[i] = (time.perf_counter_ns() - start) / (repeats * 1e6)
            if r >= 0:
                samples.append(times)
        if before != [run(True) for run in runs]:
            raise RuntimeError('Final replay differs')
        return dict(instructions=[v[2] for v in before], samplesMs=samples,
                    medianMs=[statistics.median(lane) for lane in zip(*samples)])


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('programs', nargs='+', type=Path)
    cli.add_argument('--profiles', type=Path, help='Compare prior planner with rotation and save measured plans here')
    cli.add_argument('--rounds', type=int, default=18)
    cli.add_argument('--repeats', type=int, default=16)
    args = cli.parse_args()
    if args.rounds < 6 or args.rounds % 6 or args.repeats < 1:
        cli.error('Use a positive repeat count and whole six-round cycles')
    vm, sha = library()
    with tempfile.TemporaryDirectory(dir=ROOT) as temp:
        files = [str(file.resolve()) for file in args.programs]
        proc = subprocess.run(['node', '--input-type=module', '-e', PREPARE, temp, '1' if args.profiles else '0', *files],
                              cwd=ROOT, capture_output=True, encoding='utf8', timeout=600)
        if proc.returncode:
            raise RuntimeError(proc.stderr)
        rows = json.loads(proc.stdout)
        for i, row in enumerate(rows):
            row.update(measure(vm, Path(temp), i, args.rounds, args.repeats))
        if args.profiles:
            args.profiles.mkdir(parents=True, exist_ok=True)
            for i, row in enumerate(rows):
                if not row['selected']:
                    continue
                plan = json.loads((Path(temp) / f'{i}.json').read_bytes())
                samples = row['samplesMs']
                profile = dict(format='rcl.sequence-profile.v1', original=row['hash'], vm=sha,
                               searchNs=round(row['searchMs'] * 1e6), verifyNs=round(row['verifyMs'] * 1e6),
                               baselineNs=round(row['medianMs'][0] * 1e6), selectedNs=round(row['medianMs'][2] * 1e6),
                               wins=sum(a > c for a, _, c in samples), rounds=len(samples), artifact=plan)
                target = args.profiles / (row['hash'] + '.json')
                with tempfile.NamedTemporaryFile(dir=args.profiles, delete=False) as output:
                    output.write(json.dumps(profile).encode('utf8'))
                Path(output.name).replace(target)
    totals = [sum(row['medianMs'][i] for row in rows) for i in range(3)]
    print(json.dumps(dict(lanes=('original', 'planner', 'rotation') if args.profiles else LANES, rounds=args.rounds, repeats=args.repeats, vm=sha,
                          sumOfMediansMs=totals, programs=rows), indent=2))


if __name__ == '__main__':
    main()
