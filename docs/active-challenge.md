# Active challenge selection for repair rules

This opt-in extension to #283 replaces the hand-picked challenge rows with a bounded input grid and a disagreement search. The seed demonstrations, input alphabet, maximum prefix length, arithmetic grammar, verifier and access to reference outputs remain external. No changes to the default solver or services.

## How the probe is chosen

1. RCL constructs the Cartesian grid over a supplied alphabet. The DWAC runner uses three positions over integers from -2 to 2, then pads each prefix to the original signal length. It removes the empty excitation and the original training impulse. Compass provides reference traces for the remaining 123 signals.
2. From the 17 seed repairs, RCL enumerates all 480 forms per output in the #283 grammar. It keeps 20 candidates for lag and 19 for weight. The host groups each candidate's predictions on each observed feature vector. Undefined and noninteger predictions cannot match an integer label.
3. For each observation RCL adds the two largest surviving bucket sizes, one per output, and minimizes that worst-case upper bound. Ties take the first row. Only after ranking is the chosen label read. RCL removes inconsistent candidates. It repeats until further separation is impossible or a budget is exhausted. Contradictions and insufficient budgets can return abstention.
4. A compact #283 bank is built from the selected rows. The remaining labels are checked before reuse. The Python adapter also verifies the final polynomial identities. The grid has 2,091 labeled observations in total. Selecting a single row for training does not eliminate the cost of materializing and checking the other observations.
5. RCL derives conditions from features fixed in the seed set. It checks single equalities and pairs of equalities and selects the widest empirically error-free coverage of the previous explanation. These conditions describe the initial rules on this domain. They are not used to approve execution.

## Interfaces

Import `challengeGrid`, `challengeRepairs`, `identifyTable` and `assessRelearning` from the package entry. `challengeRepairs(seed, features, oracle, options)` uses six feature columns per observation with the constant in column 5. The callback receives a row index and returns the last two labels. Seed and bank format are documented in repair-rules.md. A previously verified bank can be passed as `options.previous`. Reuse checks current labels as well as stored history. A contradictory candidate can trigger a new search. Callers must handle learn, reuse, defer and abstain. Only the first two return a bank.

A caller can supply `options.forecast = {pairs, setup, horizon}`. Use comparable historical timing pairs [original, optimized] in integer microseconds, positive setup time in the same units and the anticipated number of runs. RCL requires at least two-thirds wins and enough projected savings to cover setup. It uses the lower median of paired savings. The caller can use `assessRelearning(forecast)` before constructing the observations. Estimates assume similar workloads and do not justify replacing a valid bank. The policy never waives correctness checks.

`identifyTable(tables, query, budget)` uses the same worst-case split with a supplied finite set of Boolean tables. A single remaining hypothesis is conditional on that class containing the actual behavior. Unknown instruments require separate validation.

## Reproduction

Use a trusted DWAC Verify 0.3 workspace as in repair-rules.md. Provide a fresh path for the generated bank.

```sh
python -B scripts/bench-dwac-challenge.py ../DWAC-Verify-283 --bank bank284.json
python -B scripts/bench-dwac-repair.py ../DWAC-Verify-283 --reuse bank284.json --seed 707
```

Repeat the second command with seeds 708 and 709. The first command writes only after the independent audit, stress checks and circuit comparisons pass.

## Windows observations

One probe left one rule per output. The selected prefix was [0,-2,-2] on the five-step moving sum. A separate 256-stream stress run checked 4,352 repairs. The initial lag rule held on all 731 cases with first nonzero input at time zero. The initial gain rule held on all 456 cases with prediction zero and pivot one. Another 68 successes fell outside that condition.

The public BDCAM switch/bypass instrument has 32 inputs. For 48 cases (39 distinct tables) from a family of 90, median query counts were 30 in lexicographic order, 8.5 skipping unanimous tests, and 7 by active choice. Active choice beat skipping in 33 cases. Every completed table was checked against all 32 public inputs. This measures query count within the specified family, not unseen-domain accuracy or wall time.

Six paired cold trials including process startup, generation and bank validation measured 169.04 ms for #283 and 416.90 ms for the new method. The latter includes the full-grid recheck. Both found the same formulas. Using the first 16 historical report pairs the forecast deferred at 8 runs and recommended learning at 16 against the original unoptimized solver.

Using the new bank, Discovery report medians were 623.80 ms original and 594.81 ms optimized (22/24 wins) with the shared frozen fixture already prepared. This is the same optimized solver and sparse execution as #283. No incremental execution speedup over that release is claimed.
