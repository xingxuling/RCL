"""Calibrate a trusted, deterministic DWAC Verify 0.3 pipeline in an isolated process."""
import cProfile
import hashlib
import json
from pathlib import Path
import random
import subprocess
import sys
import time
from unittest.mock import patch

from .pipeline_regions import install, regions

CLI = Path(__file__).resolve().parents[2] / 'scripts' / 'plan-pipeline.mjs'


def _plan(data):
    proc = subprocess.run(['node', str(CLI)], input=json.dumps(data), capture_output=True,
                          text=True, check=True, timeout=60)
    return json.loads(proc.stdout)


def _measure(pipeline, run, plan):
    start = time.perf_counter_ns()
    with install(pipeline, plan):
        result = run()
    return time.perf_counter_ns() - start, result


def _audit(pipeline, run, plan):
    # Observe the actual full replay records outside the timing window.
    engine = sys.modules[pipeline.replay.__module__]
    cls = engine.ArtifactRecipeReplayer
    original = cls.replay
    records = []

    def observe(*args, **kwargs):
        record = original(*args, **kwargs)
        records.append(record)
        return record

    with patch.object(cls, 'replay', observe):
        _, result = _measure(pipeline, run, plan)
    return result, records


def tune(pipeline, run, rounds=8):
    """run() must reset driver caches, join workers and return a stable JSON-compatible report."""
    if not 6 <= rounds <= 1000:
        raise ValueError('rounds outside policy budget')
    start = time.perf_counter_ns()
    profile = cProfile.Profile()
    expected = profile.runcall(run)
    stats = {s.code: s for s in profile.getstats()}
    facts = []
    for name, functions in regions(pipeline).items():
        hits = [stats[f.__code__] for f in functions if f.__code__ in stats]
        facts.append(dict(id=name, calls=sum(h.callcount for h in hits),
                          selfNs=int(sum(h.inlinetime for h in hits) * 1e9)))
    request = dict(totalNs=int(sum(s.inlinetime for s in stats.values()) * 1e9), regions=facts)
    proposals = _plan(request)
    baseline, records = _audit(pipeline, run, [])
    if not records or baseline != expected:
        raise ValueError('unstable baseline or missing traces')
    evidence = hashlib.sha256(json.dumps([baseline, [
        (r.recipe_id, r.trace.to_dict(), r.target_values, r.target_refs) for r in records
    ]], sort_keys=True, allow_nan=False).encode()).hexdigest()
    trials = []
    for plan in proposals['plans']:
        if plan:
            result, observed = _audit(pipeline, run, plan)
            if result != baseline or observed != records:
                raise ValueError('report or replay mismatch: ' + repr(plan))
        trials.append(dict(plan=plan, timesNs=[], evidence=evidence))
    rng = random.Random(314159)
    order = list(range(len(trials)))
    for i in range(rounds):
        if i % 2 == 0:
            rng.shuffle(order)
        else:
            order.reverse()
        for idx in order:
            trial = trials[idx]
            elapsed, result = _measure(pipeline, run, trial['plan'])
            if result != baseline:
                raise ValueError('timed report mismatch')
            trial['timesNs'].append(elapsed)
    request['measurement'] = dict(profile=proposals['profile'], trials=trials)
    choice = _plan(request)
    return dict(input=request, choice=choice, traceCount=len(records),
                tuningMs=(time.perf_counter_ns() - start) / 1e6)
