# Synthesizing a replay layout from observed calls

The optional trace pass extends the DWAC Verify 0.3 pipeline experiment. It learns a storage program for each recurring dependency graph. The host supplies the operations. RCL chooses the storage cells and translates the operand lists. It does not synthesize arbitrary algorithms or remove any recipe operation.

## Data flow and checks

`compileTraceLayout(rows, calls = 0, distinct = 0)` accepts one input (value 0), one to twelve single-result operations, and an ordered return row. Step i reads up to four existing values and creates value i+1. A result may reuse an operand's cell **after** that operand's final read. RCL computes lifetimes including all return values, assigns the lowest available cell and emits read indices for each instruction and the return. For example:

```js
import { compileTraceLayout } from './src/trace-layout.mjs';
compileTraceLayout([[0], [0], [1, 2], [0, 3]]);
// slots = [0, 1, 2, 1], reads = [[0], [0], [1, 2], [0, 1]]
```

Here the original input must survive until return. The final operation can overwrite the first intermediate. A chain with only the last result returned can use one cell throughout. This counts logical value/reference cells. Trace records and actual data objects still consume memory.

The last-use update is the maximum of two positions. The scalar Rattle contract in `integrations/dwac/last_use.rt` can be checked with the Windows finite-domain verifier. That check covers only this scalar update. The JS compiler and Python adapter independently replay the layout with distinct symbolic value IDs to reject stale operands, reordered arguments or dropped results.

## Learning and application

Use a trusted, dedicated driver process as described in [pipeline-planner.md](pipeline-planner.md). Only successful replay calls contribute. Shapes come from observed recipe dependencies, never equality of sample outputs. The adapter handles up to 32 recurring shapes. Evidence inputs, parameter bindings, overwritten slot names, unsupported arities, missing shapes and extra call context use the original replay path. A shape contains no operation names or input values. Binding uses the actual recipe and the current registry and produces the standard step, trace and result records.

RCL also proposes a bounded input-reference cache if a shape averages at least two calls per distinct input identity and has at most 1024 such identities. The host pools the proposed capacities with a cap of 1024 per invocation. Only short immutable tuples of exact integers qualify. Strong references prevent identity reuse, and no learned model, handler result or target report is cached. Do not apply this adapter to mutable recipes or shared services.

In PowerShell, start with a calibration report from the previous pipeline planner. Keep calibration and evaluation seeds separate.

```powershell
$bench = 'scripts/bench-dwac-pipeline.py'
$workspace = '../DWAC-Verify-0.3.0'
python -B $bench $workspace graph10 --seed 2010 --calibration graph.json --learn-traces --rounds 10 | Set-Content -Encoding utf8 train.json
$training = Get-Content train.json -Raw | ConvertFrom-Json
ConvertTo-Json -InputObject @($training.catalog) -Depth 20 | Set-Content -Encoding utf8 layout.json
foreach ($seed in 2013, 2014) {
  python -B $bench $workspace graph10 --seed $seed --calibration graph.json --layouts layout.json --rounds 10 | Set-Content -Encoding utf8 "graph-$seed.json"
}
node scripts/assess-traces.mjs graph-2013.json graph-2014.json
```

With either trace flag both timing lanes use the same selected base plan. The second lane adds the layout including installation and cleanup. Before timing, the driver checks the entire report and all ordered replay records for equality. Every timed report is compared again outside the timer. The assessment script pools paired measurements from trusted local reports with different seeds and matching task, catalog and baseline. It reuses the pipeline policy requiring at least two thirds of pairs won and a median time reduction of at least 2%. Its recommendation is advisory. There is no automatic change to compilation or persistent service settings.

Training, policy execution and preflight checks take time. Report those separately from per-run timing. The checks cover the observed workloads and dataflow profile. They provide no general performance guarantee.
