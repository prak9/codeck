export const TRUST_MODES = Object.freeze(['manual', 'supervised', 'auto']);

const MAX_TRANSITION_HISTORY = 50;

function trustError(status, message, code = '') {
  const err = Object.assign(new Error(message), { status });
  if (code) err.code = code;
  return err;
}

export function parseTrustModeStrict(raw, label = 'trustMode') {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !TRUST_MODES.includes(raw.trim())) {
    throw trustError(400, `${label} 仅支持 ${TRUST_MODES.join(' / ')}（收到：${String(raw)}）`, 'INVALID_TRUST_MODE');
  }
  return raw.trim();
}

export function createInitialTrustMode(initialMode = 'supervised') {
  const clean = TRUST_MODES.includes(initialMode) ? initialMode : 'supervised';
  return {
    requestedMode: clean,
    effectiveMode: clean,
    epoch: 1,
    transitions: [],
  };
}

export function normalizeTrustModeState(raw, fallbackMode = 'supervised', { strict = false } = {}) {
  if (raw === undefined || raw === null) {
    return createInitialTrustMode(fallbackMode);
  }
  if (strict) {
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw trustError(500, 'trust-mode.json 格式损坏（非 JSON 对象），已按 fail-closed 拦截', 'CORRUPT_TRUST_MODE_STATE');
    }
    if (!TRUST_MODES.includes(raw.effectiveMode)) {
      throw trustError(500, `trust-mode.json 的 effectiveMode 非法（${String(raw.effectiveMode)}），已按 fail-closed 拦截`, 'CORRUPT_TRUST_MODE_STATE');
    }
    if (!Number.isInteger(raw.epoch) || raw.epoch < 1) {
      throw trustError(500, `trust-mode.json 的 epoch 非法（${String(raw.epoch)}），已按 fail-closed 拦截`, 'CORRUPT_TRUST_MODE_STATE');
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return createInitialTrustMode(fallbackMode);
  const effective = TRUST_MODES.includes(raw.effectiveMode) ? raw.effectiveMode : fallbackMode;
  const requested = TRUST_MODES.includes(raw.requestedMode) ? raw.requestedMode : effective;
  const epoch = Number.isInteger(raw.epoch) && raw.epoch >= 1 ? raw.epoch : 1;
  const transitions = Array.isArray(raw.transitions) ? raw.transitions.slice(-MAX_TRANSITION_HISTORY) : [];
  return {
    requestedMode: requested,
    effectiveMode: effective,
    epoch,
    transitions,
  };
}

export function transitionTrustMode(current, newMode, { requestedBy = 'owner', reason = '', now = () => new Date() } = {}) {
  if (!TRUST_MODES.includes(newMode)) {
    throw trustError(400, `信任模式仅支持 ${TRUST_MODES.join(' / ')}`, 'INVALID_TRUST_MODE');
  }
  const base = normalizeTrustModeState(current);
  const nextEpoch = base.epoch + 1;
  const record = {
    fromMode: base.effectiveMode,
    toMode: newMode,
    epoch: nextEpoch,
    requestedBy: String(requestedBy || 'owner').slice(0, 64),
    reason: String(reason || '').trim().slice(0, 240),
    appliedAt: now().toISOString(),
  };
  return {
    requestedMode: newMode,
    effectiveMode: newMode,
    epoch: nextEpoch,
    transitions: [...base.transitions, record].slice(-MAX_TRANSITION_HISTORY),
  };
}

/**
 * Unified Trust Dial gate matrix shared by Worktree Queue and Mission Packs.
 * Actions:
 *   - 'schedule'   : automatic scheduled Mission Pack wakeup (auto, supervised)
 *   - 'dispatch'   : spawning autonomous Worker execution from Lead plan (auto, supervised)
 *   - 'auto_merge' : automatic fast-forward merge without Inbox sign-off (auto only)
 */
export function evaluateTrustGate(modeState, action, effectEpoch = undefined) {
  const state = normalizeTrustModeState(modeState);
  const effectiveMode = state.effectiveMode;
  const currentEpoch = state.epoch;

  if (Number.isInteger(effectEpoch) && effectEpoch !== currentEpoch) {
    return {
      allowed: false,
      code: 'STALE_EPOCH',
      reason: `信任模式代次已变更（任务签发代次 ${effectEpoch} ≠ 当前代次 ${currentEpoch}，当前模式 ${effectiveMode}），已拦截等待重新确认`,
    };
  }

  if (action === 'schedule') {
    if (effectiveMode === 'manual') {
      return {
        allowed: false,
        code: 'MANUAL_MODE_GATE',
        reason: '当前处于 manual 模式，已跳过自动定时调度（如需立即执行请显式传 --force 或切至 supervised/auto）',
      };
    }
    return { allowed: true, code: '', reason: '' };
  }

  if (action === 'dispatch') {
    if (effectiveMode === 'manual') {
      return {
        allowed: false,
        code: 'MANUAL_MODE_GATE',
        reason: '当前处于 manual 模式，主管计划已挂起至 Inbox 等待人工批准后再派发 Worker',
      };
    }
    return { allowed: true, code: '', reason: '' };
  }

  if (action === 'auto_merge') {
    if (effectiveMode !== 'auto') {
      return {
        allowed: false,
        code: effectiveMode === 'manual' ? 'MANUAL_MODE_GATE' : 'SUPERVISED_MODE_GATE',
        reason: `当前仓库处于 ${effectiveMode} 模式，已通过 rebase 与单测预检，等待人工批准后合并`,
      };
    }
    return { allowed: true, code: '', reason: '' };
  }

  throw trustError(400, `未知 Trust Dial 门禁动作：${action}`);
}

export function evaluateTrustMergeGate(modeState, effectEpoch = undefined) {
  return evaluateTrustGate(modeState, 'auto_merge', effectEpoch);
}
