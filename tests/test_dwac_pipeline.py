"""Unit checks for the optional pipeline adapter. No external project required."""
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from integrations.dwac.pipeline_regions import _copy_fields, install


class PipelineTests(unittest.TestCase):
    def test_metadata_preserves_canonical_order_and_detaches_nested_values(self):
        copy = _copy_fields(lambda x: json.loads(json.dumps(x, sort_keys=True, allow_nan=False)))
        meta = dict(replayed_from_recipe_id='r', exact_operation_handlers_used=True)
        result = copy(meta)
        self.assertEqual(list(result), sorted(meta))
        self.assertIsNot(result, meta)
        nested = {'extra': [[3]], 'replayed_from_recipe_id': 'r'}
        copy(nested)['extra'][0].append(5)
        self.assertEqual(nested['extra'], [[3]])
        with self.assertRaises(ValueError):
            copy({'extra': float('nan')})

    def test_training_is_run_local_and_restores_bindings_on_failure(self):
        calls = []

        def column(expr, pairs):
            calls.append(expr)
            return tuple(x for xs, _ in pairs for x in xs)

        def scan(key, xs):
            return xs

        def replay():
            pass

        # install only needs these modules for the replay region.
        t = SimpleNamespace(column=column, scan=scan)
        driver = SimpleNamespace(t=t, replay=replay)
        pairs = [((3, 4), (9, 1))]
        with self.assertRaisesRegex(RuntimeError, 'worker'):
            with install(driver, ['training']):
                self.assertEqual(t.column('a', pairs), (3, 4))
                self.assertEqual(t.column('a', [((3, 4), (0, 8))]), (3, 4))
                self.assertEqual(t.column('a', [((4, 3), (9, 1))]), (4, 3))
                raise RuntimeError('worker')
        self.assertIs(t.scan, scan)
        self.assertIs(t.column, column)
        with install(driver, ['training']):
            t.column('a', pairs)
        self.assertEqual(len(calls), 3)
        with self.assertRaises(ValueError):
            with install(driver, ['unknown']):
                pass


if __name__ == '__main__':
    unittest.main()
