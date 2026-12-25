export const PROVIDERS = Object.freeze({
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex',
    sessionLabel: 'Codex',
    glyph: 'C›',
    icon: 'C›',
    short: 'Codex',
    description: 'OpenAI Codex App Server',
  }),
  claude: Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    sessionLabel: 'Claude',
    glyph: 'A›',
    icon: 'A›',
    short: 'Claude',
    description: 'Anthropic Agent SDK',
  }),
  qodercli: Object.freeze({
    id: 'qodercli',
    name: 'QoderCLI',
    sessionLabel: 'Qoder CLI',
    glyph: 'Q›',
    icon: 'Q›',
    short: 'Qoder',
    description: 'Qoder Agent SDK',
  }),
  agy: Object.freeze({
    id: 'agy',
    name: 'Antigravity',
    sessionLabel: 'Antigravity',
    glyph: 'G›',
    icon: 'G›',
    short: 'AGY',
    description: 'Google Antigravity CLI',
  }),
});

export const SHELL_PROVIDER = Object.freeze({
  id: 'shell',
  name: 'Shell',
  sessionLabel: 'Shell',
  glyph: '$_',
  icon: '$_',
  short: 'Shell',
  description: 'tmux shell session',
});

export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

export const AGENT_LABELS = Object.freeze(
  Object.fromEntries(
    PROVIDER_IDS.map((id) => [id, Object.freeze({ icon: PROVIDERS[id].icon, name: PROVIDERS[id].sessionLabel })]),
  ),
);

export const HANDOFF_CLIENT_OPTIONS = Object.freeze([
  ...PROVIDER_IDS.map((id) => Object.freeze({ id, label: PROVIDERS[id].name, short: PROVIDERS[id].short })),
  Object.freeze({ id: 'shell', label: SHELL_PROVIDER.name, short: SHELL_PROVIDER.short }),
]);

const DEFAULT_RELATIVE_TIME = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });

export function providerDetails(provider) {
  if (provider === 'shell') return SHELL_PROVIDER;
  return PROVIDERS[provider] || {
    id: provider || 'unknown',
    name: provider || 'Agent',
    sessionLabel: provider || 'Agent',
    glyph: '›_',
    icon: '›_',
    short: provider || 'Agent',
    description: 'Agent CLI',
  };
}

export function websocketProtocolToken(value) {
  const bytes = new TextEncoder().encode(String(value ?? ''));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export function formatRelativeTime(rawTimestamp, {
  now = Date.now(),
  formatter = DEFAULT_RELATIVE_TIME,
  allowEmpty = false,
} = {}) {
  const value = Number(rawTimestamp || 0);
  if (allowEmpty && !value) return '';
  const seconds = Math.round((value - now) / 1000);
  if (Math.abs(seconds) < 60) return '刚刚';
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return formatter.format(hours, 'hour');
  return formatter.format(Math.round(hours / 24), 'day');
}

export function escapeHtmlText(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function migrateOwnerToken(localStore, sessionStore) {
  const legacyOwnerToken = sessionStore?.getItem?.('codeck-token') || '';
  if (legacyOwnerToken && !localStore?.getItem?.('codeck-token')) {
    localStore?.setItem?.('codeck-token', legacyOwnerToken);
  }
  return localStore?.getItem?.('codeck-token') || '';
}

export function createAuthorizedApiClient({ getToken, fetchImpl = null } = {}) {
  return async function api(path, options = {}) {
    const token = typeof getToken === 'function' ? getToken() : '';
    const init = {
      ...options,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...options.headers },
    };
    const response = await (fetchImpl ? fetchImpl(path, init) : globalThis.fetch(path, init));
    if (response.status === 401) throw new Error('UNAUTHORIZED');
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || `请求失败 (${response.status})`);
    }
    return response.status === 204 ? null : response.json();
  };
}

export function normalizeHandoffRequest({
  sourceProvider = '',
  targetProvider = '',
  targetName = '',
  note = '',
  blackboard = '',
  blackboardDoc = '',
  rebind = true,
} = {}) {
  const client = String(targetProvider || '').trim();
  const target = String(targetName || '').trim();
  const cleanNote = String(note || '').trim();
  const cleanBb = String(blackboard || '').trim();
  const cleanDoc = String(blackboardDoc || '').trim();
  return {
    ...(client ? { client } : {}),
    ...(target ? { targetName: target } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
    ...(cleanBb ? { blackboard: cleanBb } : {}),
    ...(cleanDoc && cleanBb !== 'none' ? { blackboardDoc: cleanDoc } : {}),
    ...(rebind === false ? { rebind: false } : {}),
    ...(sourceProvider && client && client !== sourceProvider ? { crossProvider: true } : {}),
  };
}

export function formatHandoffStatusMessage(result, sourceName) {
  const target = result?.session || sourceName || '会话';
  const from = result?.sourceProvider || '';
  const to = result?.realizedProvider || result?.client || '';
  const switchTag = from && to && from !== to
    ? `（${providerDetails(from).short} → ${providerDetails(to).short}）`
    : (to ? `（${providerDetails(to).short}）` : '');
  const workfileTag = `继承 ${result?.copiedWorkfiles || 0} 份工作文件`;
  const bbTag = result?.blackboardId ? `，锚定黑板 ${result.blackboardId}` : '';
  const rebindParts = [];
  if (result?.reboundTasks) rebindParts.push(`${result.reboundTasks} 项任务`);
  if (result?.reboundBots) rebindParts.push(`${result.reboundBots} 个 Bot`);
  const rebindTag = rebindParts.length ? `，同步关联 ${rebindParts.join('、')}` : '';
  const modeLabel = result?.reset === false ? '交接新建' : '交接重置';
  if (!result?.briefSent && result?.brief) {
    return `已${modeLabel} ${target}${switchTag}（${workfileTag}${bbTag}${rebindTag}），新会话启动超时，交接单已准备就绪。`;
  }
  return `已${modeLabel} ${target}${switchTag}（${workfileTag}${bbTag}${rebindTag}），交接单已自动发送。`;
}
