const BOUNDED_COMPRESSION = Object.freeze({
  threshold: 4 * 1024,
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
});

const TERMINAL_COMPRESSION = Object.freeze({
  threshold: 1024,
  serverNoContextTakeover: true,
  clientNoContextTakeover: true,
});

export const AGENT_WEBSOCKET_OPTIONS = Object.freeze({
  maxPayload: 128 * 1024,
  perMessageDeflate: BOUNDED_COMPRESSION,
});

// Full-screen TUIs and colored shell output repeatedly repaint ANSI text. Keep small
// keystroke echoes (<1KB) uncompressed for minimal latency while compressing 1KB+ WAN frames.
export const TERMINAL_WEBSOCKET_OPTIONS = Object.freeze({
  maxPayload: 4 * 1024 * 1024,
  perMessageDeflate: TERMINAL_COMPRESSION,
});
