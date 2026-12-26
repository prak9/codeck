export const BINARY_OUTPUT_FRAME_TAG = 1;
const BINARY_OUTPUT_HEADER_BYTES = 18;
const sharedTextDecoder = new TextDecoder();

export function decodeTerminalSocketMessage(payload, decoder = sharedTextDecoder) {
  const bytes = payload instanceof Uint8Array
    ? payload
    : ArrayBuffer.isView(payload)
      ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
      : payload instanceof ArrayBuffer
        ? new Uint8Array(payload)
        : null;
  if (!bytes || !bytes.byteLength) return null;
  if (bytes[0] === BINARY_OUTPUT_FRAME_TAG && bytes.byteLength >= BINARY_OUTPUT_HEADER_BYTES) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, BINARY_OUTPUT_HEADER_BYTES);
    const flags = view.getUint8(1);
    const flowId = String(view.getUint32(2, false));
    const epoch = view.getUint32(6, false);
    const seq = view.getFloat64(10, false);
    const data = bytes.byteLength > BINARY_OUTPUT_HEADER_BYTES
      ? decoder.decode(bytes.subarray(BINARY_OUTPUT_HEADER_BYTES))
      : '';
    return { type: 'terminalOutput', flowId, epoch, seq, data, ...(flags & 1 ? { reset: true } : {}) };
  }
  return JSON.parse(decoder.decode(bytes));
}

// A tmux attach supplies a fresh screen. Never splice bytes across attaches or grids.
export function createTerminalStream(flowId) {
  let epoch = 0, sequence = 0;
  return {
    accept(frame) {
      if (frame.type !== 'terminalOutput' || frame.flowId !== flowId) return null;
      if (!Number.isSafeInteger(frame.epoch) || frame.epoch < 1
        || !Number.isSafeInteger(frame.seq) || typeof frame.data !== 'string') throw new Error('终端显示同步失败');
      if (frame.epoch < epoch) return null;
      if (frame.epoch === epoch && frame.seq <= sequence) return null;
      if (frame.epoch > epoch) {
        if (frame.reset !== true || frame.data !== '\x1bc' || frame.seq !== 2) throw new Error('终端显示同步失败');
        epoch = frame.epoch; sequence = 0;
      }
      if (frame.seq !== sequence + frame.data.length) throw new Error('终端显示同步失败');
      sequence = frame.seq;
      return { data: frame.data, reset: frame.reset === true,
        ack: { type: 'outputAck', flowId, epoch, seq: sequence } };
    },
  };
}
