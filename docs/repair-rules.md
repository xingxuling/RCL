# Learning how to repair sparse filters

The #282 extension varies expressions with predefined edits. This experiment instead learns two expressions that generate edits in a different program. It is opt-in. No registry, startup file or service is changed.

## Training and replay

`learnRepairRules(seed, pool)` consumes observations of successful repairs. The row schema is [time, first nonzero input index, observed output, prediction before the edit, first nonzero input value, unit, demonstrated lag, demonstrated gain]. Only the first five features and the constant unit are available to proposals. Outputs are integer streams.

RCL searches projections, sums, differences and products, optionally divided by an observed feature. Exact matching uses cross multiplication with a nonzero denominator. It proposes the first consistent form, finds the first counterexample in an independent challenge pool, adds that constraint, and searches again. Up to 12 revisions per component and 64 rows per set are allowed. An unsolved component rejects the bank. This is a bounded search over a supplied arithmetic grammar. The successful edits and the challenge inputs are supplied by the host.

`verifyRepairRules(bank)` independently checks the full empirical rejection history. It gives no guarantee outside these rows. For reuse by DWAC the Python loader additionally requires the denominator to be one or the nonzero pivot, and checks two identities over the integers. After clearing denominators, the differences have degree at most three in each of five variables. Evaluating the Cartesian product of four distinct values per variable establishes equality by successive univariate interpolation. This argument is specific to these arithmetic forms and the two contract equations. It does not cover the whole compiler. The Rattle lemma separately covers index reconstruction for ordered byte pairs.

Compass supplies the eight original numeric tasks. The unit impulse gives 17 seed rows. Shifted, rescaled and mixed inputs give 51 challenge rows. Four rejections lead to the following generated edits:

* Lag equals the time of the mismatch minus the index of the first nonzero input.
* Gain equals the observed output minus the prior prediction, divided by that first nonzero input value.

Discovery consumes the verified rule pair in a fresh process. For each feedback hypothesis, the adapter visits observations in order and asks for a new tap only at a mismatch. A previously constrained lag or fractional gain fails. The adapter replays the completed filter on every training example. Sparse execution separately skips zero coefficients. The surrounding search over feedback, original report schema, native compiler and validation stay with DWAC.

## Reproduce on Windows

Use a trusted DWAC Verify 0.3 workspace with its original native tools and the RMK shell resource. The local test copy lacked shell.csv. An isolated copy was completed with [the matching resource](https://github.com/xingxuling/TaoX/blob/74d73b6debedb8093700d08a2ccbe23cb710d2f8/labs/dwac_rmk/src/shell.csv) after comparing engineering.py and discovery.py with the same revision. The benchmark does not fetch files.

```sh
python -B scripts/bench-dwac-repair.py ../DWAC-Verify-283 --learn bank283.json
python -B scripts/bench-dwac-repair.py ../DWAC-Verify-283 --reuse bank283.json --seed 707
```

The first command creates a new JSON file and refuses to overwrite. The second loads and checks it without starting Node. Repeat with 708 and 709. The driver's original frozen Compass fixture is prepared once per process. Each timed report rebuilds the five new Discovery tasks, including native compilation, execution and transfer. Trial order alternates, with a discarded warm-up. The benchmark compares complete reports on every trial and full replay records before timing. The measurement excludes initial learning and loading.

## Observations

One training run took 210.69 ms including Node startup. Restoring the bank took a median 0.99 ms across three processes. Each row is a separate comparison with its own baseline. The solver batches contain 15 attempts and the scan batches cover 640 streams. The ratio is the reference median divided by the trial median.

| Scope | Original ms | Trial ms | Ratio | Wins |
| --- | ---: | ---: | ---: | ---: |
| Repair-driven solver with original scan | 3.915 | 2.134 | 1.83 | 47/48 |
| Original solver with sparse replay | 3.634 | 2.310 | 1.57 | 48/48 |
| Both changes in the solver | 3.800 | 0.631 | 6.02 | 48/48 |
| Sparse scan only | 23.484 | 2.687 | 8.74 | 48/48 |
| Discovery report and transfer | 729.58 | 676.96 | 1.08 | 21/24 |

Across the three seeds 2,169 replay records matched. The new tasks covered 1,920 held-out input checks, 30 native input/model checks and 192 transfer hits. Timing gains include the Python traversal and data representation. The solver-only figure includes changing when to request a repair. It does not isolate the cost of learning a formula from a hand-written implementation of the same formula.
