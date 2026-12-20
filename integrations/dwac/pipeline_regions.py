"""Opt-in DWAC Verify 0.3 adapter for a dedicated, single-driver benchmark process.

Pass the loaded pipeline module. The driver owns the Python modules for the
entire call, including completion of any native worker jobs. No persistent
patches, no reuse of experiment results and no shared service support.
"""
from contextlib import contextmanager, ExitStack
from functools import lru_cache
import sys
from unittest.mock import patch


def regions(pipeline):
    """Map candidate IDs to disjoint groups of profiled Python code objects."""
    engine = sys.modules[pipeline.replay.__module__]
    records = sys.modules[engine.ArtifactRecipeReplayer.__module__]
    t = pipeline.t
    return {
        'replay': (engine.replay, engine.digest, records._copy),
        'model': (t.trace, t.predict, t.key),
        'training': (t.scan, t.column),
    }


def _copy_fields(original):
    def copy(value):
        # Preserve canonical key order. Nested, non-ASCII and non-scalar data
        # still go through the runtime's original JSON normalization.
        if type(value) is dict:
            if not value:
                return {}
            ref = value.get('replayed_from_recipe_id')
            if type(ref) is str and ref.isascii() and all(type(k) is str for k in value):
                if len(value) == 1:
                    return value.copy()
                if len(value) == 2 and value.get('exact_operation_handlers_used') is True:
                    return dict(exact_operation_handlers_used=True, replayed_from_recipe_id=ref)
        return original(value)
    return copy


def _prepare_replay(engine):
    # Only immutable paths are shared. The original replayer still performs
    # every operation, records each step and builds a new trace per input.
    original = engine.replay
    bindings = {}

    def replay(path, x, ops=engine.OPS):
        if type(path) is not tuple or not path or not all(type(k) is str for k in path):
            return original(path, x, ops)
        key = (path, id(ops))
        if key not in bindings:
            if len(bindings) >= 128:
                return original(path, x, ops)
            registry = engine.RecipeOperationRegistry()
            for name in dict.fromkeys(path):
                def apply(inputs, evidence, params, ctx, operation=name):
                    value = ops[operation](inputs[0])
                    ref = engine.digest([ctx['step_id'], value])
                    return engine.RecipeStepExecutionResult((value,), (ref,))
                registry.register(name, apply)
            steps = tuple(engine.ArtifactBuildRecipeStep(
                f's{i}', 'rmk.' + name, name, (str(i),), (str(i + 1),))
                for i, name in enumerate(path))
            identity = engine.digest(path)
            recipe = engine.ArtifactBuildRecipe(
                identity, 'integer-sequence', ('0',), (str(len(path)),), steps,
                tuple(s.capability_id for s in steps), (), 0, 0, engine.RECIPE_CANDIDATE, identity)
            # Handlers hold a strong reference to ops for the lifetime of its key.
            bindings[key] = engine.ArtifactRecipeReplayer(registry), recipe
        replayer, recipe = bindings[key]
        return replayer.replay(recipe, input_values={'0': x}, input_refs={'0': engine.digest(x)},
                               trace_id=engine.digest([path, x]))
    return replay


def _model_runner(t, kind):
    # Only used with immutable tuple expression trees over integer sequences.
    @lru_cache(maxsize=128)
    def bind(states, read):
        return t.specialize(t.key(states), t.key(read), kind)

    def run(model, xs):
        states, read = tuple(model['states']), model['read']
        try:
            hash((states, read))
        except TypeError:
            return t.specialize(t.key(states), t.key(read), kind)(xs)
        return bind(states, read)(xs)
    return run


@contextmanager
def install(pipeline, plan):
    """Bound all caches to this run. Call before the driver's transition.install."""
    if len(set(plan)) != len(plan) or not set(plan) <= {'replay', 'training', 'model'}:
        raise ValueError('invalid plan')
    t = pipeline.t
    with ExitStack() as stack:
        def replace(module, name, value):
            stack.enter_context(patch.object(module, name, value))

        if 'replay' in plan:
            engine = sys.modules[pipeline.replay.__module__]
            records = sys.modules[engine.ArtifactRecipeReplayer.__module__]
            replace(records, '_copy', _copy_fields(records._copy))
            original = engine.replay
            planned = _prepare_replay(engine)
            for module in (pipeline, pipeline.st, pipeline.g, pipeline.st.mem, engine):
                if module.replay is not original:
                    raise ValueError('unexpected replay binding')
                replace(module, 'replay', planned)
        if 'model' in plan:
            replace(t, 'trace', _model_runner(t, 'graph'))
            replace(t, 'predict', _model_runner(t, 'scalar'))
        if 'training' in plan:
            scan, column = t.scan, t.column
            cached_scan = lru_cache(maxsize=4096)(scan)

            @lru_cache(maxsize=1024)
            def project(expr, inputs):
                # State columns depend on inputs only. Never cache targets,
                # candidate selection, holdouts, failures or fitted models.
                return column(expr, tuple((xs, None) for xs in inputs))

            def columns(expr, pairs):
                return project(expr, tuple(xs for xs, _ in pairs))

            replace(t, 'scan', cached_scan)
            replace(t, 'column', columns)
        yield
