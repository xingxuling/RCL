"""Independent signed-integer and small search checks, no DWAC installation needed."""
from itertools import product
import sys
from pathlib import Path
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from integrations.dwac.state_execution import _fused, _Index, _validate, COMPARE, CUTS, TERMS


class StateExecutionTests(unittest.TestCase):
    def test_checkpoints_against_six_separate_recurrences(self):
        inputs = [xs for n in range(5) for xs in product((-3, 0, 1, 4), repeat=n)]
        for op, compare in COMPARE.items():
            for cut in CUTS:
                actual = _fused(inputs, (op, cut))
                for i, delta in enumerate((lambda x: x, lambda x: 1, lambda x: x * x)):
                    for carry in (0, 1):
                        ref = []
                        for xs in inputs:
                            s = 0
                            for x in xs:
                                s = s + delta(x) if compare(x, cut) else (s if carry else 0)
                                ref.append(s)
                        self.assertEqual(actual[2 * i + carry], tuple(ref))

    def test_lane_and_guard_validation(self):
        expressions = [('if', ('>', 'x', 1), ('+', 's', v), otherwise)
                       for v in TERMS for otherwise in (0, 's')]
        plan = {'batches': [list(range(6))]}
        self.assertEqual(_validate(expressions, plan), set(range(6)))
        with self.assertRaises(ValueError):
            _validate(expressions, {'batches': [[0, 1, 2, 4, 3, 5]]})
        expressions[-1] = ('if', ('>', 'x', 2), ('+', 's', TERMS[2]), 's')
        with self.assertRaises(ValueError):
            _validate(expressions, plan)

    def test_duplicate_priority_and_join_pruning(self):
        table = _Index(['a', 'alias', 'b'], [(9, 11), (9, 11), (2, 3)], [(4, 4)])
        self.assertEqual(table.query((9, 11)), dict(states=['a'], read='u',
                         search=dict(generated=3, distinct=2, tested=1)))
        self.assertEqual(table.query((7, 8))['states'], ['a', 'b'])
        self.assertEqual(table.query((11, 14))['read'], ('+', 'u', 'v'))
        with self.assertRaises(ValueError):
            table.query((7, 9))


if __name__ == '__main__':
    unittest.main()
