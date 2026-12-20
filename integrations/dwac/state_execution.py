"""Run-local execution of RCL-generated state search plans for DWAC Verify 0.3."""
from contextlib import contextmanager
from functools import lru_cache
from itertools import product
import json
import operator
from pathlib import Path
import subprocess
from unittest.mock import patch

CLI = Path(__file__).resolve().parents[2] / 'scripts' / 'plan-state-execution.mjs'
COMPARE = {'==': operator.eq, '<': operator.lt, '>': operator.gt}
CUTS = (0, 1, 2, 3, -1, -2)
TERMS = ('x', 1, ('*', 'x', 'x'))


def _literal(x):
    return x if x >= 0 else ('-', 0, -x)


def _recognize(expr):
    # Exact structural grammar. Unrecognized expressions use the original evaluator.
    if not isinstance(expr, tuple) or len(expr) != 4 or expr[0] != 'if':
        return None
    _, guard, update, otherwise = expr
    if not isinstance(guard, tuple) or len(guard) != 3 or guard[0] not in COMPARE or guard[1] != 'x':
        return None
    for cut in CUTS:
        if guard[2] == _literal(cut):
            break
    else:
        return None
    for term, value in enumerate(TERMS):
        if update == ('+', 's', value):
            break
    else:
        return None
    if otherwise not in (0, 's'):
        return None
    return (guard[0], cut), term, int(otherwise == 's')


def compile_schedule(states, independent=1, available=1):
    expressions = tuple(states.update_space())
    groups, rows = {}, []
    for i, expr in enumerate(expressions):
        match = _recognize(expr)
        if match:
            key, term, carry = match
            rows.append([i, groups.setdefault(key, len(groups)), term, carry])
    request = dict(columns=len(expressions), rows=rows, independent=independent, available=available)
    proc = subprocess.run(['node', str(CLI)], input=json.dumps(request), text=True,
                          capture_output=True, timeout=60, check=True)
    plan = json.loads(proc.stdout)
    _validate(expressions, plan)
    if not 1 <= plan['workers'] <= min(available, independent):
        raise ValueError('worker limit')
    return plan


def _validate(expressions, plan):
    used = set()
    for batch in plan['batches']:
        if len(batch) != 6:
            raise ValueError('expected six outputs')
        for lane, index in enumerate(batch):
            if type(index) is not int or index in used or not 0 <= index < len(expressions):
                raise ValueError('ambiguous column')
            used.add(index)
            match = _recognize(expressions[index])
            if lane == 0 and match:
                predicate = match[0]
            if not match or match != (predicate, lane // 2, lane % 2):
                raise ValueError('mismatched recurrence')
    return used


def _fused(inputs, predicate):
    # Hold is the prefix total. Reset is that same total less its value
    # at the last false guard. All accumulators restart on every input.
    compare, cut = COMPARE[predicate[0]], predicate[1]
    out = [[] for _ in range(6)]
    for xs in inputs:
        total = count = squares = mark = count_mark = square_mark = 0
        for x in xs:
            if compare(x, cut):
                total += x
                count += 1
                squares += x * x
            else:
                mark, count_mark, square_mark = total, count, squares
            out[0].append(total - mark)
            out[1].append(total)
            out[2].append(count - count_mark)
            out[3].append(count)
            out[4].append(squares - square_mark)
            out[5].append(squares)
    return tuple(map(tuple, out))


def _columns(states, inputs, expressions, batches, moved):
    output = [None] * len(expressions)
    pairs = tuple((xs, ()) for xs in inputs)
    for i, expr in enumerate(expressions):
        if i not in moved:
            output[i] = states.state_column(expr, pairs)
    for batch in batches:
        key = _recognize(expressions[batch[0]])[0]
        for i, column in zip(batch, _fused(inputs, key), strict=True):
            output[i] = column
    return output


class _Index:
    """One bit per distinct column in original first-match order."""
    def __init__(self, expressions, columns, inputs):
        self.generated = len(expressions)
        self.first = {}
        for expr, col in zip(expressions, columns, strict=True):
            self.first.setdefault(col, expr)
        self.columns = list(self.first)
        self.xs = tuple(x for xs in inputs for x in xs)
        self.lookup = []
        for values in zip(*self.columns, strict=True):
            masks = {}
            for j, value in enumerate(values):
                masks[value] = masks.get(value, 0) | (1 << j)
            self.lookup.append(masks)
        self.parts = []
        for op, cut in product(('==', '>', '<'), CUTS):
            yes, no = [], []
            for i, x in enumerate(self.xs):
                (yes if COMPARE[op](x, cut) else no).append(i)
            if yes and no:
                self.parts.append(((op, 'x', _literal(cut)), yes, no))

    def query(self, target):
        size = len(self.columns)
        tested = 0

        def result(states, read):
            stats = dict(generated=self.generated, distinct=size, tested=tested)
            return dict(states=states, read=read, search=stats)

        if target in self.first:
            tested = self.columns.index(target) + 1
            return result([self.first[target]], 'u')
        tested = size
        matches = [mask.get(y, 0) for mask, y in zip(self.lookup, target, strict=True)]

        def earliest(indices):
            candidates = (1 << size) - 1
            for i in indices:
                candidates &= matches[i]
                if not candidates:
                    return None
            return self.first[self.columns[(candidates & -candidates).bit_length() - 1]]

        branch = None
        for test, yes, no in self.parts:
            left, right = earliest(yes), earliest(no)
            tested += 2 * size
            for value, rest, flip in ((left, no, False), (right, yes, True)):
                if value is None:
                    continue
                for arg in (0, 'x'):
                    if all(target[i] == (0 if arg == 0 else self.xs[i]) for i in rest):
                        arms = (arg, 'u') if flip else ('u', arg)
                        return result([value], ('if', test, *arms))
            if branch is None and left is not None and right is not None:
                branch = ([left, right], ('if', test, 'u', 'v'))

        # A missing complement at any position rejects the entire join.
        pivot = min(range(len(matches)), key=lambda i: len(self.lookup[i]))
        allowed = self.lookup[pivot]
        for op in ('-', '+'):
            for col, expr in self.first.items():
                tested += 1
                a, b = col[pivot], target[pivot]
                if (a - b if op == '-' else b - a) not in allowed:
                    continue
                other = tuple(map(operator.sub, col, target)) if op == '-' else tuple(map(operator.sub, target, col))
                if other in self.first:
                    return result([expr, self.first[other]], (op, 'u', 'v'))
        if branch is not None:
            return result(*branch)
        raise ValueError('当前更新规则和读出方式无法同时解释这些样例')


@contextmanager
def execute(pipeline, plan, audit=False):
    """Dedicated driver only. The checked schedule is independent of target labels."""
    st = pipeline.st
    expressions = tuple(st.update_space())
    moved = _validate(expressions, plan)
    original = st.search
    stats = dict(searches=0, builds=0, auditedColumns=0)
    pool = pipeline.ThreadPoolExecutor

    def workers(max_workers):
        return pool(max_workers=min(max_workers, plan['workers']))

    @lru_cache(maxsize=16)
    def table(inputs):
        stats['builds'] += 1
        cols = _columns(st, inputs, expressions, plan['batches'], moved)
        if audit:
            for expr, col in zip(expressions, cols, strict=True):
                if col != st.state_column(expr, tuple((xs, ()) for xs in inputs)):
                    raise ValueError('column disagreement')
                stats['auditedColumns'] += 1
        return _Index(expressions, cols, inputs)

    def search(pairs):
        if not plan['indexed'] or not pairs or not all(
            type(x) is tuple and type(y) is tuple and x and len(x) == len(y)
            and all(type(v) is int for v in x + y) for x, y in pairs
        ):
            return original(pairs)
        stats['searches'] += 1
        index = table(tuple(x for x, _ in pairs))
        return index.query(tuple(v for _, ys in pairs for v in ys))

    with patch.object(st, 'search', search), patch.object(pipeline, 'ThreadPoolExecutor', workers):
        try:
            yield stats
        finally:
            table.cache_clear()
