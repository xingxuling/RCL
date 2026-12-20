"""Run trusted DWAC Verify 0.3 in a dedicated process, with its stock native toolchain."""
import argparse
import hashlib
import json
from pathlib import Path
import statistics
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from integrations.dwac.tune_pipeline import _audit, _measure, _plan, tune


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('workspace', type=Path)
    cli.add_argument('task', choices=['states', 'graph10'])
    cli.add_argument('--seed', type=int, required=True)
    cli.add_argument('--calibration', type=Path, help='Reuse a prior trusted tuner report')
    cli.add_argument('--rounds', type=int, default=12)
    args = cli.parse_args()
    if args.rounds < 6 or args.rounds % 2:
        cli.error('use at least six paired rounds, in even multiples')
    root = args.workspace.resolve(strict=True)
    prior = json.loads(args.calibration.read_bytes()) if args.calibration else None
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
    expected, records = _audit(driver, run, [])
    actual, observed = _audit(driver, run, selected)
    if not records or expected != actual or records != observed:
        raise ValueError('validation failed on target workload')
    prepare_ms = (time.perf_counter_ns() - start) / 1e6
    pairs = []
    for i in range(args.rounds):
        pair = [0, 0]
        for lane in ([0, 1] if i % 2 == 0 else [1, 0]):
            elapsed, report = _measure(driver, run, selected if lane else [])
            if report != expected:
                raise ValueError('timed report differs')
            pair[lane] = elapsed / 1e6
        pairs.append(pair)
    a, b = map(statistics.median, zip(*pairs))
    print(json.dumps(dict(task=args.task, seed=args.seed, traceCount=len(records), prepareMs=prepare_ms,
                          pairsMs=pairs, medianMs=[a, b], ratio=a / b, wins=sum(x > y for x, y in pairs),
                          input=prior['input'], choice=prior['choice']), indent=2))


if __name__ == '__main__':
    main()
