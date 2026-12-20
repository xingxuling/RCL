"""Isolated DWAC Verify 0.3 Cascade benchmark. Requires a trusted local workspace."""
import argparse
import hashlib
from itertools import product
import json
from pathlib import Path
import random
import statistics
import sys
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from integrations.dwac.operator_induction import bind_predictions, calibrate, model, request


def timer(run):
    start = time.perf_counter_ns()
    value = run()
    return (time.perf_counter_ns() - start) / 1e6, value


def compare(old, new, expected, rounds):
    pairs = []
    for r in range(-1, rounds):
        times = [0, 0]
        for i in ((1, 0) if r % 2 else (0, 1)):
            times[i], value = timer((old, new)[i])
            if value != expected:
                raise ValueError('timed result changed')
        if r >= 0:
            pairs.append(times)
    a, b = map(statistics.median, zip(*pairs))
    return dict(baseMs=a, selectedMs=b, speed=a/b, wins=sum(x > y for x, y in pairs), pairsMs=pairs)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('workspace', type=Path)
    cli.add_argument('--seed', type=int, default=909)
    cli.add_argument('--rounds', type=int, default=8)
    args = cli.parse_args()
    if not 0 <= args.seed < 1000000 or not 6 <= args.rounds <= 100 or args.rounds % 2:
        cli.error('invalid seed or even round count')
    root = args.workspace.resolve(strict=True)
    sums = (root/'SHA256SUMS').read_text(encoding='utf-8-sig').splitlines()
    for name in ('native/compiler.rbc', 'native/rclc.exe', 'native/rclvm.exe'):
        if hashlib.sha256((root/name).read_bytes()).hexdigest() + '  ' + name not in sums:
            raise ValueError('unexpected toolchain')
    sys.path.insert(0, str(root))
    import transition as t
    import memspec
    import spec9
    import spec10
    c = t.c
    if Path(c.__file__).resolve() != root/'cascade.py':
        raise ValueError('unexpected Cascade')
    fixture = json.loads((root/'fixtures/graph10.json').read_text(encoding='utf8'))
    r = fixture['rows'][1]['native']
    probes = [[(x, f(x)) for x in r['inputs']] for f in (spec10.totals, memspec.streak)]
    probes.append([(x, [row[0] for row in trace]) for x, trace in zip(r['inputs'], r['traces'], strict=True)])
    train = [(1,2,-3,0,4,3,-2,1), (-2,1,0,3,-1,-4,1,2), (3,-1,2,-3,1,1,0,-1), (-1,2,-3,4,-1,2,3,4)]
    functions = [f for _, f in spec9.tasks] + [memspec.energy]
    goals = [[(x, f(x)) for x in train] for f in functions]
    out = dict(seed=args.seed)
    for label, expand in [('fixed', False), ('expanded', True)]:
        ms, space = timer(lambda: request(probes=probes, goals=goals, expand=expand))
        out[label] = dict(ms=ms, space=space)
    if out['fixed']['space']['rules'] != space['rules'][:space['seeds']]:
        raise ValueError('seed drift')
    rng = random.Random(771)
    calibration = [tuple(rng.randint(-8, 8) for _ in range(14)) for _ in range(96)]
    ms, (selected, bodies, audit) = timer(lambda: calibrate(t, space, functions, calibration))
    out.update(calibrationMs=ms, calibration=audit)
    rng = random.Random(args.seed)
    held = [x for n in range(6) for x in product((-2, 0, 2), repeat=n)]
    held += [tuple(rng.randint(-9, 9) for _ in range(20)) for _ in range(136)]
    if set(held).intersection(train + calibration + list(map(tuple, r['inputs']))):
        raise ValueError('overlapping inputs')
    expected = [[spec(x) for x in held] for spec in functions]
    out['native'] = []
    for i, (expressions, fn) in enumerate(zip(bodies, selected, strict=True)):
        if [fn(x) for x in held] != expected[i]:
            raise ValueError('held mismatch')
        batch = [held[25], held[-2], held[-1]]
        vm = c.st.mem.native(model(c, expressions), batch, c.st.render, c.flattened)
        for xs, flat in zip(batch, vm['outputs'], strict=True):
            if flat[len(expressions)::len(expressions)+1] != functions[i](xs):
                raise ValueError('native mismatch')
        out['native'].append({k: vm[k] for k in ('bytecodeHash', 'stateRoot', 'instructions')})
    out['checked'] = len(held) * len(functions)
    with t.install():
        def report():
            c.report.cache_clear()
            t.specialize.cache_clear()
            return c.report(args.seed)
        baseline = report()
        rows = baseline['rows']
        evaluate = bind_predictions(c, rows, bodies[:-1], selected[:-1])

        def full():
            with patch.object(c, 'apply', evaluate):
                return report()

        def observe(fn):
            cls = c.replay.__globals__['ArtifactRecipeReplayer']
            original, records = cls.replay, []

            def trace(*a, **kw):
                result = original(*a, **kw)
                records.append(result)
                return result
            with patch.object(cls, 'replay', trace):
                result = fn()
            if result != baseline or not records:
                raise ValueError('report mismatch')
            return records

        records = observe(report)
        if records != observe(full):
            raise ValueError('trace mismatch')
        out['records'] = len(records)
        out['hits'] = sum(row['hits'] for row in rows)
        out['transfer'] = baseline['transfer']['hits']
        out['report'] = compare(report, full, baseline, args.rounds)
        out['kernels'] = []
        for i, row in enumerate(rows):
            chain = row['chain']
            out['kernels'].append(compare(lambda: [c.apply(chain, x) for x in held],
                                          lambda: [selected[i](x) for x in held], expected[i], 16))
        def batch(stock):
            if stock:
                return [[c.apply(row['chain'], x) for x in held] for row in rows]
            return [[fn(x) for x in held] for fn in selected[:-1]]
        out['batch'] = compare(lambda: batch(True), lambda: batch(False), expected[:-1], 16)
        # Isolate the benefit of loop fusion from the source of the recurrences.
        models = [c.model(row['chain']) for row in rows]
        fused = [t.specialize(tuple(m['states']), m['read'], 'scalar') for m in models]
        out['fusedControl'] = compare(lambda: [[fn(x) for x in held] for fn in fused],
                                      lambda: batch(False), expected[:-1], 16)
        out['energy'] = compare(lambda: [memspec.energy(x) for x in held],
                                lambda: [selected[-1](x) for x in held], expected[-1], 16)
    print(json.dumps(out, indent=2))


if __name__ == '__main__':
    main()
