"""Learn from Compass edits, then execute checked data-only rules in Discovery."""
from contextlib import contextmanager, ExitStack
from functools import lru_cache
from itertools import product
import json
from pathlib import Path
import subprocess
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
JS = """
import fs from 'node:fs';
import { learnRepairRules } from './src/repair-rules.mjs';
const [seed,pool] = JSON.parse(fs.readFileSync(0,'utf8'));
console.log(JSON.stringify(learnRepairRules(seed,pool)));
"""


def learn(driver):
    def observations(xs):
        first = next(i for i, v in enumerate(xs) if v)
        rows = []
        for _, spec in driver.cp.NUM:
            history, _ = driver.solve([(xs, spec(xs))], 0)
            for r in history['steps']:
                rows.append([r['index'], first, r['expected'], r['predicted'], r['pivot'], 1,
                             r['lag'], r['weight']])
        return rows

    seed = observations(driver.cp.TRAIN[0])
    pool = []
    for x in ((0,1,0,0,0,0,0,0), (0,2,0,0,0,0,0,0), (0,-3,2,1,-2,3,-1,0)):
        pool.extend(observations(x))
    result = subprocess.run(['node', '--input-type=module', '-e', JS], input=json.dumps([seed, pool]),
                            capture_output=True, text=True, timeout=30, cwd=ROOT, check=True)
    return json.loads(result.stdout)


def _term(rule, row):
    op, a, b, d = rule
    x, y = row[a], row[b]
    return (x if op == 0 else x+y if op == 1 else x-y if op == 2 else x*y), row[d]


def _matches(rule, row, label):
    n, d = _term(rule, row)
    return d != 0 and n == row[label] * d


def restore(bank):
    """Check the witness history and the two final identities independently."""
    if not isinstance(bank, dict) or bank.get('format') != 'rcl.repair-rules.v1':
        raise ValueError('format')
    seed, pool = bank['seed'], bank['pool']
    for rows in (seed, pool):
        if type(rows) is not list or not 1 <= len(rows) <= 64:
            raise ValueError('row budget')
        for row in rows:
            if (type(row) is not list or len(row) != 8 or row[5] != 1 or not row[4]
                    or any(type(x) is not int or abs(x) > 1000000 for x in row)
                    or not row[0] >= row[1] >= 0):
                raise ValueError('invalid row')
    rules = []
    for name, label in [('position', 6), ('weight', 7)]:
        log = bank[name]
        if type(log) is not list or not 2 <= len(log) <= 26 or len(log) % 2:
            raise ValueError('invalid log')
        retained = list(seed)
        for i in range(0, len(log), 2):
            rule, fail = log[i:i+2]
            if (type(rule) is not list or len(rule) != 4 or type(fail) is not int
                    or any(type(x) is not int or not 0 <= x <= cap for x, cap in zip(rule, (3,4,4,5)))):
                raise ValueError('invalid rule')
            if not all(_matches(rule, row, label) for row in retained):
                raise ValueError('lost witness')
            actual = next((k for k, row in enumerate(pool) if not _matches(rule, row, label)), -1)
            if fail != actual or (fail < 0) != (i == len(log)-2):
                raise ValueError('invalid counterexample')
            if fail >= 0:
                retained.append(pool[fail])
        if rule[3] not in (4, 5):
            raise ValueError('possibly zero denominator')
        rules.append(tuple(rule))
    # Cross-multiplied differences have individual degree <= 3. Four distinct
    # coordinates per variable suffice by repeated univariate interpolation.
    for features in product((-2, -1, 1, 2), repeat=5):
        t, first, y, prior, pivot = features
        row = features + (1,)
        j, d = _term(rules[0], row)
        v, q = _term(rules[1], row)
        if j != (t-first)*d or pivot*v != (y-prior)*q:
            raise ValueError('unverified integer identity')
    return tuple(rules)


@lru_cache(maxsize=128)
def _taps(coeff):
    return tuple((i, v) for i, v in enumerate(coeff[1:]) if v)


def sparse_scan(coeff, xs):
    taps = _taps(tuple(coeff))
    a = 0
    out = []
    for t in range(len(xs)):
        a *= coeff[0]
        for j, w in taps:
            if j > t:
                break
            a += xs[t-j] * w
        out.append(a)
    return tuple(out)


def solver(driver, rules):
    def solve(pairs, a):
        taps, trail, span = [], [], 0
        for row, (x, y) in enumerate(pairs):
            first = next((i for i, v in enumerate(x) if v), len(x))
            if any(y[:first]):
                return None, 'NONCAUSAL_OR_OFFSET'
            for t in range(first, len(x)):
                prediction = a*y[t-1] if t else 0
                for lag, value in taps:
                    if lag > t:
                        break
                    prediction += value*x[t-lag]
                if prediction == y[t]:
                    continue
                features = (t, first, y[t], prediction, x[first], 1)
                j, d = _term(rules[0], features)
                lag, remainder = divmod(j, d)
                if remainder or lag < span:
                    return None, 'CONTRADICTION'
                v, q = _term(rules[1], features)
                weight, remainder = divmod(v, q)
                if remainder:
                    return None, 'FRACTIONAL'
                taps.append((lag, weight))
                trail.append(dict(row=row, index=t, lag=lag, predicted=prediction, expected=y[t],
                                  residual=y[t]-prediction, pivot=x[first], weight=weight))
            span = max(span, len(x)-first)
        if not taps:
            return None, 'EMPTY'
        h = [0] * (taps[-1][0]+1)
        for lag, weight in taps:
            h[lag] = weight
        c = (a, *h)
        if any(driver.mem.scan(c, x) != y for x, y in pairs):
            return None, 'REPLAY'
        return dict(coeff=c, steps=trail, observed=span, depth=len(h)-1, taps=taps, feedback=a), None
    return solve


@contextmanager
def activate(driver, rules, *, repairs=True, sparse=True):
    """For the single-process Discovery benchmark only. Pass rules returned by restore."""
    with ExitStack() as stack:
        if repairs:
            stack.enter_context(patch.object(driver, 'solve', solver(driver, rules)))
        if sparse:
            stack.enter_context(patch.object(driver.mem, 'scan', sparse_scan))
        yield
