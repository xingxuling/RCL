"""Learn a #283 bank without a supplied challenge set. Use an isolated trusted DWAC workspace."""
import argparse
import itertools
import json
from pathlib import Path
import random
import statistics
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from integrations.dwac.repair_rules import restore, _matches


def ask(task, **payload):
    result = subprocess.run(['node', 'scripts/active-challenge.mjs'], cwd=ROOT, text=True,
                            input=json.dumps(dict(task=task, **payload)), timeout=90, check=True,
                            capture_output=True)
    return json.loads(result.stdout)


def observations(driver, xs):
    first = next(i for i, v in enumerate(xs) if v)
    for task, (_, spec) in enumerate(driver.cp.NUM):
        model, why = driver.solve([(xs, spec(xs))], 0)
        if why == 'EMPTY':
            continue
        if not model:
            raise ValueError(why)
        for edit in model['steps']:
            yield task, [edit['index'], first, edit['expected'], edit['predicted'],
                         edit['pivot'], 1, edit['lag'], edit['weight']]


def stress(driver, result):
    rng = random.Random(4701)
    rules = restore(result['bank'])
    rows = []
    for i in range(256):
        x = (0,) * (i % 6) + (rng.choice((-9,-3,-1,1,3,9)),) + tuple(rng.randint(-9,9) for _ in range(12))
        rows.extend(row for _, row in observations(driver, x))
    checks = []
    for j, rule in enumerate(rules):
        if not all(_matches(rule, row, 6+j) for row in rows):
            raise ValueError('fresh repair mismatch')
        guard = result['boundaries'][j]
        if not guard:
            raise ValueError('missing empirical guard')
        inside = [r for r in rows if all(r[col] == value for col,value in guard['equal'])]
        prior = result['initial'][j]
        correct = sum(_matches(prior, r, 6+j) for r in rows)
        if not inside or not all(_matches(prior, r, 6+j) for r in inside):
            raise ValueError('guard regression')
        checks.append(dict(covered=len(inside), failedOutside=len(rows)-correct,
                           correctOutside=correct-len(inside)))
    return dict(rows=len(rows), guards=checks)


def circuits(scope):
    grid = ask('grid', alphabet=[0,1], width=5)
    if {tuple(x) for x in grid} != set(scope.BITS):
        raise ValueError('incomplete instrument range')
    tables = []
    for world in scope.SCOPE_WORLDS:
        for a,b,c,d,_ in itertools.permutations(range(5)):
            tables.append([int(x[a] and x[b] and (not x[c] or (world == 'bypass' and x[d]))) for x in grid])
    tables = sorted(set(tuple(t) for t in tables))
    cases = [[int(scope.observe(seed, world, bits)) for bits in grid]
             for seed in range(24) for world in scope.SCOPE_WORLDS]
    outcomes = ask('tables', tables=tables, cases=cases)
    fixed, active, skipping = [], [], []
    for truth, result in zip(cases, outcomes, strict=True):
        if result['prediction'] != truth:
            raise ValueError('instrument disagreement')
        active.append(len(result['log']))
        remaining = tables
        used = 0
        for i, bit in enumerate(truth):
            if len({t[i] for t in remaining}) > 1:
                used += 1
            remaining = [t for t in remaining if t[i] == bit]
            if len(remaining) == 1:
                fixed.append(i+1)
                skipping.append(used)
                break
    return dict(tables=len(tables), cases=len(cases), distinct=len(set(map(tuple,cases))),
                active=active, fixed=fixed, skipping=skipping,
                median=[statistics.median(x) for x in (fixed, skipping, active)],
                queries=outcomes[0]['log'])


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('workspace', type=Path)
    cli.add_argument('--bank', type=Path, required=True)
    args = cli.parse_args()
    root = args.workspace.resolve(strict=True)
    path = args.bank.resolve()
    sys.path.insert(0, str(root))
    import discovery as d
    import oracle04 as scope
    if Path(d.__file__).resolve() != root/'discovery.py' or Path(scope.__file__).resolve() != root/'oracle04.py':
        raise ValueError('unexpected driver')
    start = time.perf_counter_ns()
    first = d.cp.TRAIN[0]
    seed = [r for _,r in observations(d, first)]
    signals = []
    rows, origin = [], []
    for word in ask('grid', alphabet=[-2,-1,0,1,2], width=3):
        xs = tuple(word) + (0,)*(len(first)-len(word))
        if not any(xs) or xs == first:
            continue
        signals.append(xs)
        for task, row in observations(d, xs):
            origin.append([task,xs])
            rows.append(row)
    decision = ask('challenge', seed=seed, rows=rows)
    result = decision['result']
    if result['action'] != 'learn' or decision['recheck'] != dict(action='reuse', checked=len(rows)):
        raise ValueError('unverified decision')
    bank = result.pop('bank')
    restore(bank)
    elapsed = (time.perf_counter_ns()-start)/1e6
    held = stress(d, dict(result,bank=bank))
    report = dict(signals=len(signals), rows=len(rows), witness=[origin[r['id']] for r in result['log']],
                  decision=decision, totalMs=elapsed, stress=held, circuits=circuits(scope))
    with path.open('x', encoding='utf8') as f:
        json.dump(bank, f, indent=2)
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
