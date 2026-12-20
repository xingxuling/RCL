import unittest
from types import SimpleNamespace

from integrations.dwac.operator_induction import bind_predictions, canonical, lower


class OperatorAdapter(unittest.TestCase):
    def test_max_equivalence_is_specific(self):
        a = ('if', ('>', 'x', 's'), 'x', 's')
        b = ('if', ('>', 's', 'x'), 's', 'x')
        self.assertEqual(canonical(a), canonical(b))
        self.assertNotEqual(canonical(a), canonical(('if', ('>', 'x', 's'), 's', 'x')))

    def test_unknown_chains_and_non_integer_inputs_fall_back(self):
        cascade = SimpleNamespace(rules={'sum': ('+', 's', 'x')}, apply=lambda *args: 'old')
        rows = [dict(chain=('sum',))]
        fn = bind_predictions(cascade, rows, [(('+', 's', 'x'),)], [lambda xs: 'new'])
        self.assertEqual(fn(('sum',), (3,)), 'new')
        self.assertEqual(fn(('sum',), (True,)), 'old')
        self.assertEqual(fn(('sum',), [3]), 'old')
        self.assertEqual(fn(('sum', 'sum'), (3,)), 'old')
        with self.assertRaises(ValueError):
            bind_predictions(cascade, rows, [(('-', 's', 'x'),)], [tuple])

    def test_reject_incomplete_layout_before_compilation(self):
        for cuts in [[], [0], [0, 1], [True]]:
            with self.assertRaises(ValueError):
                lower(None, [('+', 's', 'x')], cuts)
