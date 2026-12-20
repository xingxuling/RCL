"""Run trusted DWAC Verify 0.3 in a dedicated process, with its stock native toolchain."""
import argparse
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import statistics
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from integrations.dwac.tune_pipeline import _audit, _measure, _plan, tune
from integrations.dwac.trace_layout import activate, learn
from integrations.dwac.goal_synthesis import (
    activate as predict_joint, compile_goals, compile_graphs, prefix_objectives, target_generation,
)
from integrations.dwac.state_execution import compile_schedule, execute


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('workspace', type=Path)
    cli.add_argument('task', choices=['states', 'graph10'])
    cli.add_argument('--seed', type=int, required=True)
    cli.add_argument('--calibration', type=Path, help='Reuse a prior trusted tuner report')
    trace = cli.add_mutually_exclusive_group()
    trace.add_argument('--learn-traces', action='store_true', help='compare trace synthesis with the selected base plan')
    trace.add_argument('--layouts', type=Path, help='use a saved trace catalog JSON array')
    cli.add_argument('--state-execution', action='store_true', help='compare state search with the same fixed baseline')
    cli.add_argument('--goal-synthesis', choices=['targets', 'predictions'],
                     help='compare one synthesized side of Graph10 with state execution on both sides')
    cli.add_argument('--worker-budget', type=int, default=min(64, os.cpu_count() or 1))
    cli.add_argument('--rounds', type=int, default=12)
    args = cli.parse_args()
    if args.rounds < 6 or args.rounds % 2:
        cli.error('use at least six paired rounds, in even multiples')
    if args.state_execution and args.learn_traces:
        cli.error('use a frozen layout or no layout when comparing search plans')
    if args.goal_synthesis and (args.task != 'graph10' or not args.state_execution):
        cli.error('goal synthesis requires graph10 and --state-execution')
    root = args.workspace.resolve(strict=True)
    prior = json.loads(args.calibration.read_bytes()) if args.calibration else None
    catalog = json.loads(args.layouts.read_bytes()) if args.layouts else None
    sums = (root / 'SHA256SUMS').read_text(encoding='utf-8-sig').splitlines()
    for name in ['native/compiler.rbc', 'native/rclc.exe', 'native/rclvm.exe']:
        if hashlib.sha256((root / name).read_bytes()).hexdigest() + '  ' + name not in sums:
            raise ValueError('unexpected toolchain: ' + name)
    sys.path.insert(0, str(root))
    import pipeline as driver
    if Path(driver.__file__).resolve() != root / 'pipeline.py':
        raise ValueError('unexpected driver')

    def run():
        return driver.run(args.task, args.seed)

    start = time.perf_counter_ns()
    if prior is None:
        prior = tune(driver, run)
    elif _plan(prior['input']) != prior['choice']:
        raise ValueError('inconsistent calibration')
    selected = prior['choice']['selected']
    if args.learn_traces:
        catalog = learn(driver, run, selected)
    if catalog is not None and (not isinstance(catalog, list) or len(catalog) > 32):
        raise ValueError('invalid catalog')
    base = selected if args.state_execution or catalog is not None else []
    schedule, schedule_ms = None, None
    if args.state_execution:
        jobs = len(driver.g.tasks) if args.task == 'graph10' else sum(1 for _ in driver.st.suite(args.seed))
        tick = time.perf_counter_ns()
        schedule = compile_schedule(driver.st, jobs, args.worker_budget)
        schedule_ms = (time.perf_counter_ns() - tick) / 1e6

    proof, synthesis_ms = None, None
    if args.goal_synthesis:
        tick = time.perf_counter_ns()
        if args.goal_synthesis == 'targets':
            joint, proof = compile_goals(prefix_objectives())
        else:
            compiled = compile_graphs(driver.g, [r['graph'] for r in driver.w.read('graph10')['rows']])
            proof = compiled[2]
        synthesis_ms = (time.perf_counter_ns() - tick) / 1e6

    def goals(lane, audit=False):
        if not lane or not args.goal_synthesis:
            return nullcontext()
        if args.goal_synthesis == 'targets':
            return target_generation(driver, driver.w.spec10, joint, audit)
        return predict_joint(driver, compiled)

    def layout(lane):
        return activate(driver, catalog) if catalog and (lane or args.state_execution) else nullcontext()

    with layout(0), (execute(driver, schedule) if args.goal_synthesis else nullcontext()):
        expected, records = _audit(driver, run, base)
    with layout(1), (execute(driver, schedule, audit=True) if schedule else nullcontext()) as stats, goals(1, True) as checks:
        actual, observed = _audit(driver, run, selected)
    if not records or expected != actual or records != observed:
        raise ValueError('validation failed on target workload')
    prepare_ms = (time.perf_counter_ns() - start) / 1e6
    pairs = []
    for i in range(args.rounds):
        pair = [0, 0]
        for lane in ([0, 1] if i % 2 == 0 else [1, 0]):
            tick = time.perf_counter_ns()
            with layout(lane), (execute(driver, schedule) if (lane or args.goal_synthesis) and schedule else nullcontext()), goals(lane):
                _, report = _measure(driver, run, selected if lane else base)
            elapsed = time.perf_counter_ns() - tick
            if report != expected:
                raise ValueError('timed report differs')
            pair[lane] = elapsed / 1e6
        pairs.append(pair)
    a, b = map(statistics.median, zip(*pairs))
    print(json.dumps(dict(baseline=base, catalog=catalog, task=args.task, seed=args.seed,
                          synthesis=args.goal_synthesis, synthesisMs=synthesis_ms, proof=proof, goalAudit=checks,
                          traceCount=len(records), prepareMs=prepare_ms, schedule=schedule,
                          scheduleMs=schedule_ms, columnAudit=stats,
                          pairsMs=pairs, medianMs=[a, b], ratio=a / b, wins=sum(x > y for x, y in pairs),
                          input=prior['input'], choice=prior['choice']), indent=2))


if __name__ == '__main__':
    main()
