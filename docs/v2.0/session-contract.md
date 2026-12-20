# Governed and durable sessions

RCL 2.0 adds persistent program execution. A session initializes once and invokes
named rules against the current state. The native VM executes warrants, guards,
changes and preserves. The JavaScript reference session supplies an independent
differential implementation of the same bounded core profile.

## Source-declared observations

```rcl
input event.delta : Number = 0
input event.label : Text = ""
```

An input is a typed facet whose observation boundary belongs to the source.
External callers can supply only declared inputs. Other facets can change only
through program rules. Inputs admit finite binary64 Number, Truth and
Unicode-scalar Text, with no NUL and at most 1 MiB of UTF-8 text per value.
The total input frame is bounded to 2 MiB. Session state supports Number, Truth,
Text and Sequence in the eligible native-core profile. Provider calls, external
host effects and typed Ref operations are rejected for deterministic replay.

The direct RCL-authored session compiler also checks its supported expression
tree for provider effects, including initializers, unused function bodies,
conditional warrants, rule guards, alterations, preserves and both choose
branches. It retains rule-level host-effect rejection. This static profile matches
the public API's existing reference preflight; dead branches do not admit effects.

Each invocation combines the previous committed state with its observations,
reevaluates conditional warrants, evaluates the guard and computes the proposed
changes. A failed command, false guard or projection does not commit observations
or state. A successful realize commits both observations and rule changes.
Journal/result beforeRoot denotes the preceding committed state; a transition's
beforeRoot denotes the decision state after applying the proposed observations.
The distinction is explicit in the rooted result.

Session creation runs initialization only. Fixed top-level realize/foresee
directives are not automatically executed; callers select a declared rule.
Ordinary runReality/runRealityNative retain their existing directive semantics.
Ordinary native programs now also reevaluate conditional warrants between rules.
The rule's cause/from selects its declared RCL subject. Host authentication and
mapping an authenticated caller to permitted rule names remain application
responsibilities; this local program API does not authenticate outside identities.

## APIs

```js
import {
  createRealitySession, createNativeRealitySession,
  openDurableRealitySession, verifyDurableRealitySession,
} from '@taowind/rcl-reality-forge';

const session = await openDurableRealitySession('./counter-state', { source });
const result = await session.invoke({
  requestId: 'event-001', expectedRevision: 0, rule: 'increment',
  inputs: { 'event.delta': 3, 'event.label': 'first event' },
});
console.log(result.result.state, result.receipt.root);
await session.close();

const recovered = await openDurableRealitySession('./counter-state');
console.log(recovered.snapshot());
await recovered.close();
```

Volatile reference/native sessions expose snapshot/invoke; the native session also
requires close. Durable invocation returns receipt/result/replayed. A request ID
binds the normalized command and its expected revision. An identical retry
returns its original receipt; a conflicting reuse or stale revision rejects.
Every accepted invocation, including a projection or false guard, advances the
journal revision once. Rejected rules do not append a journal record.

Invocation captures the normalized command, request ID and expected revision
before queuing it. Later edits to the caller's request or returned state cannot
rewrite the queued operation or the last independently verified native state.
Each successful native reply must identify the bound program/source and contain
the required history/projection arrays. Its transition must match the requested
rule, mode, actor, observations, declared changes, witnesses and state roots.
This verifies reply structure and continuity; it does not replace native guard,
warrant or preserve evaluation or optional independent reference replay.

Invalid reply evidence closes the native process with
RCL_SESSION_NATIVE_EVIDENCE_INVALID. Its cached snapshot remains the last verified
state. A durable writer receiving such evidence or losing its native transport
closes with RCL_SESSION_DURABILITY_UNCERTAIN and rejects further reads/invocations.
Native snapshots label their origin `LAST_VERIFIED_REPLY` and report peer status
as `CLOSED`, `CLOSING` or `NO_EXIT_OBSERVED`. The last is an observation, not a
health check; a cached snapshot after closure does not establish current live
state. Closing drains previously accepted invocations, rejects new invocations,
and repeated close calls share the same completion.
Reopen it to verify the durable prefix before retrying the same request. Ordinary
structured VM rejections retain their rollback contract and leave the writer usable.

When a rule alters the same field more than once, each expression reads the same
decision state and the last proposed value wins. Session receipts now retain one
change per field in first-appearance order, matching the existing native
transaction representation. Both native and reference session replay therefore
produce identical receipts for this profile; ordinary runReality history is unchanged.

The public durable path compiles through the RCL-authored native session compiler
and verifies byte parity with the bootstrap compiler. The ordinary RCL compiler
core, session compiler core and session compiler main are separate source assets.
The compiler is initially bootstrapped into executable RCL bytecode by JavaScript;
the target program is compiled by RCL running in the native VM. This does not
claim whole-language or whole-runtime self-hosting. compileRealitySessionBytecode
and an explicit compiler:'bootstrap' option expose the bootstrap path separately.

The native RCL compiler now statically visits every conditional warrant, including
declarations whose rules are not invoked. It rejects unknown references/calls,
known non-Truth conditions, invalid operators, builtin/user-call argument errors
and incorrect return types in reachable predicate reckons before producing an
artifact. Recursive predicates are checked through declared signatures and a
visited-call set. Dynamic Sequence element types remain Unknown, matching the
existing bootstrap contract; native runtime checks still apply.
The general and session compiler entries share this admission logic. Native
compiler failures retain the RCLC_COMPILER_FAILURE envelope with the specific
source diagnostic in the message. This bounded native-core improvement does not
claim complete parity with every JavaScript language/type-checker extension.
See [compiler maintenance evidence](../maintenance/warrant-compiler-admission-2026-10-12.json).

## Durable local contract

New directories use `rcl.session-journal.v2`. This storage format binds complete
input and state maps, including user facet names that resemble internal metadata.
The durable runtime API version remains `1.0.0`; the package remains `2.0.0`.
Current readers accept legacy v1 histories and can append tagged v2 commands
without rewriting the legacy prefix. After v2 appears, a v1 command is rejected.
Older readers do not accept the new v2 format. Legacy v1 identities retain their
documented evidence limits; see
[v2 identity and history verification evidence](../maintenance/durable-history-v2-2026-10-28.md).

The directory stores immutable source.rcl/session.rbc, a hash-linked journal.jsonl
and an OS writer lock held by the native daemon. A committed command is
acknowledged only after appending its complete record and fsync. Startup checks
asset roots and the full journal chain, executes every accepted command in a new
native process and compares exact semantic/result roots. verifyReference:true
also replays through the independent reference runtime. Recovery executes no
provider or external effect.

Windows LockFileEx and POSIX flock exclude a second cooperative writer and are
released on process death. There is no PID-based lock deletion or timeout lease.
Incomplete tails fail closed by default. repairIncompleteTail:true first verifies
the complete prefix, saves the tail bytes in a separate recovery file, and only
then truncates that incomplete suffix. Corrupt complete records are never repaired
this way. An uncertain append poisons/closes the writer; reopen and request retry
resolve whether the command was persisted. A full-prefix journal is bounded to
64 MiB and 10,000 accepted commands.

Hashing plus replay checks consistency, not authenticity of an entire replaced
history. Supply an externally trusted expectedJournalRoot or minimumRevision to
detect replacement with a valid older prefix. A journal is not a distributed
database, an external-effects exactly-once protocol, a malicious-writer security
sandbox or proof of hardware power-loss behavior. Filesystem behavior and external
history anchors retain their separate evidence/authority boundaries.

## Consistent local backups

`await session.backup(newDirectory)` exports the immutable source, bytecode and
complete journal prefix in the same queue as invocations. Commands queued before
the export are included; later commands are excluded. The new directory must have
an existing parent, must be outside the live store and must not already exist.
The operation never overwrites another directory. A storage failure leaves an
unacknowledged partial export while the live writer remains usable.

`backup.json` binds the three file lengths and SHA-256 hashes, session/program
identity, revision, journal head, state root and state-root algorithm. Its
`backupRoot` hashes this manifest. The writer synchronizes the files and directory
before acknowledging the export. This does not establish hardware power-loss
behavior. Export does not copy writer locks, discard history, compact the journal
or reset revisions and request IDs.

```js
const exported = await session.backup('./counter-backup');
const checked = await verifyDurableRealitySessionBackup('./counter-backup', {
  expectedBackupRoot: exported.backupRoot,
  expectedJournalRoot: exported.journalRoot,
  verifyReference: true,
});
const restored = await openDurableRealitySession('./counter-backup', {
  expectedJournalRoot: checked.journalRoot,
});
```

Import `verifyDurableRealitySessionBackup` from the package alongside the session
APIs. It checks the admitted asset names and manifest before starting a native writer.
For a full-prefix journal it replays every command and compares the replayed identity,
revision and state root against the manifest. Independent reference replay is
optional. Corrupt files, missing completion manifests and false state claims fail
verification. Keep trusted backup/history roots outside the backup directory;
self-consistent hashes alone do not authenticate an entirely replaced history.

A verified backup can be opened directly as a writable independent continuation.
This preserves historical request-id retries and roots. Appending new commands to
that continuation makes the original backup manifest stale; retain the original
backup or export a new directory when a fresh frozen backup is needed. Existing
64 MiB / 10,000-command limits continue to apply to each full-prefix journal.

## Checkpoint continuation candidates

`await session.checkpoint(newDirectory, trustedJournalRoot)` captures a committed
prefix in the writer's queue. It produces a fresh continuation store with the
original source, bytecode, archived journal and a new active journal. The
returned `checkpointRoot` is the SHA-256 digest of the exact `checkpoint.json`
bytes. Retain that root in a trusted application or record and provide it on
every subsequent open.

```js
const checkpoint = await session.checkpoint('./counter-next', trustedJournalRoot);
const continuation = await openDurableRealitySession('./counter-next', {
  expectedCheckpointRoot: checkpoint.checkpointRoot,
  expectedJournalRoot: checkpoint.journalRoot,
  verifyReference: true,
});
```

The active store keeps the original session ID, revisions and receipt roots.
Request IDs in the archive continue to return their exact earlier receipts.
The original directory and the continuation each have an independent writer
lock. The caller selects which directory receives future commands.

On reopen, the native writer validates the original initialization root. The
host admits the pinned manifest, exact archive bytes, receipt chain, active
journal and caller's pins under the writer lock. The VM then validates the
complete checkpoint state against the state root bound by the manifest and
replays the active journal. The restore peer reads exact Number bits back after
loading.
Verification reports `checkpointRestored`, `archivedPrefixBindingVerified`
and `replayedSuffixCommands`. `nativeSuffixReplayVerified` and
`referenceSuffixReplayVerified` describe verification of the active segment.
Keep the original store or full-prefix backup for independent execution of the
archived commands.

The scalar profile supports Number, Truth and bounded Unicode-scalar Text
without NUL characters, with the default v2 root or explicit v3 candidate root.
Its native restore frame is limited to 2 MiB. The first rollover uses
`rcl.session-checkpoint.v2-candidate`. Subsequent rollovers use
`rcl.session-checkpoint.v3-candidate` and bind the ordered archive segments and
their join points. The earlier v1 candidate uses full archive replay to recover
Number sign bits.

The candidate accepts up to four archived segments and one active segment.
Each segment has a 64 MiB and 10,000-command limit. A rollover copies the
archived bytes and exports a new directory. Checkpointed history pages and
backups carry distinct candidate formats. Backup verification for a
continuation requires its original trusted `expectedCheckpointRoot` in addition
to any optional backup or head pins.

A program that declares a Sequence facet uses the
`rcl.session-checkpoint.v4-candidate` manifest. The supported state contains
Number, Truth, Text and nested Sequences of those values. The manifest binds
the ordered exact archive bytes and the native RCP1 state frame. That frame
preserves IEEE-754 bits, including negative zero inside Sequences, and exact
UTF-8 Text. It admits up to 2 MiB, 65,536 values, and 32 nested levels beyond
the facet value. Text is at most 1 MiB per value and excludes NUL. AST values,
compiler-specific objects and typed records in a Sequence use ordinary replay.

On restoration the host reads the frame back from the native VM and compares
its exact bytes. With reference verification enabled, export also compares
the native and reference frames. The checkpoint root binds the Number sign
bits that the semantic state root normalizes. The existing journal root
algorithms, receipt formats and CLI commands apply to this profile.

```text
rcl session checkpoint ./counter-state ./counter-next --expected-root <trusted-journal-root>
rcl session inspect ./counter-next --expected-checkpoint-root <trusted-checkpoint-root>
rcl session verify ./counter-next --expected-checkpoint-root <trusted-checkpoint-root> --reference
rcl session checkpoint ./counter-next ./counter-later --expected-checkpoint-root <trusted-checkpoint-root> --expected-root <trusted-current-head>
```

## Paginated committed history

`session.history({ fromRevision: 1, limit: 100, expectedJournalRoot })` queues a
consistent page with invocations and backups. It returns full command receipts
that this writer has replayed or acknowledged, including forecast receipts but
without additional entries for idempotent retries. Entries are detached copies;
reading leaves the journal bytes intact. Queries use the writer's admitted
history, including archived receipts when opening a checkpoint continuation.

The `rcl.session-history-page.v1` result includes the current revision/head/state
root, `previousRoot` immediately before the page, `entries`, `nextRevision` or
null, and `pageRoot` over all other result fields. Receipt roots continue from
previousRoot. Reuse the returned journalRoot as expectedJournalRoot for later
pages; a concurrent committed operation then rejects the stale pin instead of
silently combining pages from different heads. A page root computed from the
page is a consistency checksum, not an independently trusted history anchor.

Revisions begin at 1; genesis has no command receipts. A request at current
revision plus one returns an empty terminal page. Larger offsets reject. The
page limit is 1 through 1000, default 100. The writer remains usable after an
invalid option or stale pin. Pages cover the full admitted receipt chain,
including archived segments in checkpointed sessions.

## CLI and example

```text
rcl session init examples/sessions/governed-counter.rcl ./counter-state
rcl session invoke ./counter-state examples/sessions/increment-command.json
rcl session inspect ./counter-state
rcl session history ./counter-state --from-revision 1 --limit 100 --expected-root <trusted-journal-root>
rcl session verify ./counter-state --reference
rcl session backup ./counter-state ./counter-backup --expected-root <trusted-journal-root>
rcl session backup-verify ./counter-backup --expected-backup-root <trusted-backup-root> --reference
rcl session inspect ./counter-state --expected-root <trusted-journal-root> --minimum-revision 1
rcl session compile examples/sessions/governed-counter.rcl ./counter-session.rbc
node examples/sessions/persistent-counter-demo.mjs
```

The command file's expectedRevision must match the observed current revision for
a new request. session compile uses the RCL-authored native compiler by default;
--bootstrap selects the bootstrap implementation explicitly. The output is
created without overwriting an existing artifact. For an incomplete tail use
session recover <directory> --repair-incomplete-tail.

inspect, verify, invoke and recover accept --expected-root <lowercase-sha256> and
--minimum-revision <nonnegative-safe-integer>, matching the API's
expectedJournalRoot and minimumRevision. Keep these anchors outside the session
directory in a trusted application or record. Checking a root read from the same
possibly rolled-back history does not supply an independent anchor. Pins refer
to the current complete prefix before an invocation or incomplete-tail repair.
These four operations, history, checkpoint and backup/backup-verify also accept
--reference for independent reference replay. backup-verify additionally accepts
--expected-backup-root; it is rejected for other operations.
Only history accepts --from-revision and --limit.
Unknown, duplicate, malformed or operation-inappropriate flags fail before any
native execution or storage mutation; --bootstrap belongs only to compile and
--repair-incomplete-tail belongs only to recover.

The [2026-10-12 maintenance evidence](../maintenance/session-integrity-2026-10-12.json)
records these integrity fixes at package 2.0.0. The original
[release verification](verification.json) remains a frozen record of its tested source.

The C embedding ABI adds rclvm_instance_session_initialize and
rclvm_instance_session_step with RclVmInputV1 observations. Existing run/reset and
provider ABIs remain available. The native daemon adds INIT and STEP to its
existing protocol. Session entries, input declarations and warrant refresh use
RBC 1.3 opcodes 45–47 and the independent session flag 4. Legacy programs continue
to emit RBC 1.1/1.2 when none of these new features is needed. State-root v2 and
the typed-reference ABI are unchanged independent contracts.

## Bounded rewrite checks

Use `checkSessionRewrite(originalSource, candidateSource, plan)` before adopting
a rewrite of a deterministic governed session. Both arguments are trusted RCL
source strings. The check runs both versions in the reference and native
sessions, with fresh state for each scenario. It requires the native session
daemon. It does not write a journal or change the active program.

To try the included example, run the following from the repository root.

```sh
node scripts/check-session-rewrite.mjs examples/sessions/governed-counter.rcl examples/sessions/governed-counter.rcl examples/sessions/counter-rewrite.json
```

Replace the second path with a candidate. Changing only the witness string
in the increment rule reports `transition.witnesses` even if counter values
agree. A plan is either a JSON array of 1–1000 session commands or an object
with an `alphabet` of commands and an integer `depth` from 1 to 8. Commands
use `rule`, optional `mode` and optional `inputs`. Enumeration visits the
Cartesian product in alphabet order and checks every prefix. Plans exceeding
64 complete words are rejected. The example checks 16 two-command scenarios.

The report records hashes of both sources and the parsed plan. Step zero
compares initial state. Later steps compare state, roots, status and transition
records, including actor, authority, changes and witnesses. Only authority
denials and invariant failures count as expected rejections. A projection,
rejection or false guard must preserve the prior state. Source identities may
differ. The first discrepancy identifies a one-based scenario and the fields
that changed, without dumping input or state values.

The CLI exits with 0 for agreement, 2 for a difference and 1 for an incomplete
check, including invalid inputs, backend disagreement or execution failure.
Agreement is evidence for the observed commands only. Untested inputs, rules
and states may still differ. This is neither a proof of universal equivalence
nor a check of host effects.

### Optional byte comparison

The Rattle-inspired adapter accepts `--antt-byte ABSOLUTE_PATH` after the plan.
Supply a trusted local AnTT byte judge compatible with the paired-byte protocol.
No executable is bundled or downloaded by the checker. The judge sees the
complete observations, including private state. The API's optional fourth
argument `{ observe }` likewise receives detached copies of both observations.

The CLI encodes each observation as sorted-key JSON in UTF-8, prefixes a
little-endian 32-bit byte length and pads the shorter side with zeros. It
interleaves the two sides and sends blocks of up to 196608 pairs on standard
input. The judge must return exit 0 with `YES N` for N equal pairs or exit 2
with `NO block K` for a mismatch. Protocol failures and disagreements with
the structured comparison stop the check. Byte equality alone does not
establish correctness of the RCL compiler or the chosen observations.

### Derive probes from the original rules

```sh
node scripts/check-session-rewrite.mjs examples/sessions/governed-counter.rcl examples/sessions/governed-counter.rcl --derive
```

The API equivalent is `checkSessionRewrite(original, candidate, { derive: true })`.
Use `deriveSessionObligations(original)` to inspect the compiled guard,
matching warrants, proposed writes, invariants and witnesses, and the exact
commands that the checker will try. Treat this detailed output as source data.
The comparison report includes only the probe hash, counts and first mismatch
metadata. The probe hash binds the generated plan to the report.

Each probe starts from a fresh session. The generator tries default inputs,
typed samples, projections, literal comparisons and simple integer boundaries
around proposed writes of the form `initialFacet +/- numericInput`. It also
looks for rules that write facets read by conditional warrants and schedules
one or two of these rules before the protected operation. These are attempted
paths. A guard may prevent a planned operation from running. No rule, or more
than 64 independent probes, is an error. Supply an explicit plan for larger
programs, nested dependencies or more precise coverage.

### Structural checks for sequence folds

```sh
node scripts/check-session-rewrite.mjs --sequence original.rcl candidate.rcl walk
node scripts/check-session-rewrite.mjs --propose original.rcl walk
```

`checkSequenceRewrite(original, candidate, entry)` checks a narrow induction
argument on the compiled expressions of the named reckoning. It does not
execute either program. The default entry is `walk`. The current profile
accepts `walk` or `fold_*` entries returning Sequence with a Sequence and
Number as their first two arguments. Helper names are restricted to
`stageN`, `pmc_resultN` (numeric N) and `fold_*` to avoid builtin collisions.

For an immutable sequence xs and a safe integer i between zero and its
length, the rank is `length(xs) - i`. The lazy exit must test
`i >= length(xs)`. At zero rank, the two expanded exit expressions must
coincide. At positive rank, all reads must use xs and i. After substitution
through acyclic helpers both tail calls must preserve xs, advance i by one
and have identical expressions for every next argument. This reduces agreement
to a smaller rank. Ordered terms are compared structurally without assuming
that floating-point operations can be reassociated. The traversal includes
eager arguments even when a helper discards them.

A conditional match assumes well-typed data, finite total primitive operations
and sufficient resources in both versions. It covers only the named fold at
equal arguments. It excludes entry call sites, other rules, stack and
allocation limits, native lowering and machine instructions. An unsupported
shape, budget exhaustion or different normal forms yield `unknown`. This
does not imply a counterexample. Compiler errors propagate to the caller.

`proposeSequenceRewrite(source, entry)` factors repeated direct reads in
a guarded step into one argument to a fresh helper. It checks the generated
source again and compares static RBC instruction counts. A strictly smaller
candidate gets `review-candidate`. Ties and increases get `keep-original`.
Static size cannot predict wall time. The proposal CLI prints the candidate
source in JSON, which can contain sensitive data. It never installs a change.
Use ordinary native execution and workload measurements before applying one.
The structural and proposal commands return exit 1 for unknowns and failures.
They do not use the optional byte judge.
