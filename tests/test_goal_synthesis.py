from itertools import product
from types import SimpleNamespace
import unittest

from integrations.dwac.goal_synthesis import (
    _lower, activate, compile_goals, moment, prefix_objectives, target_generation,
)


class GoalExecution(unittest.TestCase):
    def test_fused_against_materialized_prefixes(self):
        run, proof = compile_goals(prefix_objectives())
        self.assertEqual(len(proof['plan']['candidates']), 8)
        self.assertEqual(len(proof['plan']['nodes']), 16)

        def prefix(xs):
            return [xs[:i+1] for i in range(len(xs))]

        def total(xs):
            return tuple(map(sum, prefix(xs)))

        def width(xs):
            return tuple(max((0,) + p) - min((0,) + p) for p in prefix(xs))

        for xs in [(), (2**70, -2**72, 7), *product((-2, 0, 2), repeat=5)]:
            records = tuple(sum(max((0,) + q) for q in prefix(p)) + min((0,) + p) for p in prefix(xs))
            self.assertEqual(run(xs), (records, total(width(xs)), width(total(xs)),
                                       total(width(total(xs))), total(width(total(total(xs))))))

    def test_contract_and_dependencies(self):
        self.assertEqual(moment(['peak', 'segment'], 1, 0), [1, 'Hx', 1])
        for path in [['segment'], ['low', 'segment'], ['run'], ['peak', 'low']]:
            with self.assertRaises(ValueError):
                moment(path, 1, 0)
        for nodes in [[['S', 1]], [['S', -1]], [['S', True]], [['+', 0]], [['bad', 0]]]:
            with self.assertRaises(ValueError):
                _lower(nodes, [1])

    def test_scoped_dispatch(self):
        def fallback(m, x):
            return 'stock'
        g = SimpleNamespace(evaluate=fallback, tasks=[])
        p = SimpleNamespace(evaluate=fallback, g=g, tasks=g.tasks)
        model = dict(states=[], read='x')
        xs = (4, -5)
        compiled = (lambda x: (x,), {((), 'x'): 0}, {})
        with activate(p, compiled) as stats:
            self.assertEqual(p.evaluate(model, xs), xs)
            self.assertEqual(p.evaluate(model, xs), xs)
            self.assertEqual(p.evaluate(model, (True,)), 'stock')
            self.assertEqual(p.evaluate(dict(states=[], read='u'), xs), 'stock')
            self.assertEqual(stats, dict(batches=1, reused=1, fallback=2))
            spec = SimpleNamespace(records=None, exposure=None, balance_width=None, volatility=None, excursions=None)
            with self.assertRaises(ValueError), target_generation(p, spec, compiled[0]):
                pass
        self.assertIs(p.evaluate, fallback)
