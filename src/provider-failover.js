import { getProviderAdapter, isDispatchProvider, isValidClient } from './provider-registry.js';

const RETRYABLE_ERROR_PATTERNS = [
  /\b429\b/i,
  /rate[\s_-]*limit/i,
  /too many requests/i,
  /quota/i,
  /capacity/i,
  /overloaded/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /ENOENT/,
  /command not found/i,
  /未安装|不可用|不支持/,
];

export function isFailoverEligibleError(error) {
  if (!error) return false;
  if (error.notStarted === true) return true;
  if (error.retryable === true) return true;
  if (error.notStarted === false || error.retryable === false) return false;
  const code = String(error.code || '');
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT') return true;
  const message = String(error.message || error);
  return RETRYABLE_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export function resolveFailoverChain({
  primary,
  fallbacks = [],
  allowDefault = false,
  dispatchOnly = false,
} = {}) {
  const valid = dispatchOnly ? isDispatchProvider : isValidClient;
  if (!valid(primary)) {
    throw Object.assign(new Error(`无效的主 Provider：${primary}`), { status: 400, notStarted: true });
  }
  const explicitList = Array.isArray(fallbacks) ? fallbacks : [];
  const rawFallbacks = explicitList.length
    ? explicitList
    : (allowDefault ? (getProviderAdapter(primary)?.defaultFailoverOrder || []) : []);

  const chain = [primary];
  const seen = new Set(chain);
  for (const candidate of rawFallbacks) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const id = candidate.trim();
    if (seen.has(id)) continue;
    if (!valid(id)) continue;
    seen.add(id);
    chain.push(id);
  }
  return chain;
}

/**
 * Execute an action across an explicit provider failover chain.
 * Invariant: NEVER falls back silently. Every attempt and exact failure reason is recorded,
 * and uncertain/already-started failures never trigger a second dispatch.
 */
export async function runWithExplicitFailover({
  primary,
  fallbacks = [],
  allowDefault = false,
  dispatchOnly = false,
  requireNotStarted = false,
  attempt,
  isRetryable = isFailoverEligibleError,
  now = () => Date.now(),
} = {}) {
  if (typeof attempt !== 'function') throw new Error('attempt callback is required');
  const chain = resolveFailoverChain({ primary, fallbacks, allowDefault, dispatchOnly });
  const attempts = [];
  let lastError = null;

  for (let index = 0; index < chain.length; index += 1) {
    const provider = chain[index];
    const startedAt = now();
    try {
      const value = await attempt(provider, { index, isPrimary: index === 0, chain });
      attempts.push({
        provider,
        ok: true,
        error: null,
        code: null,
        retryable: false,
        at: startedAt,
      });
      return {
        ok: true,
        requestedProvider: primary,
        realizedProvider: provider,
        fallbackUsed: provider !== primary,
        fallbackAttempts: attempts,
        value,
      };
    } catch (error) {
      lastError = error;
      const retryable = requireNotStarted
        ? error?.notStarted === true
        : Boolean(isRetryable(error));
      attempts.push({
        provider,
        ok: false,
        error: error?.message || String(error),
        code: error?.code || null,
        retryable,
        notStarted: Boolean(error?.notStarted),
        at: startedAt,
      });
      if (!retryable || index === chain.length - 1) {
        break;
      }
    }
  }

  const summary = attempts
    .map((entry) => `${entry.provider}: ${entry.error}`)
    .join('；');
  const finalError = Object.assign(
    new Error(attempts.length > 1 ? `所有候选 Provider 均失败（${summary}）` : (lastError?.message || '执行失败')),
    {
      cause: lastError,
      status: lastError?.status,
      notStarted: attempts.every((entry) => entry.notStarted),
      requestedProvider: primary,
      realizedProvider: null,
      fallbackUsed: attempts.length > 1,
      fallbackAttempts: attempts,
    },
  );
  throw finalError;
}
