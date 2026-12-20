# Fused state execution for DWAC Verify 0.3

The opt-in state execution experiment changes the state search in the dedicated DWAC benchmark process. Default RCL compilation stays unchanged. This adapter targets the integer grammar and observable search order in DWAC Verify 0.3.0.

## Schedule

`planStateExecution({ columns, rows, independent, available })` accepts normalized rows of four nonnegative integers. The fields are the original column ordinal, predicate ID, increment kind (input, one, square) and false-branch mode (zero or retain). The caller supplies the number of independent native jobs and the worker limit. The input is bounded to 512 columns, 32 complete groups and 64 workers.

The host identifies syntactically identical predicates. RCL locates all six distinct combinations and emits their destinations in semantic order. An incomplete group remains scalar. RCL selects the indexed executor for at least 32 columns and four complete groups. Otherwise the adapter calls the previous search. The independent native jobs are capped at the smaller of their count and the available budget. State scans within a sequence remain ordered.

The adapter validates every emitted ordinal against the original expression before running. Groups share a guard evaluation and three prefix sums. For each increment d, maintain a total H and a checkpoint B, both initially zero. A true guard adds d to H. A false guard sets B to H. The retained output is H. The reset output is H minus B. This follows by induction because their difference increases by d on a true step and is zero after a false step. Each input sequence starts fresh. This identity assumes exact integer arithmetic. The optional Rattle contract `integrations/dwac/checkpoint_sum.rt` checks the reconstruction equation only for two unsigned bytes with checkpoint at most total.

## Indexed matching

Within a single invocation, up to 16 ordered training input batches can reuse expression columns, partition masks and position indexes. The cache does not include fitted models or answers. Each position maps observed values to bit sets of candidate column ordinals. Matching a target on a partition intersects the corresponding sets. The lowest surviving bit selects the same first expression as an ordered scan. Duplicate columns retain their first definition.

The two-column sum and difference searches can reject an impossible complement at a single low-cardinality position. Survivors still require a whole-column match. The direct, branch, arithmetic and fallback ordering stays fixed. The returned tested count is the logical search position in that order, not the number of physical operations.

## Measuring a change

Use Python 3.11+, Node 20+, Windows and a trusted external DWAC Verify 0.3.0 directory. Run in a dedicated process because the adapter temporarily rebinds modules. Use a saved [pipeline calibration](pipeline-planner.md). Add a fixed [trace layout](trace-layout.md) only when it belongs in the baseline.

```powershell
$bench = 'scripts/bench-dwac-pipeline.py'
foreach ($seed in 2015, 2016) {
  python -B $bench ../DWAC-Verify-0.3.0 graph10 --seed $seed --calibration graph.json --layouts layout.json --state-execution --rounds 10 | Set-Content -Encoding utf8 "search-$seed.json"
}
node scripts/assess-traces.mjs search-2015.json search-2016.json
```

Both lanes run the same previously selected pipeline plan and layout. Only the second lane uses the new state schedule. Preflight compares every generated column to the previous evaluator, then compares full reports and all ordered replay records. Timed rounds check complete reports outside the timer. The native compiler, file transfers, VM runs and cache installation are timed. Schedule generation and preflight are recorded separately. Use `--worker-budget` to limit the experimental lane. Keep it equal to the existing concurrency when measuring fusion in isolation.

The assessment reuses the existing two-thirds paired win and 2% median reduction thresholds. A recommendation is local to the tested environment and workloads. It does not activate a persistent service or certify other algorithms.
