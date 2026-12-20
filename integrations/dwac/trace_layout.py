"""Trace-driven slot specialization for isolated DWAC Verify workers."""
from collections import Counter
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
import sys
from unittest.mock import patch

CLI = Path(__file__).resolve().parents[2] / 'scripts' / 'compile-traces.mjs'


def shape(recipe):
    """Name-independent SSA edges. Literal values and operation names are never guessed."""
    if len(recipe.input_slots) != 1 or not 1 <= len(recipe.steps) <= 12:
        return None
    ids = {recipe.input_slots[0]: 0}
    rows = []
    for i, step in enumerate(recipe.steps, 1):
        if (step.evidence_slots or step.parameter_bindings or len(step.output_slots) != 1
                or step.output_slots[0] in ids or not 1 <= len(step.input_slots) <= 4
                or any(s not in ids for s in step.input_slots)):
            return None
        rows.append(tuple(ids[s] for s in step.input_slots))
        ids[step.output_slots[0]] = i
    if not 1 <= len(recipe.target_slots) <= 4 or any(s not in ids for s in recipe.target_slots):
        return None
    return tuple(rows + [tuple(ids[s] for s in recipe.target_slots)])


def checked(rows, layout):
    """Reconstruct each live value independently of RCL's lifetime calculation."""
    slots, reads = layout['slots'], layout['reads']
    if len(slots) != len(rows) or len(reads) != len(rows) or slots[0] != 0:
        raise ValueError('invalid layout')
    cells = [0]
    for i, (args, expected) in enumerate(zip(reads, rows)):
        if any(type(r) is not int or not 0 <= r < len(cells) for r in args):
            raise ValueError('invalid read')
        if tuple(cells[r] for r in args) != expected:
            raise ValueError('stale or reordered operands')
        if i + 1 < len(slots):
            dst = slots[i + 1]
            if type(dst) is not int or not 0 <= dst <= len(cells):
                raise ValueError('invalid write')
            cells[dst:dst + 1] = [i + 1]
    return tuple(slots), tuple(map(tuple, reads))


def learn(pipeline, run, plan):
    """Observe successful calls and batch-compile recurring dataflow shapes."""
    from .pipeline_regions import install
    cls = sys.modules[pipeline.replay.__module__].ArtifactRecipeReplayer
    original = cls.replay
    counts = Counter()
    # Retain identities only within this observation. No input data is serialized.
    inputs = {}

    def observe(worker, recipe, **kw):
        result = original(worker, recipe, **kw)
        key = shape(recipe)
        if key is not None:
            counts[key] += 1
            seen = inputs.setdefault(key, {})
            x = kw['input_values'][recipe.input_slots[0]]
            if len(seen) <= 1024:
                seen[id(x)] = x
        return result

    with patch.object(cls, 'replay', observe), install(pipeline, plan):
        run()
    keys = [k for k, n in counts.most_common(32) if n > 1]
    if not keys:
        return []
    facts = [dict(rows=k, calls=counts[k], distinct=len(inputs[k])) for k in keys]
    proc = subprocess.run(['node', str(CLI)], input=json.dumps(facts), text=True,
                          capture_output=True, check=True, timeout=60)
    layouts = json.loads(proc.stdout)
    return [dict(**fact, layout=v) for fact, v in zip(facts, layouts, strict=True)]


def _bind(api, recipe, layout):
    slots, reads = layout
    instructions = tuple(zip(recipe.steps, reads[:-1], slots[1:], strict=True))
    source = recipe.input_slots[0]
    targets = reads[-1]
    width = max(slots) + 1
    metadata = dict(replayed_from_recipe_id=recipe.recipe_id)
    final = dict(**metadata, exact_operation_handlers_used=True)

    def execute(worker, values, refs, trace_id):
        cells = [None] * width
        cells[0] = ((values[source],), (refs[source],))
        steps = []
        for step, args, dst in instructions:
            if len(args) == 1:
                inputs, incoming = cells[args[0]]
            else:
                inputs = tuple(cells[r][0][0] for r in args)
                incoming = tuple(cells[r][1][0] for r in args)
            handler = worker.registry.require(step.operation)
            result = handler(inputs, (), {}, {'recipe_id': recipe.recipe_id, 'step_id': step.step_id})
            if not isinstance(result, api.RecipeStepExecutionResult) or len(result.output_refs) != 1:
                raise api.ArtifactRecipeArchaeologyError('RECIPE_HANDLER_RESULT_MISMATCH:' + step.operation)
            cells[dst] = ((result.output_values[0],), (result.output_refs[0],))
            steps.append(api.ArtifactProcessStep(
                step_id=step.step_id, capability_id=step.capability_id, operation=step.operation,
                input_refs=incoming, output_refs=result.output_refs, producer_id=step.producer_id,
                metadata=metadata))
        if len(targets) == 1:
            outputs, references = cells[targets[0]]
        else:
            outputs = tuple(cells[r][0][0] for r in targets)
            references = tuple(cells[r][1][0] for r in targets)
        trace = api.ArtifactGenerationTrace(trace_id, recipe.artifact_type, references, tuple(steps),
                                            api.TRACE_ACCEPTED, metadata=final)
        return api.RecipeReplayResult(recipe.recipe_id, trace, outputs, references)
    return execute


def _reuse_refs(digest, capacity):
    # The key is identity, never numeric equality (e.g. True versus 1).
    # Strong references prevent object-id reuse until the end of this run.
    saved = {}

    def reference(value):
        if type(value) is not tuple or len(value) > 64:
            return digest(value)
        key = id(value)
        if key in saved:
            return saved[key][1]
        result = digest(value)
        if len(saved) < capacity and all(type(n) is int for n in value):
            saved[key] = (value, result)
        return result
    return reference


@contextmanager
def activate(pipeline, catalog):
    """Install around the #278 adapter, never in a shared service."""
    cls = sys.modules[pipeline.replay.__module__].ArtifactRecipeReplayer
    api = sys.modules[cls.__module__]
    original = cls.replay
    table = {}
    for item in catalog:
        rows = tuple(map(tuple, item['rows']))
        table[rows] = checked(rows, item['layout'])
    bound = {}

    def dispatch(worker, recipe, **kw):
        if kw.keys() != {'input_values', 'input_refs', 'trace_id'}:
            return original(worker, recipe, **kw)
        key = id(recipe)
        if key not in bound:
            layout = table.get(shape(recipe))
            if layout is None or len(bound) >= 128:
                return original(worker, recipe, **kw)
            bound[key] = _bind(api, recipe, layout)
        slot = recipe.input_slots[0]
        if slot not in kw['input_values'] or slot not in kw['input_refs']:
            return original(worker, recipe, **kw)
        return bound[key](worker, kw['input_values'], kw['input_refs'], kw['trace_id'])

    limit = sum(item['layout']['capacity'] for item in catalog)
    if type(limit) is not int or not 0 <= limit <= 32768:
        raise ValueError('capacity out of range')
    engine = sys.modules[pipeline.replay.__module__]
    with patch.object(cls, 'replay', dispatch):
        if limit:
            with patch.object(engine, 'digest', _reuse_refs(engine.digest, min(1024, limit))):
                yield
        else:
            yield
