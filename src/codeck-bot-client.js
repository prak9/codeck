import fs from 'node:fs/promises';
const base = '/api/workstation';

function matchesChannel(channel, reference) {
  return channel.id === reference || channel.username.toLowerCase() === reference.replace(/^@/, '').toLowerCase();
}

function resolveBotRef(bots, reference) {
  const byId = bots.find(b => b.id === reference);
  const matches = byId ? [byId] : bots.filter(b => b.name === reference);
  if (!matches.length) throw new Error('找不到这个 Bot，请用 codeck bot list 核对名称');
  if (matches.length > 1) throw new Error('存在同名 Bot，请使用 codeck bot list 中的 ID');
  return matches[0];
}

export async function runBotCommand(call, area, action, name, options) {
  if (action === 'list') {
    if (name) throw new Error('list 无需名称参数');
    return call(base + (area === 'telegram' ? '/telegram' : '/bots'));
  }
  if (!name?.trim()) throw new Error('请指定工作台 Bot 名称或 ID');
  if (action === 'create') {
    if (!options.session) throw new Error('创建 Bot 需 --session 指定已有主会话');
    const { sessions } = await call('/api/sessions');
    const home = sessions.find(s => s.name === options.session);
    if (!home?.agent?.id || !home.agent.kind || !Number.isSafeInteger(home.createdAt)) throw new Error('主会话不存在或 Agent 身份尚未就绪');
    const target = { session: home.name, createdAt: home.createdAt, provider: home.agent.kind, threadId: home.agent.id };
    let parentBotId;
    if (options.parent) {
      const { bots } = await call(base + '/bots');
      parentBotId = resolveBotRef(bots, options.parent).id;
    }
    const missionConfig = options['mission-file']
      ? JSON.parse(await fs.readFile(options['mission-file'], 'utf8'))
      : undefined;
    return {
      bot: await call(base + '/bots', 'POST', {
        name,
        target,
        ...(options.purpose ? { purpose: options.purpose } : {}),
        ...(options.role ? { role: options.role } : {}),
        ...(parentBotId ? { parentBotId } : {}),
        ...(missionConfig ? { missionConfig } : {}),
      }),
    };
  }
  const { bots } = await call(base + '/bots');
  const bot = resolveBotRef(bots, name);
  if (action === 'update') {
    const patch = {};
    if (options.purpose !== undefined) patch.purpose = options.purpose;
    if (options.role !== undefined) patch.role = options.role;
    if (options.parent !== undefined) {
      patch.parentBotId = options.parent === 'none' ? null : resolveBotRef(bots, options.parent).id;
    }
    if (options.session) {
      const { sessions } = await call('/api/sessions');
      const home = sessions.find(s => s.name === options.session);
      if (!home?.agent?.id || !home.agent.kind || !Number.isSafeInteger(home.createdAt)) {
        throw new Error('目标主会话不存在或 Agent 身份尚未就绪');
      }
      patch.target = { session: home.name, createdAt: home.createdAt, provider: home.agent.kind, threadId: home.agent.id };
    }
    if (options['mission-file']) {
      patch.missionConfig = JSON.parse(await fs.readFile(options['mission-file'], 'utf8'));
    }
    return { bot: await call(`${base}/bots/${encodeURIComponent(bot.id)}`, 'PATCH', patch) };
  }
  if (action === 'org') {
    return call(`${base}/bots/${encodeURIComponent(bot.id)}/org`);
  }
  if (action === 'soul') {
    const soulEndpoint = `${base}/bots/${encodeURIComponent(bot.id)}/soul`;
    if (options.file) {
      const content = await fs.readFile(options.file, 'utf8');
      return call(soulEndpoint, 'PUT', { content });
    }
    return call(soulEndpoint);
  }
  if (action === 'soul-backups') {
    return call(`${base}/bots/${encodeURIComponent(bot.id)}/soul/backups`);
  }
  if (action !== 'show' && !options.telegram) throw new Error('请用 --telegram 指定 Telegram 用户名或数字 ID');
  const endpoint = base + '/bots/' + encodeURIComponent(bot.id) + '/telegram';
  const { bound, available } = await call(endpoint);
  let current = bound;
  if (action === 'bind-telegram' && !bound) {
    const channel = available.find(c => matchesChannel(c, options.telegram));
    if (!channel) throw new Error('此 Telegram 机器人不可绑定，请用 codeck telegram list 检查连接和归属');
    await call(endpoint, 'PUT', { channelId: channel.id });
    current = (await call(endpoint)).bound;
    if (current?.id !== channel.id) throw new Error('绑定状态已变化，请用 codeck bot show 核实');
  } else if (action !== 'show') {
    if (!bound || !matchesChannel(bound, options.telegram)) throw new Error('当前绑定与指定的 Telegram 机器人不匹配，请先用 codeck bot show 核实');
    if (action === 'unbind-telegram') {
      await call(endpoint, 'DELETE', { channelId: bound.id, key: bound.key });
      current = (await call(endpoint)).bound;
      if (current) throw new Error('绑定状态已变化，请用 codeck bot show 核实');
    }
  }
  return { bot, telegram: current ? { id: current.id, username: current.username, status: current.status } : null };
}
