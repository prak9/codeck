import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

const DEFAULT_AGY_PROXY_URL = 'http://127.0.0.1:7890';
const AGY_PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

export function resolveAgyProxyUrl(env = process.env) {
  if (env && Object.hasOwn(env, 'CODECK_AGY_PROXY')) {
    return String(env.CODECK_AGY_PROXY || '').trim();
  }
  return DEFAULT_AGY_PROXY_URL;
}

function agyProxyEnv(env = process.env) {
  const url = resolveAgyProxyUrl(env);
  if (!url) return {};
  return Object.fromEntries(AGY_PROXY_ENV_KEYS.map((key) => [key, url]));
}

const PROVIDER_ADAPTERS = Object.freeze({
  shell: Object.freeze({
    id: 'shell',
    label: 'Shell',
    shortLabel: 'Shell',
    isAgent: false,
    supportsResume: false,
    supportsDispatch: false,
    supportsTelegram: false,
    supportsHandoff: true,
    supportsCouncil: false,
    binary: 'bash',
    defaultFailoverOrder: Object.freeze([]),
    launchCommand(mode = 'new') {
      if (mode !== 'new' && mode !== 'resume') throw new Error('未知的会话启动方式');
      if (mode === 'resume') throw new Error('Shell 会话不支持恢复模式');
      return 'shell';
    },
    matchProcessCommand() {
      return false;
    },
    isPromptReady() {
      return false;
    },
    councilExecSpec() {
      return null;
    },
    missionExecSpec() {
      return null;
    },
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    shortLabel: 'Codex',
    isAgent: true,
    supportsResume: true,
    supportsDispatch: true,
    supportsTelegram: true,
    supportsHandoff: true,
    supportsCouncil: true,
    binary: 'codex',
    defaultFailoverOrder: Object.freeze(['claude', 'qodercli']),
    launchCommand(mode = 'new') {
      if (mode !== 'new' && mode !== 'resume') throw new Error('未知的会话启动方式');
      const base = 'codex --no-alt-screen -c check_for_update_on_startup=false';
      return mode === 'resume' ? `${base} resume` : base;
    },
    matchProcessCommand(command) {
      return /(?:^|[ /])codex(?:\s|$)/i.test(command) && !/(?:^|\s)app-server(?:\s|$)/i.test(command);
    },
    isPromptReady(text) {
      return /^[›>❯](?:\s|$)/mu.test(text) && /(?:for shortcuts|context left|Ask Codex|gpt-|o\d)/iu.test(text);
    },
    councilExecSpec(prompt, cwd) {
      return {
        command: 'codex',
        args: ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', ...(cwd ? ['-C', cwd] : []), prompt],
        env: {},
      };
    },
    missionExecSpec(prompt, { cwd = '', mode = 'readonly', addDirs = [], model = '' } = {}) {
      const sandbox = mode === 'sandbox_write' ? 'workspace-write' : 'read-only';
      const extraDirArgs = mode === 'sandbox_write'
        ? (Array.isArray(addDirs) ? addDirs.filter(Boolean).flatMap((d) => ['--add-dir', String(d)]) : [])
        : [];
      const cleanModel = String(model || '').trim();
      return {
        command: 'codex',
        args: [
          'exec',
          '--skip-git-repo-check',
          '--ephemeral',
          '-s',
          sandbox,
          ...(cleanModel ? ['-m', cleanModel] : []),
          ...extraDirArgs,
          ...(cwd ? ['-C', cwd] : []),
          prompt,
        ],
        env: {},
      };
    },
  }),
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    shortLabel: 'Claude',
    isAgent: true,
    supportsResume: true,
    supportsDispatch: true,
    supportsTelegram: true,
    supportsHandoff: true,
    supportsCouncil: true,
    binary: 'claude',
    defaultFailoverOrder: Object.freeze(['codex', 'qodercli']),
    launchCommand(mode = 'new') {
      if (mode !== 'new' && mode !== 'resume') throw new Error('未知的会话启动方式');
      return mode === 'resume' ? 'claude --resume' : 'claude';
    },
    matchProcessCommand(command) {
      return /(?:^|[ /])claude(?:\s|$)/i.test(command);
    },
    isPromptReady(text) {
      return /^[❯>](?:\s|$)/mu.test(text) && /(?:for shortcuts|\? for|Claude|bypass permissions)/iu.test(text);
    },
    councilExecSpec(prompt) {
      return {
        command: 'claude',
        args: ['-p', prompt],
        env: {},
      };
    },
    missionExecSpec(prompt, { mode = 'readonly', addDirs = [], model = '' } = {}) {
      const extraDirArgs = Array.isArray(addDirs) ? addDirs.filter(Boolean).flatMap((d) => ['--add-dir', String(d)]) : [];
      const cleanModel = String(model || '').trim();
      return {
        command: 'claude',
        args: [
          ...(mode === 'sandbox_write' ? ['--dangerously-skip-permissions'] : []),
          ...(cleanModel ? ['--model', cleanModel] : []),
          ...extraDirArgs,
          '-p',
          prompt,
        ],
        env: {},
      };
    },
  }),
  qodercli: Object.freeze({
    id: 'qodercli',
    label: 'QoderCLI',
    shortLabel: 'Qoder',
    isAgent: true,
    supportsResume: true,
    supportsDispatch: true,
    supportsTelegram: true,
    supportsHandoff: true,
    supportsCouncil: true,
    binary: 'qodercli',
    defaultFailoverOrder: Object.freeze(['codex', 'claude']),
    launchCommand(mode = 'new') {
      if (mode !== 'new' && mode !== 'resume') throw new Error('未知的会话启动方式');
      return mode === 'resume' ? 'qodercli --resume' : 'qodercli';
    },
    matchProcessCommand(command) {
      return /(?:^|[ /])qodercli(?:\s|$)/i.test(command);
    },
    isPromptReady(text) {
      return /^[❯>](?:\s|$)/mu.test(text) && /(?:qoder|ctx|shortcuts)/iu.test(text);
    },
    councilExecSpec(prompt) {
      return {
        command: 'qodercli',
        args: ['-p', prompt],
        env: {},
      };
    },
    missionExecSpec(prompt) {
      return {
        command: 'qodercli',
        args: ['-p', prompt],
        env: {},
      };
    },
  }),
  agy: Object.freeze({
    id: 'agy',
    label: 'AGY',
    shortLabel: 'AGY',
    isAgent: true,
    supportsResume: true,
    supportsDispatch: false,
    supportsTelegram: true,
    supportsHandoff: true,
    supportsCouncil: true,
    binary: 'agy',
    defaultFailoverOrder: Object.freeze(['codex', 'claude', 'qodercli']),
    launchCommand(mode = 'new') {
      if (mode !== 'new' && mode !== 'resume') throw new Error('未知的会话启动方式');
      const proxyUrl = resolveAgyProxyUrl();
      const prefix = proxyUrl
        ? `env ${AGY_PROXY_ENV_KEYS.map((key) => `${key}=${proxyUrl}`).join(' ')} `
        : '';
      return `${prefix}agy --dangerously-skip-permissions${mode === 'resume' ? ' --continue' : ''}`;
    },
    matchProcessCommand(command) {
      return /(?:^|[ /])agy(?:\s|$)/i.test(command)
        && !/(?:^|[ /])agy\s+(?:acp|mic-serve|remote-control|update|install|help|models|agents?|mcp|plugins?|changelog)(?:\s|$)/i.test(command);
    },
    isPromptReady(text) {
      return /^>\s*$/mu.test(text) && /(?:─{4,}|\? for shortcuts)/u.test(text);
    },
    councilExecSpec(prompt) {
      return {
        command: 'agy',
        args: ['-p', prompt],
        env: agyProxyEnv(),
      };
    },
    missionExecSpec(prompt, { mode = 'readonly', addDirs = [], model = '' } = {}) {
      const extraDirArgs = Array.isArray(addDirs) ? addDirs.filter(Boolean).flatMap((d) => ['--add-dir', String(d)]) : [];
      const cleanModel = String(model || '').trim();
      return {
        command: 'agy',
        args: [
          ...(mode === 'sandbox_write' ? ['--dangerously-skip-permissions'] : []),
          ...(cleanModel ? ['--model', cleanModel] : []),
          ...extraDirArgs,
          '-p',
          prompt,
        ],
        env: agyProxyEnv(),
      };
    },
  }),
});

export const CLIENT_IDS = Object.freeze(['shell', 'codex', 'claude', 'qodercli', 'agy']);
export const AGENT_PROVIDER_IDS = Object.freeze(CLIENT_IDS.filter((id) => PROVIDER_ADAPTERS[id].isAgent));
export const DISPATCH_PROVIDER_IDS = Object.freeze(CLIENT_IDS.filter((id) => PROVIDER_ADAPTERS[id].supportsDispatch));
export const TELEGRAM_PROVIDER_IDS = Object.freeze(CLIENT_IDS.filter((id) => PROVIDER_ADAPTERS[id].supportsTelegram));
export const COUNCIL_PROVIDER_IDS = Object.freeze(CLIENT_IDS.filter((id) => PROVIDER_ADAPTERS[id].supportsCouncil));

// Preserve exact process matching precedence: codex -> claude -> agy -> qodercli.
const PROCESS_DETECTION_ORDER = Object.freeze(['codex', 'claude', 'agy', 'qodercli']);

export function getProviderAdapter(id) {
  return Object.hasOwn(PROVIDER_ADAPTERS, id) ? PROVIDER_ADAPTERS[id] : null;
}

export function isValidClient(id) {
  return typeof id === 'string' && Object.hasOwn(PROVIDER_ADAPTERS, id);
}

export function isAgentProvider(id) {
  return Boolean(getProviderAdapter(id)?.isAgent);
}

export function isDispatchProvider(id) {
  return Boolean(getProviderAdapter(id)?.supportsDispatch);
}

export function isTelegramProvider(id) {
  return Boolean(getProviderAdapter(id)?.supportsTelegram);
}

export function isCouncilProvider(id) {
  return Boolean(getProviderAdapter(id)?.supportsCouncil);
}

export function buildClientLaunchCommand(client, mode = 'new') {
  if (mode !== 'new' && mode !== 'resume') throw new Error('未知的会话启动方式');
  const adapter = getProviderAdapter(client);
  if (adapter) return adapter.launchCommand(mode);
  return mode === 'resume' ? `${client} --resume` : client;
}

export function detectAgentKindFromCommandLine(command) {
  const value = String(command || '');
  for (const id of PROCESS_DETECTION_ORDER) {
    if (PROVIDER_ADAPTERS[id].matchProcessCommand(value)) return id;
  }
  return null;
}

export function isProviderPromptReady(screen, client) {
  const text = String(screen || '');
  if (!text.trim()) return false;
  const adapter = getProviderAdapter(client);
  return adapter ? adapter.isPromptReady(text) : false;
}

export function describeProviderAdapter(adapter) {
  if (!adapter) return null;
  return {
    id: adapter.id,
    label: adapter.label,
    shortLabel: adapter.shortLabel,
    isAgent: adapter.isAgent,
    supportsResume: adapter.supportsResume,
    supportsDispatch: adapter.supportsDispatch,
    supportsTelegram: adapter.supportsTelegram,
    supportsHandoff: adapter.supportsHandoff,
    supportsCouncil: adapter.supportsCouncil,
    defaultFailoverOrder: [...adapter.defaultFailoverOrder],
  };
}

export function listProviderAdapters({ agentOnly = false, dispatchOnly = false, telegramOnly = false, councilOnly = false } = {}) {
  return CLIENT_IDS
    .map((id) => PROVIDER_ADAPTERS[id])
    .filter((adapter) => {
      if (agentOnly && !adapter.isAgent) return false;
      if (dispatchOnly && !adapter.supportsDispatch) return false;
      if (telegramOnly && !adapter.supportsTelegram) return false;
      if (councilOnly && !adapter.supportsCouncil) return false;
      return true;
    })
    .map(describeProviderAdapter);
}

export async function isProviderBinaryAvailable(provider, env = process.env) {
  if (provider === 'shell') return true;
  const adapter = getProviderAdapter(provider);
  const bin = String(adapter?.binary || '').trim();
  if (!bin) return false;
  const isExecutableFile = async (candidate) => {
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isFile()) return false;
      await fs.access(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(bin)) return isExecutableFile(bin);
  const dirs = String(env?.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (await isExecutableFile(path.join(dir, bin))) return true;
  }
  return false;
}
