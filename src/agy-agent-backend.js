import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import path from 'node:path';

const conversationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

// Read protobuf field(s) from AGY's stored step, skipping unrelated fields.
function stepFields(bytes, wanted, wireType = 2) {
  let offset = 0;
  const matches = [];
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('AGY 历史记录的整数编码无效');
  }
  while (offset < bytes.length) {
    const tag = varint();
    const wire = tag % 8;
    if (wire === 0) {
      const value = varint();
      if (wireType === 0 && Math.floor(tag / 8) === wanted) matches.push(value);
    }
    else if (wire === 2) {
      const length = varint();
      const start = offset;
      offset += length;
      if (offset > bytes.length) throw new Error('AGY 历史字段超出记录范围');
      if (wireType === 2 && Math.floor(tag / 8) === wanted) matches.push(bytes.subarray(start, offset));
    } else if (wire === 1 || wire === 5) offset += wire === 1 ? 8 : 4;
    else throw new Error('AGY 历史字段格式不受支持');
  }
  return matches;
}

function stepField(bytes, wanted, wireType = 2) {
  const matches = stepFields(bytes, wanted, wireType);
  return matches.length ? matches[0] : null;
}

function extractUserMessageText(stepPayload) {
  const payload = stepField(stepPayload, 19);
  if (!payload) return '';
  const direct = stepField(payload, 2);
  if (direct) {
    const text = Buffer.from(direct).toString('utf8');
    if (text) return text;
  }
  const parts = [];
  for (const item of stepFields(payload, 3, 2)) {
    const textBytes = stepField(item, 1, 2);
    if (!textBytes) continue;
    const chunk = Buffer.from(textBytes).toString('utf8');
    if (chunk) parts.push(chunk);
  }
  return parts.join('');
}

function latestTurnStatus(turn, latestStep) {
  if (turn.items.at(-1)?.type === 'agentError') return 'failed';
  if (!latestStep || latestStep.step_format !== 0) return 'inProgress';
  // Non-15 steps (e.g. tool calls 132:6/7 or hidden retry errors 17) are overwhelmingly mid-turn
  // transitions while AGY recovers and continues; only planner step 15 carries terminal state.
  if (latestStep.step_type !== 15) return 'inProgress';
  const stepStatus = stepField(latestStep.step_payload, 4, 0);
  if (stepStatus === 6) return 'interrupted';
  if (stepStatus === 7) return 'failed';
  if (stepStatus !== null && stepStatus !== 3) return 'inProgress';
  const planner = stepField(latestStep.step_payload, 20, 2);
  if (!planner) return 'inProgress';
  // Field 7 carries tool calls; a planner step invoking tools is intermediate, not a final reply.
  if (stepField(planner, 7, 2)) return 'inProgress';
  const body = stepField(planner, 1, 2);
  const text = body && Buffer.from(body).toString('utf8');
  return text ? 'completed' : 'inProgress';
}

function stepCreatedAtMs(bytes) {
  const metadata = stepField(bytes, 5, 2);
  const ts = metadata && stepField(metadata, 1, 2);
  const seconds = ts && stepField(ts, 1, 0);
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return undefined;
  const nanos = stepField(ts, 2, 0);
  return seconds * 1000 + (Number.isSafeInteger(nanos) && nanos > 0 ? Math.floor(nanos / 1_000_000) : 0);
}

export class AgyAgentBackend extends EventEmitter {
  label = 'Antigravity';
  capabilities = { structuredTranscript: true, directTmuxInput: true, liveEvents: false,
    turnImages: false, slashCommands: true, attachments: true };

  constructor(directory = path.join(homedir(), '.gemini/antigravity-cli/conversations')) {
    super();
    this.directory = directory;
  }

  close() { this.removeAllListeners(); }

  listThreads() { return { data: [] }; } // The registry lists attached tmux sessions.

  loadThreadHistory(id, { beforeTurnId, limit = 80 } = {}) {
    if (!conversationId.test(id)) throw new Error('AGY 对话 ID 无效');
    const before = beforeTurnId == null || beforeTurnId === '' ? Number.MAX_SAFE_INTEGER : Number(beforeTurnId);
    if (!Number.isSafeInteger(before) || before < 0) throw new Error('AGY 历史位置无效');
    const db = new DatabaseSync(path.join(this.directory, id + '.db'), { readOnly: true });
    try {
      db.exec('BEGIN');
      const anchors = db.prepare('SELECT idx FROM steps WHERE step_type = 14 AND idx < ? ORDER BY idx DESC LIMIT ?').all(before, limit + 1);
      const turns = [];
      if (anchors.length) {
        const latestAnchorRow = db.prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1').get();
        const latestAnchorIdx = latestAnchorRow ? latestAnchorRow.idx : null;
        const latestStep = db.prepare('SELECT idx, step_type, step_format, step_payload FROM steps ORDER BY idx DESC LIMIT 1').get();
        const first = anchors[Math.min(limit, anchors.length) - 1].idx;
        const rows = db.prepare('SELECT idx, step_type, step_format, step_payload FROM steps WHERE idx >= ? AND idx < ? AND step_type IN (14,15,17) ORDER BY idx');
        for (const row of rows.iterate(first, before)) {
          if (row.step_format !== 0) throw new Error('AGY 对话记录版本不受支持');
          const itemId = 'agy-step-' + row.idx;
          if (row.step_type === 17) {
            const errorMessage = stepField(row.step_payload, 24);
            if (!errorMessage || !stepField(errorMessage, 5, 0)) continue;
            // Only user_error_message is public. Other fields can contain raw requests and internal diagnostics.
            const details = stepField(errorMessage, 3);
            const message = details && stepField(details, 1);
            const text = message && Buffer.from(message).toString('utf8').trim();
            turns.at(-1).items.push({ id: itemId, type: 'agentError', text: text || 'AGY 执行出错，未提供详细说明。' });
            continue;
          }
          const user = row.step_type === 14;
          const text = user
            ? extractUserMessageText(row.step_payload)
            : (() => {
              const payload = stepField(row.step_payload, 20);
              const body = payload && stepField(payload, 1);
              return body ? Buffer.from(body).toString('utf8') : '';
            })();
          if (user) {
            const createdAt = stepCreatedAtMs(row.step_payload);
            turns.push({ id: String(row.idx), ...(createdAt ? { createdAt } : {}), items: [] });
          }
          if (!text) continue;
          turns.at(-1).items.push(user
            ? { id: itemId, type: 'userMessage', content: [{ type: 'text', text }] }
            : { id: itemId, type: 'agentMessage', text });
        }
        for (const turn of turns) {
          if (turn.items.at(-1)?.type === 'agentError') {
            turn.status = 'failed';
          } else if (latestAnchorIdx !== null && Number(turn.id) < latestAnchorIdx) {
            turn.status = 'completed';
          } else {
            turn.status = latestTurnStatus(turn, latestStep);
          }
        }
      }
      return { turns, truncated: anchors.length > limit, oldestTurnId: turns[0]?.id || null };
    } finally { db.close(); }
  }

  openThread(id, { turnLimit = 80 } = {}) {
    if (/^tmux:agy:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u.test(id)) {
      return { thread: { id, turns: [], readOnly: true } };
    }
    return { thread: { id, ...this.loadThreadHistory(id, { limit: turnLimit }), readOnly: true } };
  }
}
