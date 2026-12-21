# RCL 289 �X Rattle-inspired proof-carrying arithmetic optimizer

2026-12-21 / TaoWind / Windows x64. DWAC local four-mode router selected DEEP_DEVELOPMENT. This is an additive compiler research overlay, not a replacement for RCL 2.0 and not a general verified compiler.

## Source metabolism
Rattle upstream snapshot `anthropics/rattle@3237c1496bb7566637d2bacf51c67d8c984d4e56`: `rattle/compiler/backend/passes/common/theory/src/Optimized.antt` (`AreDerived`), `.../Proofs/Optimized.antt` (`optimizing_composes`), `.../quick-specialize/src/policy.rt` (fuel policy). The design is a fresh RCL implementation inspired by composition and separation of heuristic from correctness; no Rattle code or claims of its AnTT proofs are transplanted.

## Pipeline and contract
1. Existing RCL parser lowers one pure `reckon` with one to four Number arguments and `+ - *` into positional arithmetic IR. Caller supplies a nonnegative safe-integer interval for each parameter. No provider, effect, recursion, call, division, floating input or general control flow.
2. Native RCL VM executes `proof-policy.rcl` to generate local expression proposals, including constant/identity candidates, local expression synthesis, common factor and fixed-input specialization. Host materializes each; check kernel independently computes integer polynomial normal form (BigInt), checks all intermediate ranges (including correlated polynomial bound), rejects unsafe or inequivalent/non-improving candidates.
3. Native RCL selects among verified candidates; a strict lexicographic rank `(arithmetic operators, nodes, fixed parameter uses)` decreases. Each step records before/after hashes binding the domain, replacement IR, normal-form digest and range/cost witnesses. Independent replay recomputes every step from the caller's original IR and contract. Budget exhaustion leaves the last verified target; the native proposal site cap and fuel bound candidate checks, not wall-clock time. Greedy search, no global-optimality claim.
4. `selectProofRCL` verifies the chain again against the caller's original and checks the actual values against the contract. On mismatch or invalid proof it returns the original source. Consume returned source only for that validated invocation; do not cache the specialization as an unrestricted replacement. The target string is generated from verified IR, not accepted from an external artifact.

## Public opt-in API
Import `optimizeProofRCL`, `selectProofRCL`, `verifyRCLProofArtifact` from `./src/index.mjs` or directly from `./src/proof-compiler.mjs`. These are opt-in entry points; existing optimizer is not replaced.

```js
import {optimizeProofRCL,selectProofRCL} from './src/proof-compiler.mjs';
const original='reality A { reckon calc(a : Number,b : Number,c : Number) -> Number = ((a*b+a*c)+0)*1 }';
const bounds=[[0,63],[0,63],[0,63]];
const compiled=optimizeProofRCL(original,bounds);
const safe=selectProofRCL(original,bounds,compiled.artifact,[3,4,5]);
```

## Replay
From the repository root, with a usable native VM (build using `npm run build:native` if needed), run `node scripts/proof-289-replay.mjs [optional-output.json]`. The Windows replay used the current main dependency and native-source blobs (base 271aaff889fe391ed298efc6d287eb46df73dccc), RCL 2.0.0 / VM 2.0.0 / bytecode 1.1. See `docs/proof-289-results.json`. The optional output records with seven scenarios, 128 native value comparisons per scenario, proof replay, tampered step/hash/contract, fallback, zero-fuel and unsupported input controls. Independent BigInt evaluator provides expected values. The programs are synthetic arithmetic kernels, not full applications. Instructions are VM-computed, not wall-time performance. No whole-RCL suite or hardware-level proof; trust parser/lowering, checker implementation, numeric semantics, RCL compiler and VM. This is a checked algebraic identity/range certificate for a restricted IR, not a mechanically proved checker or native refinement theorem.

