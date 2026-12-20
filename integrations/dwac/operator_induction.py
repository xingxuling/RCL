"""Rebuild learned operators with DWAC's checked integer loop and PMC lowerer."""
import json
from pathlib import Path
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]
DRIVER = """
import fs from 'node:fs';
import {induceOperatorSpace} from './src/operator-induction.mjs';
import {selectOperatorLayout} from './src/pipeline-planner.mjs';
const data = JSON.parse(fs.readFileSync(0,'utf8'));
const result = data.trials ? data.trials.map(selectOperatorLayout)
  : induceOperatorSpace(data.probes, data.goals, {expand:data.expand});
console.log(JSON.stringify(result));
"""


def request(**data):
    proc = subprocess.run(['node', '--input-type=module', '-e', DRIVER], cwd=ROOT,
                          input=json.dumps(data), capture_output=True, text=True, timeout=60)
    if proc.returncode:
        raise ValueError(proc.stderr[-1500:])
    return json.loads(proc.stdout)


def model(cascade, expressions):
    if not 1 <= len(expressions) <= len(cascade.names):
        raise ValueError('state budget')
    states = [cascade.bind(expr, cascade.names[i-1] if i else 'x') for i, expr in enumerate(expressions)]
    return dict(states=states, read=cascade.names[len(states)-1])


def lower(transition, expressions, cuts):
    if not cuts or cuts[-1] != len(expressions):
        raise ValueError('incomplete layout')
    stages, start = [], 0
    for end in cuts:
        if type(end) is not int or not start < end <= len(expressions):
            raise ValueError('invalid cut')
        m = model(transition.c, expressions[start:end])
        stages.append(transition.specialize(tuple(m['states']), m['read'], 'scalar'))
        start = end
    if len(stages) == 1:
        return stages[0]

    def run(xs):
        for stage in stages:
            xs = stage(xs)
        return xs
    return run


def calibrate(t, space, functions, inputs, rounds=8):
    """Only calibrated on separate rows. Feed measured and checked timings to RCL."""
    tables, options, bodies = [], [], []
    for answer, spec in zip(space['solutions'], functions, strict=True):
        if not answer or not answer['path']:
            raise ValueError('missing stateful solution')
        expressions = tuple(t.key(space['rules'][k]['body']) for k in answer['path'])
        bodies.append(expressions)
        compiled = [lower(t, expressions, cuts) for cuts in answer['layouts']]
        options.append(compiled)
        expected = [spec(x) for x in inputs]
        times = [[] for _ in compiled]
        for r in range(-1, rounds):
            for j in range(len(compiled)):
                i = (j + r) % len(compiled)
                fn = compiled[i]
                start = time.perf_counter_ns()
                values = [fn(x) for x in inputs]
                elapsed = time.perf_counter_ns() - start
                if values != expected:
                    raise ValueError('calibration mismatch')
                if r >= 0:
                    times[i].append(elapsed)
        tables.append(times)
    chosen = request(trials=tables)
    selected = [options[i][k] for i, k in enumerate(chosen)]
    return selected, bodies, dict(timesNs=tables, chosen=chosen)


def canonical(term):
    """The two tie directions of integer max have identical observable results."""
    if isinstance(term, tuple) and len(term) == 4 and term[0] == 'if':
        _, guard, a, b = term
        if guard == ('>', a, b) and {a, b} == {'s', 'x'}:
            return ('max', 's', 'x')
    return term


def bind_predictions(cascade, rows, bodies, selected):
    """Only redirect known chains with the same recurrence. Leave all target functions alone."""
    original = cascade.apply
    handlers = {}
    for row, exprs, run in zip(rows, bodies, selected, strict=True):
        chain = tuple(row['chain'])
        baseline = tuple(canonical(cascade.rules[k]) for k in chain)
        if baseline != tuple(map(canonical, exprs)):
            raise ValueError('unproved chain substitution')
        handlers[chain] = run

    def evaluate(chain, xs):
        fn = handlers.get(tuple(chain))
        if fn is None or type(xs) is not tuple or not all(type(x) is int for x in xs):
            return original(chain, xs)
        return fn(xs)
    return evaluate
