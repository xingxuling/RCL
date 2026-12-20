# RCL sequence optimizer

This opt-in experiment accepts trusted source. It executes programs in the reference and native runtimes. Default compilation and the older read-sharing API are unchanged.

## Try it

Save this as `total.rcl` in the checkout.

```rcl
reality Total {
  reckon pmc_result0(u : Number, x : Number) -> Number = u + (x * x)
  reckon walk(xs : Sequence, i : Number, u : Number, ys : Sequence) -> Sequence =
    choose(i >= length(xs), ys, walk(xs, i + 1, pmc_result0(u, sequence_get(xs, i)),
      sequence_append(ys, pmc_result0(u, sequence_get(xs, i)))))
  facet world.out : Sequence = walk(sequence_append(sequence_append(empty_sequence(), 2), -3), 0, 0, empty_sequence())
}
```

```powershell
node scripts/optimize-sequence.mjs total.rcl | Set-Content -Encoding utf8 plan.json
node scripts/optimize-sequence.mjs --verify total.rcl plan.json
```

The first command prints a JSON artifact with the selected RCL in `source`. An optional second argument names the entry (default `walk`). Exit codes are 0 for proposed or verified, 2 for unchanged or unverified, and 1 for a command or execution error. The async API exports are `optimizeSequence(source, entry)` and `verifySequenceOptimization(original, artifact)`. Keep the original until verification succeeds. Runtime or toolchain errors can reject the promise.

## Ownership and scope

The PMC transfer takes three ideas from Rattle revision `3237c1496bb7566637d2bacf51c67d8c984d4e56` and implements them in the RCL toolchain.

| Rattle source under rattle/compiler | RCL implementation |
| --- | --- |
| backend/codegen/optimizing/passes/simplify/src/stages/sharing.rt | Intern ordered terms. Count strict reuse opportunities and schedule shared values. |
| backend/codegen/optimizing/passes/simplify/src/stages/optional.rt | Search alternatives, check each one and keep the original on no improvement. |
| backend/codegen/optimizing/passes/simplify/lemmas/Checking/Sharing.antt and proving/proof-terms/src/certificate/claims.rt | Generate a base claim and one claim per next argument. Reconstruct the evidence before acceptance. |

The RCL source in `src/sequence-policy.rcl` runs as a separate reality. PMC lowered the scalar decisions `worth`, `route` and `prefer`. RCL scans rows of node ID, direct use count, expanded work, read flag and next-argument flag. It constructs binding lists, emits code fragments, chooses the evidence route, generates step goals, compares term digests and ranks checked alternatives. No workload names or expected outputs enter these decisions.

Modes 0–4 request inlining, shared reads, shared next values, all repeated eligible expressions or repeated work above three nodes. Modes 5–7 grow a plan by repeatedly selecting the remaining node with greatest positive (uses − 1) × (work − 1). The compiler deduplicates binding lists. This is a bounded heuristic search. Different plans may increase runtime.

The JavaScript host parses the program, expands permitted helpers, computes the graph and eligibility, schedules stages with live parameters, splices the generated text and enforces the checks. Only strict numeric subexpressions can become eager bindings. A use confined to a lazy branch cannot justify hoisting. Limits include 256 terms, 24 input slots, 64 eligible nodes, 12 helper stages and a 4096-node rendering budget. Unsupported shapes leave the input unchanged. Host effects, execution policies and directives are excluded.

## Evidence

The supported entry is a pure tail-recursive `walk` or `fold_*` that keeps its input sequence, exits at index ≥ length, reads only the guarded current element and advances by one. The checker expands supported helper calls and compares the exact ordered terms of the exit and each next argument. It preserves operation order. The induction rank is length minus index. Assumptions include finite immutable numeric input, valid zero-based safe integer indices, typed total finite operations and sufficient runtime resources.

- With facets and no rules, replay the original and candidate on the reference and native VMs. Compare states and native semantic roots. Rank by executed instructions, then static instruction count.
- With rules, derive bounded session probes and compare original and candidate across both runtimes. Use static bytecode instruction count for ranking since probe frequency is not a workload model.

A certificate binds the source pair, entry, policy, plan, bytecode, induction result, term claims and execution evidence. Verification reconstructs the candidate and reruns the checks. The ranking trace and baseline are advisory. Verification does not establish optimality or speed. This is conditional agreement for one fold plus finite observations. There is no general whole-program proof or AnTT proof checker in this path.

## Timing

Use Windows, the matching native binaries, Node 20+ and Python 3.11+. Supply trusted deterministic facet programs with a `walk` entry.

```powershell
$files = Get-ChildItem ./programs/*-base.rcl | Sort-Object Name | Select-Object -ExpandProperty FullName
python scripts/bench-sequence-vm.py --rounds 18 --repeats 24 @files
```

The benchmark checks the DLL against the repository manifest and compares the original, the previous recommended read-sharing variant and the planner. It checks states and roots before timing and again afterwards. Each lane uses preloaded bytecode and a reset on every run. Three warm-up rounds precede interleaved six-order cycles. Samples include the in-process VM call without JSON capture. Search and certificate replay costs are recorded separately. Sum of per-program medians represents one execution of each program. Time the surrounding application separately before deciding whether to reuse a plan.
