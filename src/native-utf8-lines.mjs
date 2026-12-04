import { decodeUtf8 } from './utf8-file.mjs';

/** Read bounded LF or CRLF frames from an unencoded native stdout stream. */
export function readNativeUtf8Lines(stream, { maxLineBytes, invalidCode, limitCode, onLine, onError }) {
  let chunks = [];
  let lineBytes = 0;
  let closed = false;

  function close() {
    closed = true;
    chunks = [];
    lineBytes = 0;
    stream.off('data', consume);
  }

  function append(part) {
    lineBytes += part.length;
    if (lineBytes > maxLineBytes) {
      throw Object.assign(new Error(limitCode), { code: limitCode });
    }
    chunks.push(part);
  }

  function consume(bytes) {
    if (closed) return;
    try {
      let start = 0;
      for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
        append(bytes.subarray(start, end));
        const line = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, lineBytes);
        chunks = [];
        lineBytes = 0;
        start = end + 1;
        const body = line.at(-1) === 0x0d ? line.subarray(0, -1) : line;
        onLine(decodeUtf8(body, invalidCode));
        if (closed) return;
      }
      if (start < bytes.length) append(bytes.subarray(start));
    } catch (error) {
      close();
      onError(error);
    }
  }

  stream.on('data', consume);
  return { close };
}
