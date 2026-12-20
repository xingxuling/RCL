"""Standalone checks for the optional DWAC trace interpreter."""
from pathlib import Path
import sys
from types import SimpleNamespace as Obj
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from integrations.dwac.trace_layout import shape, checked, _reuse_refs, _bind


def step(name, args, out):
    return Obj(step_id=name, capability_id='test', operation=name, input_slots=args, output_slots=(out,),
               evidence_slots=(), parameter_bindings=(), producer_id=None)


class TraceTests(unittest.TestCase):
    def test_fork_returns_old_and_new_values_and_records_both_references(self):
        recipe = Obj(input_slots=('a',), target_slots=('a', 'd'), recipe_id='abc', artifact_type='unit',
                     steps=[step('inc', ('a',), 'b'), step('double', ('a',), 'c'), step('add', ('b', 'c'), 'd')])
        rows = shape(recipe)
        self.assertEqual(rows, ((0,), (0,), (1, 2), (0, 3)))
        layout = dict(slots=[0, 1, 2, 1], reads=[[0], [0], [1, 2], [0, 1]])
        with self.assertRaises(ValueError):
            checked(rows, dict(layout, slots=[0, 0, 2, 1]))
        with self.assertRaises(ValueError):
            checked(rows, dict(layout, reads=[[0], [0], [2, 1], [0, 1]]))
        class Result(Obj):
            pass
        api = Obj(RecipeStepExecutionResult=Result, ArtifactProcessStep=Obj, TRACE_ACCEPTED='accepted',
                  ArtifactGenerationTrace=lambda *a, **kw: a, RecipeReplayResult=lambda *a: a)
        ops = dict(inc=lambda x: x + 1, double=lambda x: 2 * x, add=lambda a, b: a + b)

        def require(op):
            def apply(xs, ev, params, context):
                return Result(output_values=(ops[op](*xs),), output_refs=(op,))
            return apply

        run = _bind(api, recipe, checked(rows, layout))
        worker = Obj(registry=Obj(require=require))
        for x in [0, -5, 19]:
            _, trace, values, refs = run(worker, {'a': x}, {'a': 'source'}, 'trace')
            self.assertEqual(values, (x, 3 * x + 1))
            self.assertEqual(refs, ('source', 'add'))
            self.assertEqual(trace[3][-1].input_refs, ('inc', 'double'))
        recipe.steps[0].evidence_slots = ('a',)
        self.assertIsNone(shape(recipe))

    def test_identity_cache_does_not_alias_mutable_or_numerically_equal_inputs(self):
        seen = []
        def observe(x):
            seen.append(repr(x))
            return seen[-1]
        digest = _reuse_refs(observe, 2)
        value = (1,)
        digest(value)
        digest(value)
        self.assertEqual(len(seen), 1)
        self.assertNotEqual(digest((True,)), digest(value))
        nested = ([],)
        first = digest(nested)
        nested[0].append(1)
        self.assertNotEqual(first, digest(nested))


if __name__ == '__main__':
    unittest.main()
