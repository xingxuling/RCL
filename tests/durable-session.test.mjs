import test from 'node:test';
import { resultIdentityForRecord } from './fixtures/durable-history-identities.mjs';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { openDurableRealitySession, verifyDurableRealitySession } from '../src/durable-session.mjs';
import { semanticStateRootV2Stable as root } from '../src/semantic-state-root-v2.mjs';

const source = fs.readFileSync(new URL('../examples/sessions/governed-counter.rcl', import.meta.url), 'utf8');
const cli = fileURLToPath(new URL('../src/reality-hub-cli.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('../examples/sessions/governed-counter.rcl', import.meta.url));
const moduleUrl = new URL('../src/durable-session.mjs', import.meta.url).href;
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-durable-test-'));
const first = { requestId: 'one', expectedRevision: 0, rule: 'increment', inputs: { 'event.delta': 3, 'event.label': 'persisted' } };

test('restart replays native transactions and an acknowledged request retries without duplication', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source, verifyReference: true });
    const saved = await session.invoke(first);
    const snapshot = session.snapshot();
    await session.close();
    session = await openDurableRealitySession(directory, { expectedJournalRoot: snapshot.journalRoot, minimumRevision: 1, verifyReference: true });
    assert.notEqual(session.snapshot().native.processId, snapshot.native.processId);
    assert.equal(session.snapshot().stateRoot, snapshot.stateRoot);
    const retried = await session.invoke(first);
    assert.equal(retried.replayed, true);
    assert.deepEqual(retried.receipt, saved.receipt);
    assert.equal(session.snapshot().revision, 1);
    await assert.rejects(session.invoke({ ...first, inputs: { 'event.delta': 4 } }), error => error.code === 'RCL_SESSION_IDEMPOTENCY_CONFLICT');
    await assert.rejects(session.invoke({ ...first, requestId: 'new' }), error => error.code === 'RCL_SESSION_REVISION_CONFLICT');
    await session.close(); session = null;
    assert.equal((await verifyDurableRealitySession(directory, { verifyReference: true })).status, 'PASS');
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('snapshot holds the committed state while the native result is being journaled', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source, verifyReference: true });
    const genesis = session.snapshot();
    let inconsistent;
    const observer = createHook({
      before() {
        if (inconsistent) return;
        const { revision, journalRoot, stateRoot, state } = session.snapshot();
        if (revision === 0 && (journalRoot !== genesis.journalRoot || stateRoot !== genesis.stateRoot
            || state['counter.value'] !== genesis.state['counter.value'])) {
          inconsistent = { revision, journalRoot, stateRoot, counter: state['counter.value'] };
        }
      },
    });
    observer.enable();
    let saved;
    try { saved = await session.invoke(first); }
    finally { observer.disable(); }
    assert.equal(inconsistent, undefined);
    const committed = session.snapshot();
    assert.equal(committed.revision, 1);
    assert.equal(committed.journalRoot, saved.receipt.root);
    assert.equal(committed.stateRoot, saved.receipt.afterStateRoot);
    assert.deepEqual(committed.state, saved.result.state);
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a live OS writer lock excludes another writer and is reusable after close', async () => {
  const directory = temp(); let owner, next;
  try {
    owner = await openDurableRealitySession(directory, { source });
    await assert.rejects(openDurableRealitySession(directory), error => error.code === 'RCL_SESSION_WRITER_BUSY_OR_LOCK_INVALID');
    await owner.close(); owner = null;
    next = await openDurableRealitySession(directory);
    assert.equal(next.snapshot().revision, 0);
  } finally { await owner?.close(); await next?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a killed real writer releases its OS lock and preserves the acknowledged command', { timeout: 15_000 }, async () => {
  const directory = temp(); let recovered;
  const code = `import fs from 'node:fs'; import {openDurableRealitySession} from ${JSON.stringify(moduleUrl)};
    const session=await openDurableRealitySession(process.argv[1],{source:fs.readFileSync(process.argv[2],'utf8')});
    await session.invoke(${JSON.stringify(first)}); console.log(JSON.stringify(session.snapshot())); setInterval(()=>{},1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, directory, fixture], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const acknowledged = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Writer did not acknowledge: ' + stderr)), 5000);
      child.stdout.on('data', chunk => { stdout += chunk; if (stdout.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(stdout.trim())); } });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Writer exited: ' + stderr)); });
    });
    const exited = once(child, 'exit'); child.kill(); await exited;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { recovered = await openDurableRealitySession(directory); break; }
      catch (error) { if (error.code !== 'RCL_SESSION_WRITER_BUSY_OR_LOCK_INVALID') throw error; await new Promise(resolve => setTimeout(resolve, 25)); }
    }
    assert.ok(recovered, 'Writer OS lock must be released after its owner/pipe dies');
    assert.equal(recovered.snapshot().stateRoot, acknowledged.stateRoot);
    assert.equal(recovered.snapshot().revision, 1);
    assert.equal((await recovered.invoke(first)).replayed, true);
  } finally { child.kill(); await recovered?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an incomplete tail requires explicit recovery and its bytes are retained separately', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    await session.invoke(first); const snapshot = session.snapshot(); await session.close(); session = null;
    const journal = path.join(directory, 'journal.jsonl');
    const bytes = fs.readFileSync(journal);
    const tail = Buffer.from('{"format":"interrupted-write'); fs.appendFileSync(journal, tail);
    await assert.rejects(openDurableRealitySession(directory), error => error.code === 'RCL_SESSION_INCOMPLETE_TAIL');
    assert.ok(fs.readFileSync(journal).equals(Buffer.concat([bytes, tail])));
    session = await openDurableRealitySession(directory, { repairIncompleteTail: true, expectedJournalRoot: snapshot.journalRoot });
    assert.equal(session.snapshot().stateRoot, snapshot.stateRoot);
    const recovery = session.snapshot().recovery;
    const originalRecovery = { ...recovery };
    assert.equal(recovery.discardedIncompleteBytes, tail.length);
    assert.ok(fs.readFileSync(recovery.backupPath).equals(tail));
    recovery.discardedIncompleteBytes = 0;
    recovery.backupPath = journal;
    assert.deepEqual(session.snapshot().recovery, originalRecovery);
    assert.ok(fs.readFileSync(journal).equals(bytes));
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('tail repair leaves a journal that changed after replay intact', async () => {
  const directory = temp(); let session;
  const open = fs.openSync;
  try {
    const journal = path.join(directory, 'journal.jsonl');
    session = await openDurableRealitySession(directory, { source });
    await session.invoke(first);
    const { journalRoot } = session.snapshot();
    await session.close(); session = null;
    const prefix = fs.readFileSync(journal), firstTail = Buffer.from('{"format":"partial');
    const later = Buffer.from('-write');
    fs.appendFileSync(journal, firstTail);
    let changed = false;
    fs.openSync = (file, flags, ...args) => {
      if (file === journal && flags === 'r+' && !changed) {
        changed = true;
        fs.appendFileSync(journal, later);
      }
      return open(file, flags, ...args);
    };
    const options = { repairIncompleteTail: true, expectedJournalRoot: journalRoot };
    await assert.rejects(openDurableRealitySession(directory, options), error => error.code === 'RCL_SESSION_RECOVERY_SOURCE_CHANGED');
    fs.openSync = open;
    assert.equal(changed, true);
    assert.deepEqual(fs.readFileSync(journal), Buffer.concat([prefix, firstTail, later]));
    assert.equal(fs.readdirSync(directory).some(name => name.startsWith('recovery-tail-')), false);
    session = await openDurableRealitySession(directory, options);
    assert.deepEqual(fs.readFileSync(session.snapshot().recovery.backupPath), Buffer.concat([firstTail, later]));
    assert.deepEqual(fs.readFileSync(journal), prefix);
  } finally { fs.openSync = open; await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('journal decoding respects the record cap, strict UTF-8 and initial BOM', async () => {
  const directory = temp(); let session;
  try {
    const journal = path.join(directory, 'journal.jsonl');
    session = await openDurableRealitySession(directory, { source });
    await session.invoke(first);
    const { journalRoot } = session.snapshot();
    await session.close(); session = null;
    const original = fs.readFileSync(journal), bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const options = { expectedJournalRoot: journalRoot };
    fs.writeFileSync(journal, Buffer.concat([bom, original]));
    session = await openDurableRealitySession(directory, options);
    assert.deepEqual(session.snapshot().journalRoot, journalRoot);
    await session.close(); session = null;

    const firstLineEnd = original.indexOf(10) + 1;
    fs.writeFileSync(journal, Buffer.concat([original.subarray(0, firstLineEnd), bom, original.subarray(firstLineEnd)]));
    await assert.rejects(openDurableRealitySession(directory, options), error => error.code === 'RCL_SESSION_JOURNAL_JSON_INVALID');
    fs.writeFileSync(journal, Buffer.concat([original, Buffer.from([0x22, 0xc3, 0x22, 10])]));
    await assert.rejects(openDurableRealitySession(directory, options), error => error.code === 'RCL_SESSION_JOURNAL_UTF8_INVALID');
    fs.writeFileSync(journal, Buffer.concat([original, Buffer.from('{}\n'.repeat(10000))]));
    await assert.rejects(openDurableRealitySession(directory, options), error => error.code === 'RCL_SESSION_JOURNAL_GENESIS_OR_LIMIT_INVALID');
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('valid recomputed hashes cannot substitute for native semantic replay', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source }); await session.invoke(first); await session.close(); session = null;
    const journal = path.join(directory, 'journal.jsonl');
    const records = fs.readFileSync(journal, 'utf8').trim().split('\n').map(JSON.parse);
    const record = records[1];
    record.result.state['counter.value'] = 50;
    record.result.afterRoot = root(record.result.state);
    record.afterStateRoot = record.result.afterRoot; record.resultRoot = resultIdentityForRecord(record);
    const { root: ignored, ...core } = record; record.root = root(core);
    fs.writeFileSync(journal, records.map(value => JSON.stringify(value)).join('\n') + '\n');
    await assert.rejects(openDurableRealitySession(directory), error => error.code === 'RCL_SESSION_REPLAY_MISMATCH');
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('rejected rules do not append state, inputs or journal records', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    const initial = session.snapshot();
    const bytes = fs.readFileSync(path.join(directory, 'journal.jsonl'));
    await assert.rejects(session.invoke({ ...first, inputs: { 'event.delta': -1 } }));
    assert.equal(session.snapshot().stateRoot, initial.stateRoot);
    assert.equal(session.snapshot().journalRoot, initial.journalRoot);
    assert.ok(bytes.equals(fs.readFileSync(path.join(directory, 'journal.jsonl'))));
    assert.equal((await session.invoke(first)).result.state['counter.value'], 3);
    assert.equal(session.snapshot().revision, 1, 'A normal preserve rejection leaves the writer reusable');
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an invalid Unicode request ID cannot advance or close a durable writer', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    const before = session.snapshot(), journal = path.join(directory, 'journal.jsonl');
    const retained = fs.readFileSync(journal);
    for (const requestId of ['\uD800', '\uDFFF']) {
      await assert.rejects(session.invoke({ ...first, requestId }), { code: 'RCL_SESSION_REQUEST_ID_REQUIRED' });
      assert.deepEqual(session.snapshot(), before);
      assert.deepEqual(fs.readFileSync(journal), retained);
    }
    const accepted = { ...first, requestId: '计数😀' };
    const saved = await session.invoke(accepted);
    assert.equal(saved.receipt.requestId, accepted.requestId);
    assert.equal(session.snapshot().native.processId, before.native.processId);
    await session.close();
    session = await openDurableRealitySession(directory, { expectedJournalRoot: saved.receipt.root });
    const retried = await session.invoke(accepted);
    assert.equal(retried.replayed, true);
    assert.deepEqual(retried.receipt, saved.receipt);
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a partial initialization write removes only the unfinished new asset and permits retry', async () => {
  const directory = temp();
  const open = fs.openSync, writeFile = fs.writeFileSync, write = fs.writeSync;
  try {
    for (const name of ['source.rcl', 'journal.jsonl']) {
      const storage = path.join(directory, name), failingFile = path.join(storage, name);
      let failedFd;
      fs.openSync = (file, flags, ...options) => {
        const fd = open(file, flags, ...options);
        if (file === failingFile && flags === 'wx') failedFd = fd;
        return fd;
      };
      fs.writeFileSync = (file, bytes, ...options) => {
        if (name === 'source.rcl' && typeof file === 'number' && file === failedFd) {
          writeFile(file, bytes.subarray(0, 4), ...options);
          throw Object.assign(new Error('partial asset write'), { code: 'ENOSPC' });
        }
        return writeFile(file, bytes, ...options);
      };
      fs.writeSync = (fd, bytes, offset, length, ...options) => {
        if (name === 'journal.jsonl' && fd === failedFd) {
          if (offset > 0) throw Object.assign(new Error('partial genesis write'), { code: 'ENOSPC' });
          return write(fd, bytes, offset, 4, ...options);
        }
        return write(fd, bytes, offset, length, ...options);
      };
      try { await assert.rejects(openDurableRealitySession(storage, { source }), { code: 'ENOSPC' }); }
      finally { fs.openSync = open; fs.writeFileSync = writeFile; fs.writeSync = write; }
      assert.ok(Number.isInteger(failedFd));
      assert.equal(fs.existsSync(failingFile), false);
      if (name === 'journal.jsonl') assert.equal(fs.readFileSync(path.join(storage, 'source.rcl'), 'utf8'), source);

      const retried = await openDurableRealitySession(storage, { source });
      try {
        assert.equal(retried.snapshot().revision, 0);
        assert.equal((await retried.invoke(first)).result.state['counter.value'], 3);
      } finally { await retried.close(); }
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a partial journal append rejects queued work and preserves the committed prefix for explicit recovery', async () => {
  const directory = temp();
  const open = fs.openSync, write = fs.writeSync;
  let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    const saved = await session.invoke(first);
    const journal = path.join(directory, 'journal.jsonl'), prefix = fs.readFileSync(journal);
    const second = { ...first, requestId: 'two', expectedRevision: 1 };
    let appendFd;
    fs.openSync = (file, flags, ...options) => {
      const fd = open(file, flags, ...options);
      if (file === journal && typeof flags === 'number' && (flags & fs.constants.O_APPEND)) appendFd = fd;
      return fd;
    };
    fs.writeSync = (fd, bytes, offset, length, ...options) => {
      if (fd !== appendFd) return write(fd, bytes, offset, length, ...options);
      if (offset > 0) throw Object.assign(new Error('journal append stopped'), { code: 'ENOSPC' });
      return write(fd, bytes, offset, 16, ...options);
    };
    try {
      const failed = session.invoke(second);
      const queued = session.invoke({ ...first, requestId: 'three', expectedRevision: 2 });
      await Promise.all([
        assert.rejects(failed, { code: 'RCL_SESSION_DURABILITY_UNCERTAIN' }),
        assert.rejects(queued, { code: 'RCL_SESSION_DURABILITY_UNCERTAIN' }),
      ]);
    } finally { fs.openSync = open; fs.writeSync = write; }
    const partial = fs.readFileSync(journal);
    assert.deepEqual(partial.subarray(0, prefix.length), prefix);
    assert.equal(partial.length, prefix.length + 16);
    await session.close(); session = null;
    await assert.rejects(openDurableRealitySession(directory), { code: 'RCL_SESSION_INCOMPLETE_TAIL' });
    session = await openDurableRealitySession(directory, { repairIncompleteTail: true, expectedJournalRoot: saved.receipt.root });
    assert.deepEqual(fs.readFileSync(session.snapshot().recovery.backupPath), partial.subarray(prefix.length));
    assert.deepEqual(fs.readFileSync(journal), prefix);
    assert.equal((await session.invoke(second)).result.state['counter.value'], 6);
    assert.equal(session.snapshot().revision, 2);
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a fully written but unacknowledged command retries exactly once after native replay', async () => {
  const directory = temp(), open = fs.openSync, sync = fs.fsyncSync;
  let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    const journal = path.join(directory, 'journal.jsonl');
    let appendFd;
    fs.openSync = (file, flags, ...options) => {
      const fd = open(file, flags, ...options);
      if (file === journal && typeof flags === 'number' && (flags & fs.constants.O_APPEND)) appendFd = fd;
      return fd;
    };
    fs.fsyncSync = fd => {
      sync(fd);
      if (fd === appendFd) throw Object.assign(new Error('journal synchronization status lost'), { code: 'EIO' });
    };
    try { await assert.rejects(session.invoke(first), { code: 'RCL_SESSION_DURABILITY_UNCERTAIN' }); }
    finally { fs.openSync = open; fs.fsyncSync = sync; }
    await session.close(); session = null;
    const recorded = fs.readFileSync(journal);
    assert.equal(recorded.at(-1), 0x0a);
    const [, receipt] = recorded.toString('utf8').trimEnd().split('\n').map(JSON.parse);
    session = await openDurableRealitySession(directory, { expectedJournalRoot: receipt.root, minimumRevision: 1 });
    const retried = await session.invoke(first);
    assert.equal(retried.replayed, true);
    assert.deepEqual(retried.receipt, receipt);
    assert.equal(retried.result.state['counter.value'], 3);
    assert.deepEqual(fs.readFileSync(journal), recorded);
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a journal disappearing during append is not recreated around a new command', async () => {
  const directory = temp(), open = fs.openSync;
  let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    const saved = await session.invoke(first);
    const journal = path.join(directory, 'journal.jsonl'), moved = path.join(directory, 'journal.saved');
    const previous = fs.readFileSync(journal);
    const next = { ...first, requestId: 'two', expectedRevision: 1 };
    fs.openSync = (file, flags, ...options) => {
      if (file === journal && (flags === 'a' || (typeof flags === 'number' && (flags & fs.constants.O_APPEND)))) {
        fs.renameSync(journal, moved);
      }
      return open(file, flags, ...options);
    };
    try { await assert.rejects(session.invoke(next), { code: 'RCL_SESSION_DURABILITY_UNCERTAIN' }); }
    finally { fs.openSync = open; }
    assert.equal(fs.existsSync(journal), false);
    assert.deepEqual(fs.readFileSync(moved), previous);
    await session.close(); session = null;
    fs.renameSync(moved, journal);
    session = await openDurableRealitySession(directory, { expectedJournalRoot: saved.receipt.root });
    assert.equal((await session.invoke(next)).result.state['counter.value'], 6);
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a same-length journal edit during a live session is detected before any new bytes are appended', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source });
    await session.invoke(first);
    const journal = path.join(directory, 'journal.jsonl');
    const edited = fs.readFileSync(journal);
    edited[10] = edited[10] === 0x61 ? 0x62 : 0x61;
    fs.writeFileSync(journal, edited);
    await assert.rejects(session.invoke({ ...first, requestId: 'two', expectedRevision: 1 }), error => {
      assert.equal(error.code, 'RCL_SESSION_DURABILITY_UNCERTAIN');
      assert.equal(error.details.cause, 'RCL_SESSION_JOURNAL_SOURCE_CHANGED');
      return true;
    });
    assert.deepEqual(fs.readFileSync(journal), edited);
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('an externally pinned head/revision detects an otherwise valid history truncation', async () => {
  const directory = temp(); let session;
  try {
    session = await openDurableRealitySession(directory, { source }); await session.invoke(first);
    await session.invoke({ ...first, requestId: 'two', expectedRevision: 1 }); const snapshot = session.snapshot(); await session.close(); session = null;
    const journal = path.join(directory, 'journal.jsonl');
    const lines = fs.readFileSync(journal, 'utf8').trim().split('\n'); fs.writeFileSync(journal, lines.slice(0, 2).join('\n') + '\n');
    await assert.rejects(openDurableRealitySession(directory, { minimumRevision: 2 }), error => error.code === 'RCL_SESSION_REVISION_ROLLBACK');
    await assert.rejects(openDurableRealitySession(directory, { expectedJournalRoot: snapshot.journalRoot }), error => error.code === 'RCL_SESSION_EXPECTED_HEAD_MISMATCH');
  } finally { await session?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('public CLI persists and retries commands through separate real processes', () => {
  const directory = temp();
  const storage = path.join(directory, 'storage'), command = path.join(directory, 'command.json');
  const run = args => {
    const result = spawnSync(process.execPath, [cli, 'session', ...args], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
    assert.equal(result.status, 0, result.stderr + result.stdout); return JSON.parse(result.stdout);
  };
  try {
    fs.writeFileSync(command, JSON.stringify(first));
    assert.equal(run(['init', fixture, storage]).revision, 0);
    assert.equal(run(['invoke', storage, command]).result.state['counter.value'], 3);
    assert.equal(run(['invoke', storage, command]).replayed, true);
    assert.equal(run(['inspect', storage]).revision, 1);
    assert.equal(run(['verify', storage, '--reference']).referenceReplayVerified, true);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
