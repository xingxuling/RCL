# Expanding the RCL operator vocabulary from observations

The ordered moments in #281 assume a fixed alphabet. This separate, opt-in API takes only paired integer streams. It has no access to DWAC rule names, task names, model graphs, held-out labels or Python source.

```js
import { induceOperatorSpace } from './src/operator-induction.mjs';
const probes = [
  [[[1,2,-1],[1,3,2]], [[-1,2,0],[-1,1,1]]]
];
const goals = [
  [[[1,2,-1],[1,5,6]], [[-1,2,0],[1,5,5]]]
];
const space = induceOperatorSpace(probes, goals);
const expressions = space.solutions[0]?.path.map(i => space.rules[i].body);
```

The example observes an accumulator. For the new goal it can generate a pointwise square and compose that with the accumulator. Pass `{expand:false}` to measure the same search with only the induced seed operators.

## Responsibilities and limits

1. Each probe yields transitions (prior output, current input, current output) with state initially zero. RCL builds 52 terms over the state, input, zero and one using projection, addition, subtraction and multiplication. It tries an exact update, then partitions by ordered comparisons and fits both branches. First consistent fit wins. Contradictions reject the probe. Multiple explanations can agree on all samples.
2. RCL exchanges the observed input and output columns to infer a reverse transition. The host checks affine coefficients over integers before admitting an inverse. A reverse step uses the previous observed output, independent of the reconstructed input. For accumulation this discovers first differences. The Rattle byte check in `integrations/dwac/inverse_replay.rt` covers the nonnegative ordered byte subdomain only.
3. RCL generates prefixes of at most two forward steps and suffixes of at most three verified inverse steps. The host evaluates these paths on the training pairs, interns complete observation vectors, and returns equality IDs. RCL chooses a shortest matching composition in this bounded product. The host checks frontier cardinality, minimum length and complete forward replay. A missing solution is null. No identity operator is required for an empty path.
4. A miss requests one round of vocabulary expansion. RCL varies the right operand of arithmetic branches and recombines a simple arithmetic term's right operand with itself using the term grammar. The host removes syntactic duplicates. RCL repeats the search and reports the operator IDs used by the resulting solutions. New operators are hypotheses. Nothing is persisted into the global language or a service.
5. RCL generates every contiguous partition of each nonempty path, with the fully staged layout first. DWAC checks the emitted Python integer loops. The existing RCL pipeline policy selects among calibrated layouts using median time and paired wins. No benchmark result is an authorization to replace an arbitrary program.

Limits are 1–5 probes, 1–10 goals, 2–10 distinct paired inputs per task, 1–24 values per stream, at most 64 transitions per task and absolute sample values up to 1,000,000. The space is capped at 12 operators, 160 paths per frontier and 640 pairs per join. Unsafe intermediate integers or an exceeded budget reject the request. The search is complete only for the generated path product. Induction, mutation and the split budget are bounded heuristics.

## DWAC Verify 0.3

Run from the RCL root in a dedicated process with a trusted sibling workspace and its Windows toolchain.

```sh
python -B scripts/bench-dwac-induction.py ../DWAC-Verify-0.3.0 --seed 909 --rounds 8
```

Seed observations come from Graph10 native fixture inputs with spec10 totals, memspec streak and one existing Graph10 trace column. No positive-segment-sum or square probe is supplied. The five new targets are four spec9 functions and memspec energy. Each target supplies four training pairs for composition search. The fixed and expanded trials use identical probes, targets and search depths. The calibration set has 96 separate inputs. Every candidate layout is compared with its reference before its timing is considered.

Validation covers 364 exhaustive short inputs plus 136 random sequences per target. The PMC lowerer and Windows RCL compiler/VM also execute three examples per learned model with a full state-trace check. These finite observations establish agreement on tested inputs. The general induction API does not prove the inferred function is unique.

For the four Cascade tasks the benchmark additionally requires structural recurrence equality, allowing the two tie directions of integer maximum. Only known prediction chains are redirected. Original specifications, fit, replay, transfer, native compilation, and entire reports remain checked. The full workflow uses DWAC Cascade with transition specialization, which the Graph10-only adapters in #281 do not cover. The fifth task is measured separately. The fused control uses existing DWAC equations lowered directly to one loop. This separates discovery of a representation from the speed of executing it. Timings exclude initial induction and calibration, which are reported separately.

## Windows observations

Seeds 909, 910 and 911 produced the same plans. With only the three fitted updates, three goals were matched. Expansion proposed seven additional distinct expressions. Two of these participated in the final solutions, a guarded positive segment sum and a pointwise square. The five plans have lengths 2, 3, 4, 5 and 2. All five selected one loop each. Total preparation time including Node startup, search and layout calibration was 469.90 ms median.

| Workload | Reference median (ms) | Learned median (ms) | Wins |
| --- | ---: | ---: | ---: |
| Four Cascade chains over 500 inputs each | 2.844 | 0.910 | 48/48 |
| Same chains with existing equations fused in advance | 0.893 | 0.911 | 12/48 |
| memspec energy over 500 inputs | 0.246 | 0.155 | 47/48 |
| Cascade report with fitting, native compilation, validation and transfer | 638.51 | 630.66 | 12/24 |

The paired report ratio had median 0.9995. There is no stable report-level speedup. The main gain is recovery of fused execution from observations. Baseline timings for the full report use DWAC's transition specialization on both sides. This is a different workload from Graph10. The 7,500 held-out comparisons include repeated exhaustive short cases across seeds. All 6,300 replay records and complete reports agreed. The native checks cover 45 input/model cases. The timing kernels use DWAC's Python lowering.
