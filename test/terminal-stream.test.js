import test from 'node:test';
import assert from 'node:assert/strict';
import { createTerminalStream, decodeTerminalSocketMessage } from '../public/terminal-stream.js';
import { encodeBinaryOutputFrame } from '../src/terminal-connection.js';

test('switch ignores delayed old output including a reset, and a gap requires a fresh snapshot', () => {
  const stream = createTerminalStream('2');
  const frame = (flowId, epoch, seq, data, reset = false) => ({ type: 'terminalOutput', flowId, epoch, seq, data, reset });
  assert.equal(stream.accept(frame('1', 1, 2, '\x1bc', true)), null);
  assert.equal(stream.accept(frame('2', 2, 2, '\x1bc', true)).reset, true);
  assert.equal(stream.accept(frame('2', 2, 5, 'abc')).data, 'abc');
  assert.equal(stream.accept(frame('2', 2, 5, 'abc')), null);
  assert.throws(() => stream.accept(frame('2', 2, 9, 'gap')), /同步/);
  assert.equal(stream.accept(frame('2', 3, 2, '\x1bc', true)).reset, true);
  assert.equal(stream.accept(frame('2', 2, 8, 'old')), null);
  assert.equal(stream.accept(frame('2', 3, 5, 'new')).data, 'new');
});

test('binary protocol v2 encodes and decodes ANSI, CJK, emoji and reset frames without JSON escaping', () => {
  const sample = '\x1b[32m测试🚀\x1b[0m\r\n';
  const resetBuf = encodeBinaryOutputFrame({ flowId: '7', epoch: 2, seq: 2, data: '\x1bc', reset: true });
  const dataBuf = encodeBinaryOutputFrame({ flowId: '7', epoch: 2, seq: 2 + sample.length, data: sample });
  assert.equal(resetBuf[0], 1);
  assert.ok(dataBuf.byteLength < Buffer.byteLength(JSON.stringify({
    type: 'terminalOutput', flowId: '7', epoch: 2, seq: 2 + sample.length, data: sample,
  })));
  const resetMsg = decodeTerminalSocketMessage(resetBuf.buffer.slice(resetBuf.byteOffset, resetBuf.byteOffset + resetBuf.byteLength));
  const dataMsg = decodeTerminalSocketMessage(dataBuf.buffer.slice(dataBuf.byteOffset, dataBuf.byteOffset + dataBuf.byteLength));
  assert.deepEqual(resetMsg, { type: 'terminalOutput', flowId: '7', epoch: 2, seq: 2, data: '\x1bc', reset: true });
  assert.deepEqual(dataMsg, { type: 'terminalOutput', flowId: '7', epoch: 2, seq: 2 + sample.length, data: sample });

  const stream = createTerminalStream('7');
  assert.equal(stream.accept(resetMsg).reset, true);
  assert.equal(stream.accept(dataMsg).data, sample);

  const jsonBuf = Buffer.from(JSON.stringify({ type: 'pong', id: 42 }));
  assert.deepEqual(
    decodeTerminalSocketMessage(jsonBuf.buffer.slice(jsonBuf.byteOffset, jsonBuf.byteOffset + jsonBuf.byteLength)),
    { type: 'pong', id: 42 },
  );
});
