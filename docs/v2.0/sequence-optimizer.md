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

## Inferring a delayed output

With `optimizeSequence(source, 'walk', { rotate: true })` or `--rotate`, search one additional family. The earlier policy and default search stay compatible. With `rotate: 'first'`, accept the first checked delayed plan that improves the original instruction metric. Otherwise run the regular search. This shortcut can miss a better sharing plan.

Consider a transition that computes a new sum and appends that sum and twice its value. The RCL logic in `src/sequence-rotation.rcl` derives the expression `sequence_append(sequence_append(ys, u), (u * 2))` in terms of the **next** state. A state slot can cover an entire subexpression, including a conditional. Literals, ordered binary expressions and appends can fill in the rest. If an old value is still needed and cannot be reconstructed, skip this family. This is synthesis within a fixed grammar.

The original entry still handles empty input. On a nonempty input it advances the numeric state and index, passing the unchanged output buffer to a generated loop. That loop commits the pending output on both exit and continuation. Recomputing the state solely to emit it, or calling a final staging helper to pass it, can then be avoided.

### Conditional proof

Let F be the original fold, P the new entry, D the delayed loop, and C the substitution that replaces the final argument with the exit expression of D. The invariant is D(a) = F(C(a)). The RCL policy emits obligations for both phases, indexed by the actual signature. The checker independently expands all three compiled bodies into ordered terms. It checks:

| Phase | Exit | Every argument of the continuation |
| --- | --- | --- |
| Prime | P.exit(a) = F.exit(a) | C(P.next(a)) = F.next(a) |
| Resume | D.exit(a) = F.exit(C(a)) | C(D.next(a)) = F.next(C(a)) |

The comparison uses simultaneous substitution and exact structural equality. Each guard and unit index advance is independently checked. C preserves the input and index, so the same decreasing rank applies. This assumes the same finite, pure, total domain as the original fold checker. The delayed certificate stores the inferred expression, policy digest, assumptions, rank and checked claim list. The execution checks still apply. No general proof search is provided.

## Local measured plans

On Windows, calibrate trusted, deterministic facet programs with the matching VM. Keep the profile directory private. It contains generated source and execution evidence. Use one directory per machine and recalibrate after environment changes.

```powershell
python scripts/bench-sequence-vm.py --profiles ./profiles --rounds 24 --repeats 36 @files
node scripts/optimize-sequence.mjs --reuse total.rcl ./profiles 10000
node scripts/optimize-sequence.mjs --fresh total.rcl ./profiles 10000
```

Include `total.rcl` in the calibration file list to use these examples. With `--profiles`, the three lanes are original, previous planner and rotation-first. The report records search and verification separately. Profiles are keyed by the hash of the exact source and published by file replacement. Calibration itself is an offline expense. The time spent benchmarking three lanes is excluded from the cost estimate.

`planSequenceRun(source, { profiles, runs, fresh: false })` reads the matching local profile. The caller supplies the expected number of runs. At least two thirds of paired samples must favor the candidate. RCL requires estimated time saved to strictly exceed verification cost for reuse, or search plus verification for a fresh rebuild. This estimate excludes file I/O, policy startup and compilation to the final execution target. It cannot guarantee a speedup. Missing profiles, changed source or DLL, invalid data, weak evidence and failed replay keep the original. A profile is a hint. Every accepted plan is reconstructed and checked again. The caller can retain that verified result for the whole batch.
