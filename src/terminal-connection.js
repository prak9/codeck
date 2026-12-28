import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pty from 'node-pty';
import { terminalDiagnostics } from './terminal-diagnostics.js';
import { createTmuxControlChannel } from './tmux-control.js';
import {
  canWriteTerminalInputDirectly,
  clampViewport,
  clickSessionTranscript,
  getLinkedWindowSessions,
  getSessionSize,
  markTerminalInputActivity,
  preferLatestClientSize,
  prepareTerminalAttach,
  refreshTerminalClient,
  scrollSession,
  submitTerminalInput,
  switchTerminalClient,
  writeTerminalInput,
  validateSessionName,
  withoutTmuxEnvironment,
} from './tmux.js';

const execFileAsync = promisify(execFile);
const execTmuxFallback = (args) => execFileAsync('tmux', args);

export function terminalAttachArgs(session, { readOnly = false, detachOtherClients = true } = {}) {
  const accessArgs = readOnly ? ['-r'] : detachOtherClients ? ['-d'] : [];
  return ['attach-session', ...accessArgs, '-t', `=${session}`];
}

function spawnTerminal(session, size, options) {
  return pty.spawn('tmux', terminalAttachArgs(session, options), {
    name: 'xterm-256color',
    cols: size.width,
    rows: size.height,
    cwd: process.cwd(),
    env: withoutTmuxEnvironment(process.env),
  });
}

const defaultDependencies = {
  canWriteTerminalInputDirectly,
  clampViewport,
  clickSessionTranscript,
  createControlChannel: ({ getSession }) => createTmuxControlChannel({
    getSession,
    execFallback: execTmuxFallback,
    env: withoutTmuxEnvironment(process.env),
  }),
  createTerminal: spawnTerminal,
  getLinkedWindowSessions,
  getSessionSize,
  markTerminalInputActivity,
  preferLatestClientSize,
  prepareTerminalAttach,
  refreshTerminalClient,
  scrollSession,
  submitTerminalInput,
  switchTerminalClient,
  writeTerminalInput,
  validateSessionName,
};

const TERMINAL_OUTPUT_HIGH_WATERMARK = 256 * 1024;
const TERMINAL_NON_FLOW_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
export const BINARY_OUTPUT_FRAME_TAG = 1;
const BINARY_OUTPUT_HEADER_BYTES = 18;
const MAX_UINT32 = 0xffff_ffff;
const INCOMPLETE_ANSI_TAIL = /(?:\x1b|\x1b\[[\x30-\x3f]*[\x20-\x2f]*|\x1b\][^\x07\x1b]*|\x1b[PX^_][^\x1b]*)$/u;

export function encodeBinaryOutputFrame({ flowId, epoch, seq, data, reset = false }) {
  const numericFlowId = Number(flowId);
  if (!Number.isInteger(numericFlowId) || numericFlowId < 1 || numericFlowId > MAX_UINT32
    || !Number.isInteger(epoch) || epoch < 1 || epoch > MAX_UINT32
    || !Number.isSafeInteger(seq) || seq < 0) {
    return Buffer.from(JSON.stringify({
      type: 'terminalOutput', flowId, epoch, seq, data, ...(reset ? { reset: true } : {}),
    }));
  }
  const payloadBytes = Buffer.byteLength(data, 'utf8');
  const frame = Buffer.allocUnsafe(BINARY_OUTPUT_HEADER_BYTES + payloadBytes);
  frame[0] = BINARY_OUTPUT_FRAME_TAG;
  frame[1] = reset ? 1 : 0;
  frame.writeUInt32BE(numericFlowId, 2);
  frame.writeUInt32BE(epoch, 6);
  frame.writeDoubleBE(seq, 10);
  if (payloadBytes > 0) frame.write(data, BINARY_OUTPUT_HEADER_BYTES, 'utf8');
  return frame;
}
// xterm answers terminal queries on the same channel as keystrokes. Merely
// opening a terminal must not be mistaken for taking over an autonomous task.
// DECRPM replies (e.g. CSI ? 2026 ; 0 $ y) and focus reports (CSI I / CSI O)
// belong to the outer tmux client too.
const TERMINAL_REPLY = /^(?:\x1b\[[>?]?[\d;]*[cnR]|\x1b\[[IO]|\x1b\[\??\d+;[0-4]\$y|\x1b\]\d+;rgb:[\da-f/]+(?:\x07|\x1b\\))+$/iu;
const isNativePaste = message => message.type === 'input' && message.submit !== true && message.resume !== true
  && typeof message.data === 'string' && message.data.startsWith('\x1b[200~') && message.data.endsWith('\x1b[201~');
// xterm speaks the outer tmux client's cursor mode (e.g. SS3 Up = ESC O A).
// Only tmux can translate that key to the pane's current mode; paste-buffer cannot.
const isCursorKey = message => message.submit !== true && typeof message.data === 'string'
  && /^\x1b(?:O[ABCDHFPQRS]|\[[\d;]*[ABCDHF~])$/u.test(message.data);
const isPointerReport = message => message.submit !== true && typeof message.data === 'string'
  && /^(?:\x1b\[<\d+;\d+;\d+[Mm])+$/u.test(message.data);

const SS3_TMUX_KEYS = Object.freeze({
  A: 'Up', B: 'Down', C: 'Right', D: 'Left', H: 'Home', F: 'End',
  P: 'F1', Q: 'F2', R: 'F3', S: 'F4',
});
const CSI_LETTER_TMUX_KEYS = Object.freeze({
  A: 'Up', B: 'Down', C: 'Right', D: 'Left', H: 'Home', F: 'End',
});
const CSI_TILDE_TMUX_KEYS = Object.freeze({
  1: 'Home', 2: 'IC', 3: 'DC', 4: 'End', 5: 'PPage', 6: 'NPage', 7: 'Home', 8: 'End',
  11: 'F1', 12: 'F2', 13: 'F3', 14: 'F4', 15: 'F5',
  17: 'F6', 18: 'F7', 19: 'F8', 20: 'F9', 21: 'F10', 23: 'F11', 24: 'F12',
});

function tmuxModifierPrefix(rawMod) {
  if (!rawMod) return '';
  const n = Number(rawMod);
  if (!Number.isInteger(n) || n < 2 || n > 8) return null;
  const bits = n - 1;
  return `${bits & 4 ? 'C-' : ''}${bits & 2 ? 'M-' : ''}${bits & 1 ? 'S-' : ''}`;
}

export function cursorKeyToTmuxKey(data) {
  if (typeof data !== 'string') return null;
  const ss3 = data.match(/^\x1bO([ABCDHFPQRS])$/u);
  if (ss3) return SS3_TMUX_KEYS[ss3[1]] || null;
  const csiLetter = data.match(/^\x1b\[(?:1;(\d+))?([ABCDHF])$/u);
  if (csiLetter) {
    const prefix = tmuxModifierPrefix(csiLetter[1]);
    const key = CSI_LETTER_TMUX_KEYS[csiLetter[2]];
    return prefix !== null && key ? `${prefix}${key}` : null;
  }
  const csiTilde = data.match(/^\x1b\[(\d+)(?:;(\d+))?~$/u);
  if (csiTilde) {
    const prefix = tmuxModifierPrefix(csiTilde[2]);
    const key = CSI_TILDE_TMUX_KEYS[csiTilde[1]];
    return prefix !== null && key ? `${prefix}${key}` : null;
  }
  return null;
}

function validOutputFlowId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value);
}

const TRACKED_DEC_PRIVATE_MODES = Object.freeze([1, 45, 1004, 2004, 2031, 7727]);
const TRACKED_DEC_PRIVATE_MODE_SET = new Set(TRACKED_DEC_PRIVATE_MODES);
const MODE_STATE_GROUND = 0;
const MODE_STATE_ESC = 1;
const MODE_STATE_ESC_INTERMEDIATE = 2;
const MODE_STATE_CSI = 3;
const MODE_STATE_STRING = 4;
const MODE_STATE_STRING_ESC = 5;
const MAX_TRACKED_CSI_LENGTH = 64;

// Reusing a live tmux attach-session PTY across fast switch-client sends \x1bc (RIS)
// to clear the previous session's parser/screen state, which also wipes xterm's outer
// DEC private modes (?1049h, ?1h, ?2004h, mouse, focus, keypad, modifyOtherKeys).
// tmux tracks those modes on its client tty and never re-emits them on refresh-client
// (and dynamic mode deltas emitted during switch-client arrive while visual bytes are
// dropped). Track the outer PTY's active modes continuously so fast-switch can replay
// them right after \x1bc and stay 100% synced with tmux's outer client state.
export function createOuterTerminalModeTracker() {
  let state = MODE_STATE_GROUND;
  let stringAllowsBel = false;
  let stringEscWasDropped = false;
  let csiBuf = '';
  let csiOverflow = false;
  let sequenceStartedWhileDropped = false;

  let altScreen = null;
  const enabledDecModes = new Set();
  let wraparound = true;
  let applicationKeypad = false;
  let mouseProtocol = null;
  let mouseEncoding = null;
  let modifyOtherKeys = 0;

  const resetAllModes = () => {
    altScreen = null;
    enabledDecModes.clear();
    wraparound = true;
    applicationKeypad = false;
    mouseProtocol = null;
    mouseEncoding = null;
    modifyOtherKeys = 0;
  };

  const resetSoftModes = () => {
    enabledDecModes.clear();
    wraparound = true;
    applicationKeypad = false;
    modifyOtherKeys = 0;
  };

  const applyCsi = (params, finalChar) => {
    if (params === '!' && finalChar === 'p') {
      resetSoftModes();
      return '\x1b[!p';
    }
    if (params.startsWith('?') && (finalChar === 'h' || finalChar === 'l')) {
      const body = params.slice(1);
      if (!/^\d+(?:;\d+)*$/u.test(body)) return '';
      const enabled = finalChar === 'h';
      let canonical = '';
      for (const part of body.split(';')) {
        const mode = Number(part);
        if (mode === 47 || mode === 1047 || mode === 1049) {
          altScreen = enabled ? mode : null;
          canonical += `\x1b[?${mode}${finalChar}`;
        } else if (mode === 9 || mode === 1000 || mode === 1002 || mode === 1003) {
          mouseProtocol = enabled ? mode : null;
          canonical += `\x1b[?${mode}${finalChar}`;
        } else if (mode === 1006 || mode === 1016) {
          mouseEncoding = enabled ? mode : null;
          canonical += `\x1b[?${mode}${finalChar}`;
        } else if (mode === 7) {
          wraparound = enabled;
          canonical += `\x1b[?7${finalChar}`;
        } else if (mode === 66) {
          applicationKeypad = enabled;
          canonical += `\x1b[?66${finalChar}`;
        } else if (TRACKED_DEC_PRIVATE_MODE_SET.has(mode)) {
          if (enabled) enabledDecModes.add(mode);
          else enabledDecModes.delete(mode);
          canonical += `\x1b[?${mode}${finalChar}`;
        }
      }
      return canonical;
    }
    if (params.startsWith('>') && finalChar === 'm') {
      const match = params.match(/^>4(?:;(\d*))?$/u);
      if (!match) return '';
      const level = match[1] ? Number(match[1]) : 0;
      modifyOtherKeys = (level === 1 || level === 2) ? level : 0;
      return `\x1b[>4;${modifyOtherKeys}m`;
    }
    return '';
  };

  const markDroppedBoundary = () => {
    if (state !== MODE_STATE_GROUND) sequenceStartedWhileDropped = true;
    if (state === MODE_STATE_STRING_ESC) stringEscWasDropped = true;
  };

  const observe = (data, { dropped = false } = {}) => {
    if (typeof data !== 'string' || !data.length) return '';
    if (dropped) markDroppedBoundary();
    const startedMidDropped = !dropped && state !== MODE_STATE_GROUND && sequenceStartedWhileDropped;
    let resumedGroundIndex = startedMidDropped ? -1 : 0;
    let splitPrefix = '';

    const finishDroppedSequence = (nextIndex, canonical = '') => {
      if (!sequenceStartedWhileDropped) return;
      if (!dropped) {
        if (canonical) splitPrefix += canonical;
        resumedGroundIndex = nextIndex;
      }
      sequenceStartedWhileDropped = false;
    };

    const dispatchEsc = (code, ch, index) => {
      if (ch === '[') {
        state = MODE_STATE_CSI;
        csiBuf = '';
        csiOverflow = false;
        return;
      }
      if (ch === ']' || ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
        state = MODE_STATE_STRING;
        stringAllowsBel = ch === ']';
        return;
      }
      if (code >= 0x20 && code <= 0x2f) {
        state = MODE_STATE_ESC_INTERMEDIATE;
        return;
      }
      if (code === 0x1b) {
        if (sequenceStartedWhileDropped && !dropped) {
          resumedGroundIndex = index;
          sequenceStartedWhileDropped = false;
        }
        state = MODE_STATE_ESC;
        return;
      }
      // VT500/xterm.js executes C0 controls (except CAN/SUB/ESC) and ignores DEL in ESC state.
      if ((code < 0x20 && code !== 0x18 && code !== 0x1a) || code === 0x7f) return;
      let canonical = '';
      if (ch === '=') {
        applicationKeypad = true;
        canonical = '\x1b=';
      } else if (ch === '>') {
        applicationKeypad = false;
        canonical = '\x1b>';
      } else if (ch === 'c') {
        resetAllModes();
        canonical = '\x1bc';
      }
      state = MODE_STATE_GROUND;
      finishDroppedSequence(index + 1, canonical);
    };

    for (let i = 0; i < data.length; i += 1) {
      const code = data.charCodeAt(i);
      const ch = data[i];
      if (state === MODE_STATE_GROUND) {
        if (code === 0x1b) {
          state = MODE_STATE_ESC;
          sequenceStartedWhileDropped = dropped;
        }
        continue;
      }
      if (state === MODE_STATE_ESC) {
        dispatchEsc(code, ch, i);
        continue;
      }
      if (state === MODE_STATE_ESC_INTERMEDIATE) {
        if (code === 0x1b) {
          if (sequenceStartedWhileDropped && !dropped) {
            resumedGroundIndex = i;
            sequenceStartedWhileDropped = false;
          }
          state = MODE_STATE_ESC;
        } else if (code === 0x18 || code === 0x1a || (code >= 0x30 && code <= 0x7e) || code > 0x7f) {
          state = MODE_STATE_GROUND;
          finishDroppedSequence(i + 1);
        }
        continue;
      }
      if (state === MODE_STATE_CSI) {
        if (code === 0x1b) {
          if (sequenceStartedWhileDropped && !dropped) {
            resumedGroundIndex = i;
            sequenceStartedWhileDropped = false;
          }
          state = MODE_STATE_ESC;
        } else if (code === 0x18 || code === 0x1a || code > 0x7f) {
          state = MODE_STATE_GROUND;
          finishDroppedSequence(i + 1);
        } else if (code >= 0x20 && code <= 0x3f) {
          if (csiBuf.length < MAX_TRACKED_CSI_LENGTH) csiBuf += ch;
          else csiOverflow = true;
        } else if (code >= 0x40 && code <= 0x7e) {
          const canonical = csiOverflow ? '' : applyCsi(csiBuf, ch);
          state = MODE_STATE_GROUND;
          finishDroppedSequence(i + 1, canonical);
        }
        continue;
      }
      if (state === MODE_STATE_STRING) {
        if (code === 0x1b) {
          state = MODE_STATE_STRING_ESC;
          stringEscWasDropped = dropped;
        } else if ((stringAllowsBel && code === 0x07) || code === 0x18 || code === 0x1a || code === 0x9c) {
          state = MODE_STATE_GROUND;
          finishDroppedSequence(i + 1);
        }
        continue;
      }
      if (state === MODE_STATE_STRING_ESC) {
        if (ch === '\\') {
          state = MODE_STATE_GROUND;
          finishDroppedSequence(i + 1);
        } else if (code === 0x1b) {
          stringEscWasDropped = dropped;
        } else {
          if (sequenceStartedWhileDropped && !dropped && !stringEscWasDropped) {
            if (i > 0) resumedGroundIndex = i - 1;
            else {
              splitPrefix += '\x1b';
              resumedGroundIndex = 0;
            }
            sequenceStartedWhileDropped = false;
          }
          state = MODE_STATE_ESC;
          dispatchEsc(code, ch, i);
        }
      }
    }

    if (dropped) return '';
    if (!startedMidDropped) return data;
    if (resumedGroundIndex === -1) return splitPrefix;
    return splitPrefix + data.slice(resumedGroundIndex);
  };

  const restoreSequence = () => {
    let seq = '';
    if (altScreen !== null) seq += `\x1b[?${altScreen}h`;
    for (const mode of TRACKED_DEC_PRIVATE_MODES) {
      if (enabledDecModes.has(mode)) seq += `\x1b[?${mode}h`;
    }
    if (wraparound === false) seq += '\x1b[?7l';
    if (applicationKeypad) seq += '\x1b=';
    if (mouseEncoding !== null) seq += `\x1b[?${mouseEncoding}h`;
    if (mouseProtocol !== null) seq += `\x1b[?${mouseProtocol}h`;
    if (modifyOtherKeys > 0) seq += `\x1b[>4;${modifyOtherKeys}m`;
    return seq;
  };

  return { markDroppedBoundary, observe, restoreSequence };
}

// node-pty can split one tmux repaint across adjacent data callbacks. Sending each
// fragment as a WebSocket message lets xterm render a half-written screen between them.
// A tiny bounded window joins those fragments while keeping terminal-query latency below
// one display frame; right after human input, tiny complete echoes flush immediately,
// while sustained heavy output aligns to ~60fps to avoid overwhelming browser parsing.
export function createTerminalOutputBatcher(send, {
  settleMs = 2,
  maxWaitMs = 8,
  interactiveWindowMs = 60,
  interactiveMaxBytes = 128,
  burstThresholdBytes = 4096,
  burstWindowMs = 32,
  burstSettleMs = 4,
  burstMaxWaitMs = 16,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  let pending = '';
  let settleTimer = null;
  let maxWaitTimer = null;
  let stopped = false;
  let lastInputAt = 0;
  let lastFlushAt = 0;
  let burstBytes = 0;

  const clearTimers = () => {
    if (settleTimer !== null) cancel(settleTimer);
    if (maxWaitTimer !== null) cancel(maxWaitTimer);
    settleTimer = null;
    maxWaitTimer = null;
  };
  const recordSent = (length, timestamp) => {
    if (lastFlushAt && timestamp - lastFlushAt <= burstWindowMs) burstBytes += length;
    else burstBytes = length;
    lastFlushAt = timestamp;
  };
  const isBursting = (timestamp) => (
    burstBytes >= burstThresholdBytes && lastFlushAt > 0 && timestamp - lastFlushAt <= burstWindowMs
  );
  const flush = () => {
    clearTimers();
    if (stopped || !pending) return;
    const output = pending;
    pending = '';
    recordSent(output.length, now());
    send(output);
  };
  const markInput = () => {
    lastInputAt = now();
  };
  const write = (data) => {
    if (stopped || !data) return false;
    const currentNow = now();
    const bursting = isBursting(currentNow);
    if (!pending && !bursting && lastInputAt > 0
      && currentNow - lastInputAt <= interactiveWindowMs
      && data.length <= interactiveMaxBytes
      && !INCOMPLETE_ANSI_TAIL.test(data)) {
      recordSent(data.length, currentNow);
      send(data);
      return true;
    }
    pending += data;
    const effectiveSettle = bursting ? burstSettleMs : settleMs;
    const effectiveMaxWait = bursting ? burstMaxWaitMs : maxWaitMs;
    if (settleTimer !== null) cancel(settleTimer);
    const settle = schedule(() => {
      if (settleTimer !== settle) return;
      settleTimer = null;
      flush();
    }, effectiveSettle);
    settleTimer = settle;
    if (maxWaitTimer === null) {
      const maximum = schedule(() => {
        if (maxWaitTimer !== maximum) return;
        maxWaitTimer = null;
        flush();
      }, effectiveMaxWait);
      maxWaitTimer = maximum;
    }
    return true;
  };
  const stop = () => {
    stopped = true;
    pending = '';
    clearTimers();
  };

  return { write, flush, markInput, cancel: stop };
}

export async function handleTerminalConnection(ws, session, viewport, overrides = {}) {
  const {
    readOnly = false,
    detachOtherClients = true,
    canSwitchSession = false,
    allowRawPtyWrite = true,
    outputFlowControl = false,
    outputFlowId = null,
    outputProtocol = 0,
    outputHighWaterMark = TERMINAL_OUTPUT_HIGH_WATERMARK,
    outputDrainTimeoutMs = 10_000,
    maxBufferedBytes = TERMINAL_NON_FLOW_MAX_BUFFERED_BYTES,
    ...dependencyOverrides
  } = overrides;
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };
  const useDirectWriteFastPath = allowRawPtyWrite && !('writeTerminalInput' in dependencyOverrides);
  const useCombinedAttach = !('getLinkedWindowSessions' in dependencyOverrides)
    && !('preferLatestClientSize' in dependencyOverrides)
    && !('getSessionSize' in dependencyOverrides);
  const useControlChannel = !('createTerminal' in dependencyOverrides)
    || ('createControlChannel' in dependencyOverrides);
  const flowControlEnabled = outputFlowControl && validOutputFlowId(outputFlowId);
  const binaryOutput = flowControlEnabled && outputProtocol === 2;
  const framedOutput = flowControlEnabled && (outputProtocol === 1 || outputProtocol === 2);
  let outputSequence = 0, acknowledgedSequence = 0;
  const highWaterMark = Number.isFinite(outputHighWaterMark)
    ? Math.max(1, Math.floor(outputHighWaterMark))
    : TERMINAL_OUTPUT_HIGH_WATERMARK;
  const lowWaterMark = Math.floor(highWaterMark / 4);
  const hardWaterMark = Math.max(highWaterMark * 4, highWaterMark + 1);
  let activeSession = session;
  let activeViewport = viewport;
  let activeFlowId = flowControlEnabled ? outputFlowId : null;
  let terminal = null;
  let terminalModes = null;
  let terminalOutput = null;
  let terminalGrid = '';
  let unacknowledgedOutput = 0;
  let ptyPaused = false;
  let resyncPending = false;
  let switchingTerminal = false;
  let deferringFastSwitchInput = false;
  let drainingPending = false;
  let outputDrainTimer = null;
  const controlChannel = useControlChannel && typeof dependencies.createControlChannel === 'function'
    ? dependencies.createControlChannel({ getSession: () => activeSession })
    : null;
  const cancelOutputDrainTimer = () => {
    clearTimeout(outputDrainTimer);
    outputDrainTimer = null;
  };
  let closed = ws.readyState !== ws.OPEN;
  let attachSequence = 0;
  let awaitingSessionActivity = false;
  let inputGeneration = 0;
  let inputOperation = null;
  // An attach may inherit copy-mode. Scroll owns history until the next human
  // input restores CLI ownership; terminal protocol replies never change it.
  let inputMode = 'unknown';
  const pending = [];
  const isOpen = () => !closed && ws.readyState === ws.OPEN;
  const sendInputResult = (message, error) => {
    if (!isOpen()) return;
    if (typeof message.inputId !== 'string' || !message.inputId.length || message.inputId.length > 128) {
      if (error) ws.close(1011, '终端输入未发送，请重新连接后检查草稿');
      return;
    }
    // Terminal output remains text. Only opted-in submission clients receive these
    // binary acknowledgements, so old xterm clients never render protocol JSON.
    ws.send(Buffer.from(JSON.stringify({
      type: 'inputResult', inputId: message.inputId, ok: !error,
      ...(error ? { error: error.message || '终端输入未发送' } : {}),
    })));
  };
  const drainPending = () => {
    if (drainingPending) return;
    drainingPending = true;
    try {
      while (pending.length && terminal && !switchingTerminal && !deferringFastSwitchInput && !inputOperation && isOpen()) {
        handleMessage(pending.shift());
      }
    } finally {
      drainingPending = false;
    }
  };
  const queueTerminalOperation = (message, raw = false, keyName = null) => {
    const generation = inputGeneration;
    const targetSession = activeSession;
    const attachment = attachSequence;
    const operation = {};
    inputOperation = operation;
    const isCurrent = () => isOpen() && generation === inputGeneration;
    Promise.resolve().then(async () => {
      if (!isCurrent()) throw new Error('终端连接或会话已切换，输入未发送');
      if (message.type === 'transcriptClick') {
        return dependencies.clickSessionTranscript(targetSession, message.column, message.row, { isCurrent, readOnly });
      }
      if (message.type === 'scroll') {
        inputMode = 'history';
        return dependencies.scrollSession(targetSession, message.lines, {
          isCurrent,
          readOnly,
          ...(controlChannel && !('scrollSession' in dependencyOverrides)
            ? { execTmux: controlChannel.exec, allowScrollCache: true }
            : {}),
        });
      }
      if (raw && allowRawPtyWrite) {
        await dependencies.writeTerminalInput(targetSession, message.data, {
          isCurrent,
          skipCopyModeExit: inputMode === 'live',
          write: data => {
            if (!terminal || switchingTerminal) throw new Error('终端正在重新连接，输入未发送');
            if (!isPointerReport(message)) terminalOutput?.markInput?.();
            terminal.write(data);
          },
        });
        if (isCurrent() && attachment === attachSequence) inputMode = 'live';
        if (/[\r\n]/.test(message.data)) awaitingSessionActivity = true;
        return;
      }
      inputMode = 'unknown';
      if (/[\r\n]/.test(message.data)) awaitingSessionActivity = true;
      await dependencies.submitTerminalInput(targetSession, message.data, {
        isCurrent,
        ...(message.requireAgy === true ? { requireAgy: true } : {}),
        ...(keyName ? { keyName } : {}),
        separateFinalEnter: message.separateFinalEnter === true,
        replaceDraft: message.replaceDraft === true,
        bracketedPaste: isNativePaste(message),
      });
      if (isCurrent() && attachment === attachSequence) inputMode = 'live';
    }).then(() => { if (message.type === 'input') sendInputResult(message); }, (error) => {
      // A legacy/raw handoff has no receipt ID. Its stale failure must not close
      // the socket after that same connection has switched to a different session.
      if (message.type === 'input' && (isCurrent() || typeof message.inputId === 'string')) sendInputResult(message, error);
    }).finally(() => {
      if (inputOperation !== operation) return;
      inputOperation = null;
      drainPending();
    });
  };
  const killTerminal = () => {
    const attached = terminal;
    terminal = null;
    terminalModes = null;
    ptyPaused = false;
    switchingTerminal = false;
    deferringFastSwitchInput = false;
    terminalOutput?.cancel();
    terminalOutput = null;
    terminalGrid = '';
    attached?.kill();
  };
  const armOutputDrainWatchdog = () => {
    if (outputDrainTimer !== null) return;
    // A responsive WebSocket is not proof that xterm is parsing output. Bound
    // this wait instead of retaining invisible keystrokes indefinitely. Closing
    // uses the existing client reconnect UI; never replay input or steal an attach.
    outputDrainTimer = setTimeout(() => {
      outputDrainTimer = null;
      if ((!resyncPending && !ptyPaused) || !isOpen()) return;
      ptyPaused = false;
      terminalDiagnostics.record(activeSession, 'output-drain-timeout', { chars: unacknowledgedOutput });
      inputGeneration += 1;
      inputOperation = null;
      pending.length = 0;
      ws.close(1011, '终端显示同步超时，排队输入已取消；请重新连接');
    }, outputDrainTimeoutMs);
    outputDrainTimer.unref?.();
  };
  const reattachAfterDrain = () => {
    if (!resyncPending || unacknowledgedOutput || !isOpen()) return;
    cancelOutputDrainTimer();
    resyncPending = false;
    attachTerminal(activeSession, activeViewport, true).catch((error) => {
      if (isOpen()) ws.close(1011, error.message || 'tmux resynchronization failed');
    });
  };
  const resumeAfterDrain = () => {
    if (!ptyPaused || !terminal || !isOpen() || unacknowledgedOutput > lowWaterMark) return;
    cancelOutputDrainTimer();
    ptyPaused = false;
    terminalDiagnostics.record(activeSession, 'output-resume', { chars: unacknowledgedOutput });
    terminal.resume();
  };
  const acknowledgeOutput = (message) => {
    if (!flowControlEnabled || message.flowId !== activeFlowId) return;
    if (framedOutput) {
      if (message.epoch !== attachSequence || !Number.isSafeInteger(message.seq)
        || message.seq <= acknowledgedSequence || message.seq > outputSequence) return;
      acknowledgedSequence = message.seq;
      unacknowledgedOutput = outputSequence - acknowledgedSequence;
    } else {
      if (!Number.isSafeInteger(message.chars) || message.chars <= 0) return;
      unacknowledgedOutput = Math.max(0, unacknowledgedOutput - message.chars);
    }
    resumeAfterDrain();
    reattachAfterDrain();
  };
  const sendOutput = (data, attached, reset = false) => {
    if (!data || terminal !== attached || !isOpen()) return false;
    if (Number.isFinite(maxBufferedBytes) && maxBufferedBytes > 0
      && (ws.bufferedAmount || 0) > maxBufferedBytes) {
      terminalDiagnostics.record(activeSession, 'ws-backpressure-disconnect', { bufferedAmount: ws.bufferedAmount });
      cleanup();
      try {
        if (typeof ws.terminate === 'function') ws.terminate();
        else ws.close(1008, '终端输出缓冲溢出，连接已断开');
      } catch {}
      return false;
    }
    outputSequence += data.length;
    ws.send(binaryOutput
      ? encodeBinaryOutputFrame({ flowId: activeFlowId, epoch: attachSequence, seq: outputSequence, data, reset })
      : framedOutput
        ? Buffer.from(JSON.stringify({ type: 'terminalOutput', flowId: activeFlowId,
          epoch: attachSequence, seq: outputSequence, data, ...(reset ? { reset: true } : {}),
        }))
        : data);
    if (!flowControlEnabled) return true;
    unacknowledgedOutput += data.length;
    if (unacknowledgedOutput > highWaterMark && !resyncPending) {
      const canPause = typeof attached.pause === 'function' && typeof attached.resume === 'function';
      if (canPause && !ptyPaused) {
        // Apply native kernel PTY backpressure first so heavy logs (cat/build/find)
        // throttle cleanly without detaching tmux or flashing \x1bc screen clears.
        ptyPaused = true;
        terminalDiagnostics.record(activeSession, 'output-pause', { chars: unacknowledgedOutput });
        attached.pause();
        armOutputDrainWatchdog();
      } else if (!canPause || unacknowledgedOutput > hardWaterMark) {
        // Fallback when PTY pause is unavailable or in-flight bursts exceed hard cap:
        // detach this tmux client and reattach cleanly after browser drain.
        ptyPaused = false;
        resyncPending = true;
        terminalDiagnostics.record(activeSession, 'output-backpressure', { chars: unacknowledgedOutput });
        killTerminal();
        armOutputDrainWatchdog();
      }
    }
    return true;
  };

  // Register cancellation before the first await. A closed setup must never reach the
  // side-effectful attach-session, where an exclusive owner attach could evict a newer connection.
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    cancelOutputDrainTimer();
    terminalDiagnostics.record(activeSession, 'disconnected');
    closed = true;
    attachSequence += 1;
    inputGeneration += 1;
    inputOperation = null;
    pending.length = 0;
    controlChannel?.close();
    killTerminal();
  };
  ws.on('close', cleanup);
  ws.on('error', (error) => {
    terminalDiagnostics.record(activeSession, 'ws-error', { message: error?.message || 'ws error' });
    cleanup();
    try { ws.terminate?.(); } catch { /* Socket may already be closed. */ }
  });

  const handleMessage = (message) => {
    try {
      if (message.type === 'ping') {
        if (isOpen() && Number.isSafeInteger(message.id) && message.id > 0) {
          ws.send(Buffer.from(JSON.stringify({ type: 'pong', id: message.id })));
        }
        return;
      }
      if (message.type === 'outputAck') {
        acknowledgeOutput(message);
        return;
      }
      if (message.type === 'switch') {
        if (!canSwitchSession) {
          ws.close(1008, '当前凭据不能切换 tmux 会话');
          return;
        }
        if (!dependencies.validateSessionName(message.session)
          || !Number.isInteger(message.cols) || !Number.isInteger(message.rows)) {
          ws.close(1008, '无效的 tmux 会话切换请求');
          return;
        }
        if (flowControlEnabled && !validOutputFlowId(message.flowId)) {
          ws.close(1008, '无效的终端流控标识');
          return;
        }
        cancelOutputDrainTimer();
        inputGeneration += 1;
        inputOperation = null;
        for (const queued of pending) {
          if (queued.type === 'input' && queued.submit === true) {
            sendInputResult(queued, new Error('终端会话已切换，排队输入未发送'));
          }
        }
        pending.length = 0;
        awaitingSessionActivity = false;
        const hadBackpressure = ptyPaused || resyncPending;
        unacknowledgedOutput = 0;
        ptyPaused = false;
        resyncPending = false;
        if (flowControlEnabled) activeFlowId = message.flowId;
        const [width, height] = dependencies.clampViewport(message.cols, message.rows);
        attachTerminal(message.session, { width, height }, true, { forceReattach: hadBackpressure }).catch((error) => {
          if (isOpen()) ws.close(1011, error.message || 'tmux session switch failed');
        });
        return;
      }
      const protocolReply = message.type === 'input' && typeof message.data === 'string' && TERMINAL_REPLY.test(message.data);
      const explicitInput = !protocolReply && (message.submit === true || message.resume === true);
      if (message.type === 'input' && explicitInput) {
        if (message.inputId !== undefined && (typeof message.inputId !== 'string'
          || !message.inputId.length || message.inputId.length > 128)) {
          ws.close(1008, '无效的终端输入标识');
          return;
        }
        if (readOnly || typeof message.data !== 'string' || !message.data.length || message.data.length > 100_001) {
          sendInputResult(message, new Error(readOnly ? '当前终端为只读，输入未发送' : '输入内容为空或过长'));
          return;
        }
      }
      const orderedClientAction = (message.type === 'input' && !protocolReply)
        || message.type === 'resize' || message.type === 'scroll' || message.type === 'transcriptClick';
      if (readOnly && !protocolReply && (message.type === 'input' || message.type === 'transcriptClick')) {
        return;
      }
      if (!terminal || switchingTerminal || deferringFastSwitchInput
        || (!drainingPending && pending.length > 0 && orderedClientAction)
        || (inputOperation && ((message.type === 'input' && !protocolReply)
          || message.type === 'scroll' || message.type === 'transcriptClick'))) {
        // Retain touch-scroll coalescing without moving a scroll across an input.
        if (message.type === 'scroll' && Number.isInteger(message.lines) && pending.at(-1)?.type === 'scroll') {
          pending.at(-1).lines += message.lines;
          return;
        }
        if (pending.length >= 256) {
          ws.close(1008, '终端待处理消息队列已满');
          return;
        }
        pending.push(message);
        return;
      }
      if (!readOnly && message.type === 'input' && typeof message.data === 'string') {
        const pointer = isPointerReport(message);
        if (message.data && !protocolReply && !pointer) {
          dependencies.markTerminalInputActivity?.(activeSession);
          dependencies.onHumanInput?.(activeSession);
        }
        const canDirectLiveWrite = useDirectWriteFastPath
          && inputMode === 'live'
          && !explicitInput
          && !isNativePaste(message)
          && !protocolReply
          && message.inputId === undefined
          && message.data.length > 0
          && dependencies.canWriteTerminalInputDirectly?.(activeSession);
        if (canDirectLiveWrite) {
          if (!pointer) terminalOutput?.markInput?.();
          terminal.write(message.data);
          if (/[\r\n]/.test(message.data)) awaitingSessionActivity = true;
        } else if (!allowRawPtyWrite) {
          if (pointer) return;
          if (isCursorKey(message)) {
            const keyName = cursorKeyToTmuxKey(message.data);
            if (keyName) queueTerminalOperation(message, false, keyName);
          } else if (message.data && !protocolReply) {
            queueTerminalOperation(message, false);
          }
        } else if (isCursorKey(message) || pointer) queueTerminalOperation(message, true);
        else if (explicitInput || isNativePaste(message) || (message.data && !protocolReply && inputMode !== 'live')) queueTerminalOperation(message);
        else if (message.data && !protocolReply) queueTerminalOperation(message, true);
        else {
          terminal.write(message.data);
          if (/[\r\n]/.test(message.data)) awaitingSessionActivity = true;
        }
      }
      if (message.type === 'resize' && Number.isInteger(message.cols) && Number.isInteger(message.rows)) {
        const [cols, rows] = dependencies.clampViewport(message.cols, message.rows);
        activeViewport = { width: cols, height: rows };
        const nextGrid = `${cols}x${rows}`;
        if (nextGrid !== terminalGrid) {
          terminalDiagnostics.record(activeSession, 'resize', { from: terminalGrid, to: nextGrid });
          terminalGrid = nextGrid;
          terminal.resize(cols, rows);
        }
      }
      if (message.type === 'scroll' && Number.isInteger(message.lines)) {
        queueTerminalOperation(message);
      }
      if (!readOnly && message.type === 'transcriptClick' && Number.isSafeInteger(message.column) && Number.isSafeInteger(message.row)) {
        queueTerminalOperation(message);
      }
    } catch { /* Ignore malformed terminal frames. */ }
  };
  ws.on('message', (raw, binary) => {
    if (binary || closed) return;
    try { handleMessage(JSON.parse(raw.toString())); }
    catch { /* Ignore malformed terminal frames. */ }
  });

  async function attachTerminal(nextSession, nextViewport, resetScreen = false, { forceReattach = false } = {}) {
    terminalDiagnostics.record(nextSession, 'attach-request', { cols: nextViewport?.width, rows: nextViewport?.height, resetScreen });
    const sequence = ++attachSequence;
    inputMode = 'unknown';
    activeSession = nextSession;
    const existingTerminal = terminal;
    const existingTty = typeof existingTerminal?._pty === 'string' && /^\/dev\/pts\/\d+$/u.test(existingTerminal._pty)
      ? existingTerminal._pty
      : null;
    const canFastSwitch = Boolean(
      allowRawPtyWrite
      && resetScreen
      && !forceReattach
      && existingTerminal
      && existingTty
      && !resyncPending
      && !ptyPaused
      && typeof dependencies.switchTerminalClient === 'function',
    );
    if (canFastSwitch) {
      switchingTerminal = true;
      deferringFastSwitchInput = true;
      terminalModes?.markDroppedBoundary();
      terminalOutput?.cancel();
      terminalOutput = null;
    } else {
      killTerminal();
    }
    let initialSize = nextViewport;
    let usesLatestClientSize = false;
    try {
      if (useCombinedAttach) {
        const prepared = await dependencies.prepareTerminalAttach(nextSession, {
          needSize: !initialSize,
          ...(controlChannel ? { execTmux: controlChannel.exec } : {}),
        });
        if (prepared.detectedSize) initialSize = prepared.detectedSize;
        if (!isOpen() || sequence !== attachSequence) return;
        if (prepared.linkedSessions.length) {
          killTerminal();
          ws.close(1008, '当前窗口被多个 tmux 会话共享，请先取消窗口链接');
          return;
        }
        usesLatestClientSize = prepared.usesLatestClientSize;
      } else {
        const setup = [dependencies.getLinkedWindowSessions(nextSession)];
        if (!initialSize) setup.push(dependencies.getSessionSize(nextSession));
        const [linkedSessions, detectedSize] = await Promise.all(setup);
        if (detectedSize) initialSize = detectedSize;
        if (!isOpen() || sequence !== attachSequence) return;
        // A window has one grid even when linked into multiple sessions. Refuse the attach
        // instead of disconnecting unrelated clients or letting their activity resize a phone.
        if (linkedSessions.length) {
          killTerminal();
          ws.close(1008, '当前窗口被多个 tmux 会话共享，请先取消窗口链接');
          return;
        }
        usesLatestClientSize = await dependencies.preferLatestClientSize(nextSession);
        if (!isOpen() || sequence !== attachSequence) return;
      }
    } catch (error) {
      if (isOpen() && sequence === attachSequence) {
        killTerminal();
        ws.close(1011, error.message || 'tmux size configuration failed');
      }
      return;
    }

    const [width, height] = dependencies.clampViewport(initialSize.width, initialSize.height);
    const attachSize = { width, height };
    if (canFastSwitch && usesLatestClientSize && terminal === existingTerminal) {
      try {
        const nextGrid = `${attachSize.width}x${attachSize.height}`;
        if (nextGrid !== terminalGrid) {
          terminalGrid = nextGrid;
          existingTerminal.resize(attachSize.width, attachSize.height);
        }
        await dependencies.switchTerminalClient({
          clientTty: existingTty,
          targetSession: nextSession,
          detachOtherClients: detachOtherClients !== false,
          ...(controlChannel ? { execTmux: controlChannel.exec } : {}),
        });
        if (!isOpen() || sequence !== attachSequence) return;
        if (terminal !== existingTerminal) throw new Error('terminal exited during switch');
        outputSequence = 0; acknowledgedSequence = 0; unacknowledgedOutput = 0;
        activeViewport = attachSize;
        terminalGrid = nextGrid;
        terminalOutput = createTerminalOutputBatcher((data) => {
          sendOutput(data, existingTerminal);
        });
        const restoreModes = terminalModes?.restoreSequence() || '';
        switchingTerminal = false;
        terminalDiagnostics.record(nextSession, 'switched-client', { grid: terminalGrid });
        if (resetScreen || framedOutput) {
          if (sendOutput('\x1bc', existingTerminal, true) && restoreModes) {
            sendOutput(restoreModes, existingTerminal);
          }
        }
        await dependencies.refreshTerminalClient?.(existingTty, {
          ...(controlChannel ? { execTmux: controlChannel.exec } : {}),
        })?.catch?.(() => {});
        if (!isOpen() || sequence !== attachSequence || terminal !== existingTerminal) return;
        deferringFastSwitchInput = false;
        controlChannel?.switchSession(nextSession);
        drainPending();
        return;
      } catch {
        if (!isOpen() || sequence !== attachSequence) return;
        killTerminal();
      }
    } else if (canFastSwitch) {
      killTerminal();
    }

    let attached;
    try {
      const attachReadOnly = readOnly || !allowRawPtyWrite;
      attached = dependencies.createTerminal(nextSession, attachSize, {
        readOnly: attachReadOnly,
        ...(detachOtherClients === false ? { detachOtherClients: false } : {}),
      });
    } catch (error) {
      if (isOpen() && sequence === attachSequence) ws.close(1011, error.message || 'tmux attach failed');
      return;
    }
    if (!isOpen() || sequence !== attachSequence) {
      attached.kill();
      return;
    }

    outputSequence = 0; acknowledgedSequence = 0;
    const attachedModes = createOuterTerminalModeTracker();
    terminal = attached;
    terminalModes = attachedModes;
    activeViewport = attachSize;
    terminalGrid = `${attachSize.width}x${attachSize.height}`;
    terminalDiagnostics.record(nextSession, 'attached', { grid: terminalGrid });
    terminalOutput = createTerminalOutputBatcher((data) => {
      sendOutput(data, attached);
    });
    if (resetScreen || framedOutput) sendOutput('\x1bc', attached, true);
    attached.onData((data) => {
      if (terminal !== attached || !isOpen()) return;
      const forward = attachedModes.observe(data, { dropped: switchingTerminal });
      if (switchingTerminal || !forward) return;
      terminalOutput.write(forward);
      if (!awaitingSessionActivity) return;
      awaitingSessionActivity = false;
      try { dependencies.onSessionActivity?.(activeSession); }
      catch { /* Session snapshots retain their periodic fallback. */ }
    });
    attached.onExit(({ exitCode }) => {
      if (terminal !== attached) return;
      terminalDiagnostics.record(activeSession, 'pty-exit', { exitCode });
      terminalOutput?.flush();
      terminalOutput?.cancel();
      terminalOutput = null;
      terminal = null;
      terminalModes = null;
      terminalGrid = '';
      if (switchingTerminal) return;
      if (isOpen()) ws.close(1000, `terminal exited (${exitCode})`);
    });
    // Modern tmux receives the exact pty dimensions at spawn and follows the newest
    // client. Older servers need one explicit SIGWINCH after attaching.
    if (!usesLatestClientSize) attached.resize(attachSize.width, attachSize.height);
    drainPending();
  }

  await attachTerminal(session, viewport);
}
