# Bounded inverse synthesis for ordered prefix goals

`synthesizeGoals(goals)` takes mathematical outputs without a model, rewrite list, training samples or executable baseline. A term `[sign, atom, d]` contributes sign times the d-fold inclusive prefix sum of atom at every position. Examples of atoms are input `x`, running peak `Hx`, and running low of cumulative balance `LSx`. Peaks and lows include zero. Streams are synchronous, initially empty and use exact integer arithmetic.

```js
import { synthesizeGoals, verifyGoalPlan } from './src/goal-synthesis.mjs';
const exposure = [[1, 'Hx', 1], [-1, 'Lx', 1]];
const goals = [exposure, [[1, 'Hx', 1]], [[1, 'Lx', 1]]];
const plan = synthesizeGoals(goals);
verifyGoalPlan(goals, JSON.parse(JSON.stringify(plan)));
```

Exposure alone selects S(H−L), four nodes versus five. Requesting both cumulative extrema as well changes the optimum to SH−SL, five shared nodes versus six. The extra goals change the generated execution structure.

## Search and certificate

* For each contiguous interval, normalize the first sign to positive. RCL may peel a common outer sum, or place a binary split at **every** internal boundary. The two leading signs determine addition or subtraction. A leaf emits its observable once all its sums have been consumed. This terminates by decreasing interval length or remaining depth.
* RCL constructs the Cartesian product across goals. The host parses prefix encodings, propagates signs and depths back to each term and interns identical subtrees in postorder. Node 0 is the input. Row i (one-based) may use only lower IDs. RCL counts distinct visited operations and maximizes 248 minus this count, breaking ties by first occurrence. The PMC comparison in RCL comes from `integrations/dwac/goal_savings.rt`. Its u8 finite check covers only this comparison.
* The verifier counts possible trees independently by adding the common-sum count to the sum of left/right count products over splits. A tree's root and left leaf count identify its production. Each distinct valid encoding therefore accounts for one derivation. It checks coverage, exact readouts, the reachable DAG, every cost and the minimum. This is a bounded structural certificate under linearity of integer prefix sums. Host parsing, integration contracts and code generation remain trusted.
* Limits are 1–8 outputs, 1–4 distinct signed moments per output with positive leading sign, atoms x or H/L over zero to three cumulative sums of x, outer order 0–3 and at most 64 joint trees. A tree has at most 32 leaves with at most 7 unary operations per leaf and 24 binary joins. Out-of-range requests fail before synthesis. No term permutation, cancellation, unrelated algorithms, floating-point reassociation or claim of globally optimal runtime.

## DWAC Verify 0.3 reproduction

Use a dedicated process and trusted workspace. From the RCL root with a saved calibration and trace catalog run

```sh
python -B scripts/bench-dwac-pipeline.py ../DWAC-Verify-0.3.0 graph10 --state-execution --calibration calibration278-graph10.json --layouts layouts279-graph10.json --seed 2017 --rounds 8 --goal-synthesis targets
```

Use `predictions` for the other arm. The adapter lowers the checked DAG to a Python integer loop. Within one report it retains at most 512 immutable input tuples by identity (length at most 64) and their joint outputs. Unsupported inputs fall back. No sharing across reports.

* Targets use separately transcribed spec10 objectives. The audit checks every accelerated target against its original function before timing. Timed reports use generated targets with the original model, native traces and transfer path. This measures replacement of reference-value computation.
* Predictions derive goals from the graph fixture and match immutable state/read equations. A segment sum over a zero-seeded running peak equals its cumulative sum because only a leading sequence of zeros can reset. Unknown models fall back. The independent reference side stays unchanged.
* The two arms are mutually exclusive. Compare full reports and replay records before timing, then every timed report against the reference. Synthesis is measured separately. These modes are opt-in.

## Windows observation against #280

With equal preloaded RCL bytecode on both sides, 18 measured triples per seed (2010, 2017, 2018), rotating all six orders after warm-up, pooled median report times were 209.93 ms baseline, 210.48 ms predictions and 177.02 ms targets. The target arm won 48/54 and took 285.43 ms median to synthesize including Node startup. The prediction arm won 23/54. Each seed matched 2,600 replay records per arm and 2,545 target checks. The five-output model kernel alone went from 8.24 to 1.98 ms over 500 inputs. Five separately specialized output-only loops took 3.61 ms versus 2.00 ms jointly in a separate paired control.

The stock native command above measured 504.76 to 429.51 ms (5/8 wins). Predictions with seed 2018 measured 531.60 to 521.82 ms (4/8). Timings depend on host load. The savings include fusion, avoiding intermediate materialization and run-scoped reuse. These measurements do not isolate the incremental effect of picking among tied minimum trees.
