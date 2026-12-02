import { MessagePort } from 'node:worker_threads';

const post = MessagePort.prototype.postMessage;
const waitWord = new Int32Array(new SharedArrayBuffer(4));
MessagePort.prototype.postMessage = function (message, ...options) {
  const delivered = post.call(this, message, ...options);
  if (message?.type === 'execute' || (message?.type === 'write' && Buffer.from(message.bytes).toString('utf8').startsWith('COMPILE\t'))) {
    Atomics.wait(waitWord, 0, 0, 15_000);
  }
  return delivered;
};
