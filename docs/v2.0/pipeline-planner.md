# Profiling and selecting cross-module execution plans

The opt-in planner compares **complete calls** even when a change affects only one function. The RCL policy controls region selection, combinations and final ranking. The host registers supported changes, collects measurements, validates results and owns execution. There is no change to ordinary compilation.

## Protocol

Import `planPipeline` from the package or send JSON to `node scripts/plan-pipeline.mjs` on stdin. A shortlisting request can look like this.

```json
{
  "totalNs": 100000,
  "regions": [
    {"id": "parse", "calls": 21, "selfNs": 20000},
    {"id": "bind", "calls": 70, "selfNs": 30000}
  ]
}
```

Register at most 12 disjoint groups of functions. Supply exclusive time in integer nanoseconds from the same profile. Each counter is bounded by 10^12. Overlap cannot be inferred from timings alone. The adapter must ensure disjoint attribution. The RCL policy keeps groups called at least twice with at least 1% of profiled self time. It takes the top three by self time, breaking ties by registration order, and forms their power set including the original. The list is bounded at eight trials.

For selection, repeat the request with a `measurement` object containing the returned `profile` and one entry in `trials` per plan in the returned order. Each trial has `plan` (the exact array of region IDs), `timesNs` (6–1000 paired positive durations) and `evidence` (a lowercase SHA-256 digest of the observed semantics). Use the same work in every pair. A different digest excludes a plan. The host computes paired wins and medians, then RCL requires at least two thirds of pairs won and a median duration at least 2% below the original. It chooses the lowest qualifying median. In a tie the earlier plan wins. An empty selection keeps the original.

The profile binds the policy, counters and ordered IDs. Times and digests are trusted local observations. A digest cannot establish that a caller ran the workload or that arbitrary inputs are equivalent. Repeat validation when changing workloads. Shortlisting excludes unregistered code and the search does not generate arbitrary source.

## DWAC Verify 0.3 adapter

Use an isolated Windows process with Python 3.11+, Node 20+ and a trusted external DWAC Verify 0.3.0 workspace. The driver imports Python from that directory and runs its native tools after checking their local manifest. Workload data stays external. For example, in PowerShell:

```powershell
python -B scripts/bench-dwac-pipeline.py ../DWAC-Verify-0.3.0 states --seed 8901 --rounds 8 | Set-Content -Encoding utf8 states.json
python -B scripts/bench-dwac-pipeline.py ../DWAC-Verify-0.3.0 states --seed 8902 --rounds 8 --calibration states.json
```

The other task is `graph10`. Calibration runs Python cProfile on the driver thread. Worker time is included in the subsequent wall-clock comparisons. The three interventions are specific to this version of DWAC.

- **replay** reuses recipe structure and registry bindings within a run. Each call still invokes the handlers, builds independent trace records and computes references. Only empty and known flat metadata dictionaries take the direct copy path.
- **model** binds immutable integer recurrence trees to the existing checked transition specializer, sharing its callable between prediction or trace calls with the same tree and output kind.
- **training** reuses pure scan results and state columns across search stages. Columns depend on ordered training inputs and the update expression. Targets, model choices and holdout reports are never memoized here.

These bindings temporarily replace module globals. Use one driver at a time, wait for its native jobs and never install them in a shared service. Caches expire after each call. No workload file is modified by the adapter.

During calibration the adapter compares each whole report and the complete ordered recipe replay records directly, then records a common digest only on equality. Any discrepancy aborts calibration. It interleaves timed trials, reversing order in consecutive pairs, and checks each report outside the timer. Reusing a saved decision recomputes the policy selection, then checks the original and selected reports and traces on the new input before timing. This is a finite differential test. Timing includes installation and restoration of the bindings, discovery, validation, native compilation, file I/O and VM calls. The separate `prepareMs` includes policy processing and target validation, plus tuning when a saved calibration is absent. Measure the cost of preparation before using a plan for short jobs.
