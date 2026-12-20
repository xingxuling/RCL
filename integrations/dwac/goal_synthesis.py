"""Opt-in output-only execution for immutable DWAC Verify 0.3 Graph10 models."""
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
DRIVER = """
import {synthesizeGoals,verifyGoalPlan} from './src/goal-synthesis.mjs';
import fs from 'node:fs';
const goals = JSON.parse(fs.readFileSync(0,'utf8'));
const plan = synthesizeGoals(goals);
verifyGoalPlan(goals, plan);
console.log(JSON.stringify(plan));
"""


def moment(path, sign, outer):
    atom, order = 'x', 0
    for step in path:
        if step == 'sum':
            order += 1
        elif step in ('peak', 'low') and atom == 'x':
            atom = ('H' if step == 'peak' else 'L') + 'S' * order + 'x'
            order = 0
        elif step == 'segment' and atom.startswith('H'):
            # A zero-seeded maximum and all its cumulative sums are
            # nonnegative, nondecreasing. Resets can only skip leading zeros.
            order += 1
        else:
            raise ValueError('unsupported scan')
    return [sign, atom, order + outer]


def objective(graph):
    left, right, op, post = graph
    if op not in ('+', '-') or type(post) is not bool:
        raise ValueError('unsupported join')
    return [moment(left, 1, int(post)), moment(right, 1 if op == '+' else -1, int(post))]


def _lower(nodes, outputs):
    """Generate one integer loop. Interpolate only internal names and fixed operators."""
    init, steps = [], []
    names = ['x']
    for i, (op, *args) in enumerate(nodes, 1):
        if op not in ('+', '-', 'H', 'L', 'S') or len(args) != (2 if op in ('+', '-') else 1):
            raise ValueError('operator')
        if not all(type(n) is int and 0 <= n < i for n in args):
            raise ValueError('dependency')
        dst, src = f'v{i}', names[args[0]]
        names.append(dst)
        if op in ('+', '-'):
            steps.append(f'{dst} = {src} {op} {names[args[1]]}')
        else:
            init.append(f'{dst} = 0')
            if op == 'S':
                steps.append(f'{dst} += {src}')
            else:
                cmp = '>' if op == 'H' else '<'
                steps.append(f'if {src} {cmp} {dst}: {dst} = {src}')
    if not outputs or not all(type(n) is int and 0 <= n < len(names) for n in outputs):
        raise ValueError('readout')
    for j, n in enumerate(outputs):
        init.append(f'o{j} = []')
        steps.append(f'o{j}.append({names[n]})')
    result = ', '.join(f'tuple(o{j})' for j in range(len(outputs)))
    code = ['def run(xs):', *('    ' + s for s in init), '    for x in xs:',
            *('        ' + s for s in steps), f'    return ({result},)']
    namespace = {'__builtins__': {'tuple': tuple}}
    exec(compile('\n'.join(code), '<checked-goal-dag>', 'exec'), namespace)
    return namespace['run']


def signature(model):
    return tuple(model['states']), model['read']


def compile_goals(goals):
    """Compile a joint evaluator without input samples or expected values."""
    proc = subprocess.run(['node', '--input-type=module', '-e', DRIVER], cwd=ROOT,
                          input=json.dumps(goals), text=True, check=True, capture_output=True, timeout=30)
    plan = json.loads(proc.stdout)
    return _lower(plan['nodes'], plan['outputs']), dict(goals=goals, plan=plan)


def compile_graphs(g, graphs):
    goals = [objective(graph) for graph in graphs]
    run, evidence = compile_goals(goals)
    indices = {signature(g.ir(graph)): i for i, graph in enumerate(graphs)}
    return run, indices, evidence


@contextmanager
def activate(pipeline, compiled):
    """Dedicated process only. Full traces, fitting and independent spec checks stay intact."""
    if pipeline.tasks is not pipeline.g.tasks or pipeline.evaluate is not pipeline.g.evaluate:
        raise ValueError('expected stock Graph10 tasks and predictions')
    run, indices, _ = compiled
    cache = {}
    original = pipeline.evaluate
    stats = dict(batches=0, reused=0, fallback=0)

    def dispatch(model, xs):
        try:
            i = indices.get(signature(model))
        except TypeError:
            i = None
        if i is None or type(xs) is not tuple or len(xs) > 64:
            stats['fallback'] += 1
            return original(model, xs)
        key = id(xs)
        if key in cache:
            stats['reused'] += 1
            return cache[key][1][i]
        if len(cache) >= 512 or any(type(x) is not int for x in xs):
            stats['fallback'] += 1
            return original(model, xs)
        result = run(xs)
        cache[key] = (xs, result)
        stats['batches'] += 1
        return result[i]

    with patch.object(pipeline, 'evaluate', dispatch):
        yield stats

def prefix_objectives():
    """Independent statement of spec10's records, exposure, balance, volatility, excursions."""
    return [
        [[1, 'Hx', 1], [1, 'Lx', 0]],
        [[1, 'Hx', 1], [-1, 'Lx', 1]],
        [[1, 'HSx', 0], [-1, 'LSx', 0]],
        [[1, 'HSx', 1], [-1, 'LSx', 1]],
        [[1, 'HSSx', 1], [-1, 'LSSx', 1]],
    ]


@contextmanager
def target_generation(pipeline, spec, run, audit=False):
    """Benchmark the target side only. Never combine with optimized predictions."""
    expected = [spec.records, spec.exposure, spec.balance_width, spec.volatility, spec.excursions]
    if [fn for _, fn in pipeline.tasks] != expected or pipeline.evaluate is not pipeline.g.evaluate:
        raise ValueError('expected stock Graph10 predictions and spec10')
    cache = {}
    stats = dict(calls=0, checked=0)

    def bind(i, fn):
        def generate(xs):
            if type(xs) is not tuple or len(xs) > 64:
                return fn(xs)
            key = id(xs)
            if key not in cache:
                if len(cache) >= 512 or any(type(v) is not int for v in xs):
                    return fn(xs)
                cache[key] = (xs, run(xs))
            value = cache[key][1][i]
            stats['calls'] += 1
            if audit:
                if value != fn(xs):
                    raise ValueError('spec10 mismatch')
                stats['checked'] += 1
            return value
        return generate

    tasks = [(label, bind(i, fn)) for i, (label, fn) in enumerate(pipeline.tasks)]
    with patch.object(pipeline, 'tasks', tasks):
        yield stats
