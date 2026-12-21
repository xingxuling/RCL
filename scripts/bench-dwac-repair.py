"""Two-process, data-only rule transfer. Use a trusted DWAC Verify 0.3 workspace."""
import argparse
from contextlib import nullcontext
import hashlib
import json
from pathlib import Path
import random
import statistics
import sys
import time
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from integrations.dwac.repair_rules import learn, restore, activate


def timer(fn):
    start = time.perf_counter_ns()
    value = fn()
    return (time.perf_counter_ns() - start) / 1e6, value


def compare(left, right, rounds):
    expected = left()
    samples = []
    for n in range(-1, rounds):
        pair = [0, 0]
        for i in ((0, 1) if n % 2 else (1, 0)):
            pair[i], actual = timer((left, right)[i])
            if actual != expected:
                raise ValueError('trial drift')
        if n >= 0:
            samples.append(pair)
    a, b = map(statistics.median, zip(*samples))
    return dict(ms=[a, b], ratio=a/b, paired=statistics.median(x/y for x,y in samples),
                wins=sum(x > y for x,y in samples), samples=samples)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('workspace', type=Path)
    mode = cli.add_mutually_exclusive_group(required=True)
    mode.add_argument('--learn', type=Path)
    mode.add_argument('--reuse', type=Path)
    cli.add_argument('--seed', type=int, default=707)
    cli.add_argument('--rounds', type=int, default=8)
    args = cli.parse_args()
    root = args.workspace.resolve(strict=True)
    path = (args.learn or args.reuse).resolve()
    if not 6 <= args.rounds <= 100 or args.rounds % 2 or not 0 <= args.seed < 1000000:
        cli.error('seed or even round count')
    sums = (root/'SHA256SUMS').read_text(encoding='utf-8-sig').splitlines()
    for name in ('native/compiler.rbc', 'native/rclc.exe', 'native/rclvm.exe'):
        if hashlib.sha256((root/name).read_bytes()).hexdigest() + '  ' + name not in sums:
            raise ValueError('unexpected toolchain')
    sys.path.insert(0, str(root))
    import discovery as d
    if Path(d.__file__).resolve() != root/'discovery.py':
        raise ValueError('unexpected driver')
    if args.learn:
        ms, bank = timer(lambda: learn(d))
        restore(bank)
        with path.open('x', encoding='utf8') as f:
            json.dump(bank, f, indent=2)
        print(json.dumps(dict(learnMs=ms, position=bank['position'], weight=bank['weight'])))
        return
    if path.stat().st_size > 65536:
        raise ValueError('bank size')
    ms, rules = timer(lambda: restore(json.loads(path.read_bytes())))
    out = dict(seed=args.seed, restoreMs=ms, rules=rules)
    # Hold the driver's cached Compass baseline constant. Rebuild every
    # new target, including the native jobs and transfer, on every run.
    out['fixtureMs'], fixture = timer(d.frozen)
    out['fixtureRows'] = len(fixture['rows'])

    def report(use):
        d.approved.cache_clear()
        with activate(d, rules) if use else nullcontext():
            return d.approved(args.seed)

    def audit(use):
        replay = d.replay.__globals__['ArtifactRecipeReplayer']
        original, records = replay.replay, []

        def capture(*a, **kw):
            record = original(*a, **kw)
            records.append(record)
            return record
        with patch.object(replay, 'replay', capture):
            result = report(use)
        return result, records

    expected, records = audit(False)
    if not records or audit(True) != (expected, records):
        raise ValueError('report or trace drift')
    rows = expected['rows'][len(fixture['rows']):]
    out.update(records=len(records), held=sum(r['held'] for r in rows), transfer=expected['transfer']['hits'],
               native=sum(len(r['native']['inputs']) for r in rows), coeffs=[r['coeff'] for r in rows])
    out['report'] = compare(lambda: report(False), lambda: report(True), args.rounds)
    jobs = [(row['examples'], a) for row in rows for a in (0,1,-1)]
    inputs = []
    for i, (_, spec) in enumerate(d.trials(args.seed)):
        rng = random.Random(args.seed*100+100000+i)
        for n in range(1,65):
            for _ in range(2):
                x = tuple(rng.randint(-19,19) for _ in range(n))
                inputs.append((rows[i]['coeff'], x, spec(x)))

    def solve(repairs, sparse):
        with activate(d, rules, repairs=repairs, sparse=sparse):
            return [d.solve(pairs, feedback) for pairs, feedback in jobs]

    def scan(use):
        with activate(d, rules, repairs=False, sparse=use):
            return [d.mem.scan(c, x) for c, x, _ in inputs]

    if scan(True) != [y for _, _, y in inputs]:
        raise ValueError('independent spec drift')
    for label, flags in [('repairOnly', (True, False)), ('sparseOnly', (False, True)), ('both', (True, True))]:
        out[label] = compare(lambda: solve(False, False), lambda: solve(*flags), 16)
    out['scan'] = compare(lambda: scan(False), lambda: scan(True), 16)
    print(json.dumps(out, indent=2))


if __name__ == '__main__':
    main()
