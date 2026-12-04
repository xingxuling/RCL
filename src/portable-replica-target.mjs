import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { publishBytecode } from './native-bytecode-output.mjs';
import { createPortableHttpTarget } from './portable-http-target.mjs';
import { ensureBoundCompilerOutputIsSeparate } from './native-vm.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function withInputSnapshot(file, operation) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-replica-input-'));
  try {
    const snapshot = path.join(directory, 'input');
    fs.copyFileSync(file, snapshot);
    return operation(snapshot);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

function disposePeers(peers) {
  const errors = [];
  for (const peer of peers) {
    try { peer.dispose(); }
    catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'RCL_REPLICA_DISPOSAL_FAILED');
}

/** Two local native workers with independent HTTP requests and matching receipts. */
export function createPortableReplicaTarget({ host = 'windows' } = {}) {
  const openPeer = () => createPortableHttpTarget({ host });
  const peers = [];
  try {
    peers.push(openPeer());
    peers.push(openPeer());
    if (peers[0].binding.workerPid === peers[1].binding.workerPid) throw new Error('RCL_REPLICA_WORKERS_NOT_DISTINCT');
  } catch (error) {
    try { disposePeers(peers); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], error.message); }
    throw error;
  }
  const initialPids = peers.map(peer => peer.binding.workerPid);
  let executions = 0;
  function executeSnapshot(snapshot, sourceRoot) {
    const started = performance.now();
    const [left, right] = peers.map(peer => peer.execute(snapshot, sourceRoot));
    if (left.result.stateRoot !== right.result.stateRoot || left.result.sourceRoot !== right.result.sourceRoot
        || JSON.stringify(left.result.history) !== JSON.stringify(right.result.history)
        || JSON.stringify(left.result.projections) !== JSON.stringify(right.result.projections)) {
      throw new Error('RCL_REPLICA_EXECUTION_DISAGREEMENT');
    }
    executions++;
    return { result: left.result, ms: performance.now() - started, replicaPids: peers.map(peer => peer.binding.workerPid), replicaExecutions: 2 };
  }
  return {
    environment: 'distributed-runtime',
    binding: { ...peers[0].binding, context: 'distributed-runtime', execution: 'Two independent native RCL workers with checked HTTP result quorum',
      transport: 'TWO_HTTP_LOOPBACK_WORKERS', workerPids: initialPids, multiHostClaimed: false },
    compile(source, output) {
      ensureBoundCompilerOutputIsSeparate(output, source, peers[0].binding);
      const started = performance.now();
      const [left, right] = withInputSnapshot(source, snapshot => peers.map(peer => peer.compile(snapshot)));
      if (!left.bytecode.equals(right.bytecode)) throw new Error('RCL_REPLICA_COMPILER_DISAGREEMENT');
      ensureBoundCompilerOutputIsSeparate(output, source, peers[0].binding);
      publishBytecode(output, left.bytecode);
      return { bytecode: left.bytecode, ms: performance.now() - started };
    },
    execute(file, sourceRoot) {
      return withInputSnapshot(file, snapshot => executeSnapshot(snapshot, sourceRoot));
    },
    verifyPeerRecovery(file, sourceRoot) {
      const lost = peers[1].binding.workerPid;
      peers[1].dispose();
      let terminalObserved = false;
      try { peers[1].inspectHealth(); }
      catch (error) { if (!/PROTOCOL|fetch|connect|ECONN/u.test(error.message)) throw error; terminalObserved = true; }
      if (!terminalObserved) throw new Error('RCL_REPLICA_PEER_TERMINATION_NOT_OBSERVED');
      peers[1] = openPeer();
      if (peers[1].binding.workerPid === lost) throw new Error('RCL_REPLICA_NEW_PEER_ID_REQUIRED');
      return withInputSnapshot(file, snapshot => {
        const replay = executeSnapshot(snapshot, sourceRoot);
        return { status: 'PASS', terminalObserved, lostPid: lost, newPid: peers[1].binding.workerPid,
          artifactHash: sha256(fs.readFileSync(snapshot)), stateRoot: replay.result.stateRoot,
          sourceRoot: replay.result.sourceRoot, replicaPids: replay.replicaPids };
      });
    },
    inspectReplicas() { return { pids: peers.map(peer => peer.binding.workerPid), executions, health: peers.map(peer => peer.inspectHealth().ok) }; },
    dispose() { disposePeers(peers); },
  };
}
