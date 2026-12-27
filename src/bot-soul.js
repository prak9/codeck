import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workstationError } from './workstation-store.js';

const MAX_SOUL_CHARS = 32_000;
const EVOLUTION_HEADING = '## 进化规则（Evolution Rules）';

function formatBackupStamp(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
    '-',
    pad(date.getMilliseconds(), 3),
  ].join('');
}

function safeBotId(botId) {
  const clean = String(botId || '').trim();
  if (!clean || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(clean) || clean.includes('..')) {
    throw workstationError(400, 'Bot ID 格式无效');
  }
  return clean;
}

async function atomicWriteFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, content, { mode: 0o600, encoding: 'utf8' });
    await fs.rename(temp, filePath);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

export function renderInitialBotSoul(bot) {
  const purpose = (bot?.purpose || '').trim() || '（待补充职责说明）';
  const instructions = (bot?.instructions || '').trim() || '（待补充行为准则与专属偏好）';
  return [
    `# ${bot?.name || 'Bot'} · SOUL`,
    '',
    '## 职责（Purpose）',
    purpose,
    '',
    '## 行为准则与偏好（Instructions）',
    instructions,
    '',
    EVOLUTION_HEADING,
    '<!-- 经人工审批的夜间复盘规则将追加在此处，写入前自动备份 -->',
    '',
  ].join('\n');
}

export function extractSoulSections(markdown) {
  const text = String(markdown || '');
  const section = (headingPattern) => {
    const match = text.match(new RegExp(`^##\\s+[^\\n]*${headingPattern}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s+|(?![\\s\\S]))`, 'imu'));
    if (!match) return null;
    const cleaned = match[1]
      .replace(/<!--[\s\S]*?-->/g, '')
      .trim();
    if (!cleaned || /^（待补充/.test(cleaned)) return '';
    return cleaned;
  };
  const purpose = section('(?:职责|Purpose)');
  const instructions = section('(?:行为准则|偏好|Instructions)');
  const evolution = section('(?:进化规则|Evolution)');
  const combinedInstructions = [instructions, evolution ? `进化规则：\n${evolution}` : '']
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 4000);
  return {
    purpose: purpose === null ? undefined : purpose.slice(0, 4000),
    instructions: (instructions === null && evolution === null) ? undefined : combinedInstructions,
  };
}

export function buildEvolutionDiff({ botId, date, proposalId, rule, existingContent = '' }) {
  const cleanRule = String(rule || '').replace(/\s+/gu, ' ').trim().slice(0, 300);
  const bullet = `- [${date}${proposalId ? ` · ${proposalId}` : ''}] ${cleanRule}`;
  const hasHeading = existingContent.includes(EVOLUTION_HEADING);
  const diffLines = [
    `--- bots/${botId}/SOUL.md`,
    `+++ bots/${botId}/SOUL.md`,
    `@@ ${EVOLUTION_HEADING} @@`,
    ...(!hasHeading ? [`+${EVOLUTION_HEADING}`] : []),
    `+${bullet}`,
  ];
  return {
    bullet,
    unifiedDiff: diffLines.join('\n'),
  };
}

export function createBotSoulStore({
  directory,
  workstation,
  now = () => new Date(),
} = {}) {
  const rootDir = path.resolve(directory);

  function botDir(botId) {
    return path.join(rootDir, safeBotId(botId));
  }

  function soulPath(botId) {
    return path.join(botDir(botId), 'SOUL.md');
  }

  function requireBot(botId) {
    safeBotId(botId);
    const bot = workstation?.bot?.(botId);
    if (!bot) throw workstationError(404, 'Bot 不存在');
    return bot;
  }

  async function listBackups(botId) {
    requireBot(botId);
    const dir = botDir(botId);
    let entries;
    try {
      entries = await fs.readdir(dir);
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const backups = [];
    for (const name of entries) {
      if (!/^SOUL\.backup-[0-9-]+\.md$/.test(name)) continue;
      try {
        const stat = await fs.stat(path.join(dir, name));
        backups.push({
          fileName: name,
          bytes: stat.size,
          createdAt: stat.mtime.toISOString(),
        });
      } catch {}
    }
    return backups.sort((a, b) => b.fileName.localeCompare(a.fileName));
  }

  async function stat(botId) {
    const file = soulPath(botId);
    let fileStat = null;
    try {
      fileStat = await fs.stat(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const backups = fileStat ? await listBackups(botId).catch(() => []) : [];
    return {
      botId,
      path: file,
      exists: Boolean(fileStat),
      updatedAt: fileStat ? fileStat.mtime.toISOString() : null,
      backupCount: backups.length,
    };
  }

  async function read(botId) {
    const bot = requireBot(botId);
    const file = soulPath(botId);
    let exists = false;
    let content = '';
    let updatedAt = null;
    try {
      content = await fs.readFile(file, 'utf8');
      const s = await fs.stat(file);
      exists = true;
      updatedAt = s.mtime.toISOString();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      content = renderInitialBotSoul(bot);
    }
    const backups = await listBackups(botId);
    return {
      botId: bot.id,
      botName: bot.name,
      path: file,
      exists,
      content,
      updatedAt,
      backups,
    };
  }

  const botLocks = new Map();

  function withBotLock(botId, fn) {
    const prev = botLocks.get(botId) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {}).finally(() => {
      if (botLocks.get(botId) === tail) botLocks.delete(botId);
    });
    botLocks.set(botId, tail);
    return run;
  }

  async function writeUnlocked(botId, content, { syncDb = true } = {}) {
    const bot = requireBot(botId);
    if (typeof content !== 'string' || !content.trim() || content.length > MAX_SOUL_CHARS) {
      throw workstationError(400, `SOUL.md 内容不能为空且不超过 ${MAX_SOUL_CHARS} 字`);
    }
    const normalized = content.endsWith('\n') ? content : `${content}\n`;
    const file = soulPath(botId);
    let backupFile = null;

    try {
      const existing = await fs.readFile(file, 'utf8');
      if (existing !== normalized) {
        const backupName = `SOUL.backup-${formatBackupStamp(now())}.md`;
        const backupPath = path.join(botDir(botId), backupName);
        await atomicWriteFile(backupPath, existing);
        backupFile = backupName;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    await atomicWriteFile(file, normalized);
    if (syncDb && typeof workstation?.updateBot === 'function') {
      const parsed = extractSoulSections(normalized);
      const patch = {};
      if (parsed.purpose !== undefined) patch.purpose = parsed.purpose;
      if (parsed.instructions !== undefined) patch.instructions = parsed.instructions;
      if (Object.keys(patch).length) {
        workstation.updateBot(bot.id, patch);
      }
    }
    const s = await fs.stat(file);
    return {
      botId: bot.id,
      botName: bot.name,
      path: file,
      exists: true,
      content: normalized,
      backupFile,
      updatedAt: s.mtime.toISOString(),
    };
  }

  async function write(botId, content, options = {}) {
    return withBotLock(botId, () => writeUnlocked(botId, content, options));
  }

  async function syncFromBot(bot) {
    if (!bot?.id) return null;
    return withBotLock(bot.id, async () => {
      const file = soulPath(bot.id);
      let exists = false;
      try {
        await fs.access(file);
        exists = true;
      } catch {}
      if (!exists) {
        return writeUnlocked(bot.id, renderInitialBotSoul(bot), { syncDb: false });
      }
      const current = await fs.readFile(file, 'utf8');
      let next = current;
      if (typeof bot.purpose === 'string' && bot.purpose.trim()) {
        const purposeBlock = `## 职责（Purpose）\n${bot.purpose.trim()}\n`;
        if (/^##\s+[^\n]*(?:职责|Purpose)[^\n]*\n[\s\S]*?(?=^##\s+|(?![\s\S]))/imu.test(next)) {
          next = next.replace(/^##\s+[^\n]*(?:职责|Purpose)[^\n]*\n[\s\S]*?(?=^##\s+|(?![\s\S]))/imu, () => `${purposeBlock}\n`);
        }
      }
      if (next !== current) {
        return writeUnlocked(bot.id, next, { syncDb: false });
      }
      return read(bot.id);
    });
  }

  async function appendEvolutionRule(botId, { date, proposalId = '', rule = '' } = {}) {
    return withBotLock(botId, async () => {
      const current = await read(botId);
      const { bullet } = buildEvolutionDiff({
        botId,
        date: date || now().toISOString().slice(0, 10),
        proposalId,
        rule,
        existingContent: current.content,
      });
      if (current.content.includes(bullet)) {
        return { ...current, alreadyPresent: true, backupFile: null, bullet };
      }
      let next;
      if (current.content.includes(EVOLUTION_HEADING)) {
        next = `${current.content.trimEnd()}\n${bullet}\n`;
      } else {
        next = `${current.content.trimEnd()}\n\n${EVOLUTION_HEADING}\n${bullet}\n`;
      }
      const written = await writeUnlocked(botId, next, { syncDb: true });
      return { ...written, alreadyPresent: false, bullet };
    });
  }

  async function promptExcerpt(botId, maxChars = 1200) {
    if (!botId) return '';
    try {
      const file = soulPath(botId);
      const text = await fs.readFile(file, 'utf8');
      const cleaned = text.replace(/<!--[\s\S]*?-->/g, '').trim();
      if (!cleaned) return '';
      return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
    } catch {
      return '';
    }
  }

  return {
    soulPath,
    stat,
    read,
    write,
    listBackups,
    syncFromBot,
    appendEvolutionRule,
    promptExcerpt,
  };
}
