from copy import deepcopy
from itertools import product
from types import SimpleNamespace
import unittest

from integrations.dwac.repair_rules import activate, restore, solver, sparse_scan


BANK = dict(format='rcl.repair-rules.v1',
            seed=[[1,0,1,0,1,1,1,1]], pool=[[2,1,-3,1,2,1,1,-2]],
            position=[[0,0,0,5],0,[2,0,1,5],-1],
            weight=[[0,2,0,5],0,[2,2,3,4],-1])


class RepairTransfer(unittest.TestCase):
    def test_do_not_admit_a_rule_that_only_fits_the_samples(self):
        weak = deepcopy(BANK)
        weak['pool'] = weak['seed']
        weak['position'] = [[0,0,0,5],-1]
        weak['weight'] = [[0,2,0,5],-1]
        with self.assertRaisesRegex(ValueError, 'identity'):
            restore(weak)
        for wrong in [None, True, 3, -1]:
            altered = deepcopy(BANK)
            altered['weight'][1] = wrong
            with self.assertRaises(ValueError):
                restore(altered)

    def test_restore_scope_and_diagnostics(self):
        driver = SimpleNamespace(solve=None, mem=SimpleNamespace(scan=None))
        with activate(driver, restore(BANK)):
            for xs, ys, reason in [
                ((0,1), (1,0), 'NONCAUSAL_OR_OFFSET'),
                ((2,), (1,), 'FRACTIONAL'),
                ((1,), (0,), 'EMPTY'),
            ]:
                self.assertEqual(driver.solve([(xs,ys)], 0), (None, reason))
            self.assertEqual(driver.solve([((1,), (2,)), ((2,), (3,))], 0), (None, 'CONTRADICTION'))
        self.assertIsNone(driver.solve)
        self.assertIsNone(driver.mem.scan)

    def test_sparse_signed_offsets_with_feedback(self):
        driver = SimpleNamespace(mem=SimpleNamespace(scan=sparse_scan))
        repair = solver(driver, restore(BANK))
        for a, k, gain in product((0, 1, -1), (1, 4, 9), (-3, 2)):
            h = (a, 2, *((0,)*(k-1)), gain)
            xs = (0, 0, -2, 5, 1, -3, 4, 0, 6, 1, 0, 2, 3)
            ys = []
            for i, x in enumerate(xs):
                ys.append((a*ys[-1] if ys else 0) + 2*x + (gain*xs[i-k] if i >= k else 0))
            self.assertEqual(sparse_scan(h,xs), tuple(ys))
            pairs = [(xs[:6], tuple(ys[:6])), (xs, tuple(ys))]
            model, reason = repair(pairs,a)
            self.assertIsNone(reason)
            self.assertEqual(model['coeff'], h)
