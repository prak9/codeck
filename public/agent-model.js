import { stripTerminalInputResidue } from './terminal-input.js';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function turnErrorText(error) {
  if (error == null || error === '') return '';
  if (typeof error === 'string') return error;
  if (typeof error?.message === 'string' && error.message.trim()) return error.message.trim();
  try {
    return JSON.stringify(error, (_key, value) => value == null ? undefined : value, 2);
  } catch {
    return String(error);
  }
}

function copyItem(item) {
  if (!item || typeof item !== 'object') return { id: crypto.randomUUID(), type: 'unknown' };
  return {
    ...item,
    content: Array.isArray(item.content) ? item.content.map((part) => ({ ...part })) : item.content,
    changes: Array.isArray(item.changes) ? item.changes.map((change) => ({ ...change })) : item.changes,
    arguments: item.arguments && typeof item.arguments === 'object' ? { ...item.arguments } : item.arguments,
    delivery: item.delivery && typeof item.delivery === 'object' ? { ...item.delivery } : item.delivery,
  };
}

function copyTurn(turn) {
  return {
    ...(turn || {}),
    id: turn?.id || crypto.randomUUID(),
    status: turn?.status || 'completed',
    items: asArray(turn?.items).map(copyItem),
  };
}

function threadUserMessageEntries(thread) {
  return asArray(thread?.turns).flatMap((turn, turnIndex) => (
    asArray(turn?.items).filter((item) => item?.type === 'userMessage')
      .map((item) => ({ item, turn, turnIndex }))
  ));
}

function threadUserMessages(thread) {
  return threadUserMessageEntries(thread).map((entry) => entry.item);
}

export function usersAfterDeliveryBaseline(thread, delivery) {
  if (delivery?.baselineVersion !== 2) return null;
  const incoming = threadUserMessageEntries(thread).filter((entry) => !entry.item.delivery);
  if (delivery.baselineUserMessageId) {
    const anchorIndex = incoming.findIndex((entry) => entry.item.id === delivery.baselineUserMessageId);
    return anchorIndex < 0 ? null : incoming.slice(anchorIndex + 1);
  }
  if (delivery.baselineTurnId) {
    const turnIndex = asArray(thread?.turns).findIndex((turn) => turn.id === delivery.baselineTurnId);
    return turnIndex < 0 ? null : incoming.filter((entry) => entry.turnIndex > turnIndex);
  }
  return incoming;
}

export function userMessageMatchCount(provider, actualText, wantedText) {
  if (!wantedText) return 0;
  if (actualText === wantedText) return 1;
  // AGY dequeues multiple user messages submitted during a running turn into one
  // newline-joined step_type=14 record, while each submission keeps its own receipt.
  if (provider !== 'agy') return 0;
  let count = 0;
  for (let offset = 0; offset <= actualText.length - wantedText.length;) {
    const index = actualText.indexOf(wantedText, offset);
    if (index < 0) break;
    const end = index + wantedText.length;
    if ((index === 0 || actualText[index - 1] === '\n')
      && (end === actualText.length || actualText[end] === '\n')) {
      count += 1;
      offset = end + 1;
    } else {
      const nextLine = actualText.indexOf('\n', index);
      if (nextLine < 0) break;
      offset = nextLine + 1;
    }
  }
  return count;
}

export function matchingUserAfterDeliveryBaseline(thread, deliveryItem) {
  const commandId = deliveryItem.delivery?.commandId
    || (deliveryItem.id?.startsWith('delivery:') ? deliveryItem.id.slice(9) : null);
  const confirmation = commandId && asArray(thread?.deliveryConfirmations)
    .find(entry => entry.commandId === commandId && typeof entry.itemId === 'string' && entry.itemId);
  if (confirmation) return threadUserMessages(thread).find(item => item.id === confirmation.itemId)
    || { id: confirmation.itemId, type: 'userMessage' };
  if (thread?.deliveryConfirmationMode === 'server' || deliveryItem.delivery?.serverManaged) return null;
  const candidates = usersAfterDeliveryBaseline(thread, deliveryItem.delivery);
  if (!candidates) return null;
  const ordinal = Number.isSafeInteger(deliveryItem.delivery?.baselineMatchingTextCount)
    && deliveryItem.delivery.baselineMatchingTextCount >= 0
    ? deliveryItem.delivery.baselineMatchingTextCount
    : 0;
  const provider = deliveryItem.delivery?.provider || thread?.provider;
  const wanted = userMessageText(deliveryItem);
  let seen = 0;
  for (const entry of candidates) {
    const matches = userMessageMatchCount(provider, userMessageText(entry.item), wanted);
    if (seen + matches > ordinal) return entry.item;
    seen += matches;
  }
  return null;
}

export function isUserMessageDeliveryConfirmed(thread, { text, ...delivery }) {
  return Boolean(matchingUserAfterDeliveryBaseline(thread, {
    content: [{ type: 'text', text }], delivery,
  }));
}

export function isUserMessageDeliveryReceived(thread, delivery) {
  if (isUserMessageDeliveryConfirmed(thread, delivery)) return true;
  const commandId = delivery?.commandId;
  if (!commandId) return false;
  return asArray(thread?.receivedDeliveryIds).includes(commandId)
    || threadUserMessages(thread).some(item => item.delivery?.status === 'received'
      && (item.delivery.commandId === commandId || item.id === `delivery:${commandId}`));
}

export function threadExecutionState(thread, { waitingForInput = false } = {}) {
  if (waitingForInput || thread?.tmux?.question) return 'waitingForInput';
  if (thread?.tmux?.status === 'working') return 'working';
  if (thread?.tmux?.status === 'background') return 'background';
  if (thread?.tmux?.available === false) return 'unknown';
  if (thread?.tmux?.status === 'done') return 'idle';
  if (latestRunningTurn(thread) || thread?.status?.type === 'active') return 'working';
  const latest = asArray(thread?.turns).findLast(turn => !turn.deliveryOnly && !turn.localOnly);
  if (latest?.status === 'failed' || latest?.status === 'errored' || latest?.error) return 'failed';
  if (thread?.tmux?.status === 'done' || thread?.status?.type === 'idle') return 'idle';
  return 'unknown';
}

function resolvedDeliveryItems(current, refreshed) {
  const resolved = new Map();
  const target = refreshed?.provider || !current?.provider
    ? refreshed
    : { ...refreshed, provider: current.provider };
  for (const delivery of threadUserMessages(current).filter((item) => item.delivery)) {
    const actual = matchingUserAfterDeliveryBaseline(target, delivery);
    if (actual) resolved.set(delivery.id, actual);
  }
  return resolved;
}

function settleObservedItem(item, turnStatus) {
  if (item?.type === 'userMessage'
    || (item?.status !== 'inProgress' && item?.status !== 'running')
    || turnStatus === 'inProgress' || turnStatus === 'running') return item;
  return { ...item, status: turnStatus === 'failed' || turnStatus === 'errored' ? 'failed' : 'completed' };
}

function monotonicObservedValue(current, incoming) {
  if (incoming == null) return current;
  if (typeof current === 'string' && typeof incoming === 'string'
    && current.startsWith(incoming)) return current;
  if (Array.isArray(current) && Array.isArray(incoming)
    && current.length >= incoming.length
    && incoming.every((value, index) => value === current[index])) return current;
  return incoming;
}

function mergeObservedItem(current, incoming) {
  if (!current || current.type !== incoming?.type) return incoming;
  const merged = { ...incoming };
  for (const key of ['text', 'summary', 'aggregatedOutput', 'output']) {
    if (current[key] != null) merged[key] = monotonicObservedValue(current[key], incoming[key]);
  }
  if (current.delivery && incoming.delivery) {
    merged.delivery = { ...current.delivery, ...incoming.delivery };
    if (current.delivery.status === 'received') {
      merged.delivery.status = 'received';
      merged.delivery.submissionStatus = 'submitted';
    }
  }
  return merged;
}

function mergeTurnItems(current, incoming, resolvedDeliveries = new Map(), incomingItemIds = new Set()) {
  const currentItems = asArray(current?.items);
  const incomingItems = asArray(incoming?.items);
  if (!currentItems.length) return incoming;
  const currentById = new Map(currentItems.map((item) => [item.id, item]));
  const deliveryByActualId = new Map([...resolvedDeliveries].map(([deliveryId, item]) => [item.id, deliveryId]));
  const items = incomingItems.map((incomingItem) => {
    const currentItem = currentById.get(incomingItem.id)
      || currentById.get(deliveryByActualId.get(incomingItem.id));
    const settled = settleObservedItem(mergeObservedItem(currentItem, incomingItem), incoming?.status);
    return currentItem && JSON.stringify(currentItem) === JSON.stringify(settled) ? currentItem : settled;
  });

  const resolvedId = (item) => resolvedDeliveries.get(item.id)?.id || item.id;
  for (let currentIndex = 0; currentIndex < currentItems.length; currentIndex += 1) {
    const currentItem = currentItems[currentIndex];
    if (resolvedDeliveries.has(currentItem.id)
      || (currentItem.delivery && incomingItemIds.has(currentItem.id))
      || items.some((item) => item.id === currentItem.id)) continue;
    let insertionIndex = -1;
    for (let index = currentIndex - 1; index >= 0; index -= 1) {
      const previous = items.findIndex((item) => item.id === resolvedId(currentItems[index]));
      if (previous >= 0) {
        insertionIndex = previous + 1;
        break;
      }
    }
    if (insertionIndex < 0) {
      for (let index = currentIndex + 1; index < currentItems.length; index += 1) {
        const next = items.findIndex((item) => item.id === resolvedId(currentItems[index]));
        if (next >= 0) {
          insertionIndex = next;
          break;
        }
      }
    }
    items.splice(insertionIndex < 0 ? items.length : insertionIndex, 0,
      settleObservedItem(currentItem, incoming?.status));
  }
  return { ...incoming, items };
}

function removeUserMessage(thread, itemId) {
  let changed = false;
  const turns = asArray(thread?.turns).flatMap((turn) => {
    const items = asArray(turn.items).filter((item) => item.id !== itemId);
    if (items.length === asArray(turn.items).length) return [turn];
    changed = true;
    if (turn.deliveryOnly && !items.length) return [];
    return [{ ...turn, items }];
  });
  return changed ? { ...thread, turns } : thread;
}

export function tmuxSessionsToThreads(sessions) {
  return asArray(sessions).flatMap((session) => {
    if (!session?.name) return [];
    const provider = session.agent?.kind || 'shell';
    const available = provider === 'shell' || Boolean(session.agent.id);
    // 有结构化会话的, pane 摘录走 thread 通道 (只发给正在看的人), 不在这里广播。
    // 但 shell 会话与还没暴露 thread id 的 agent 会话从不调 openThread ——
    // openShellThread / openPendingThread 直接以 turns: [] 建线程, 会话列表是它们
    // 唯一的内容来源, 摘掉就连最近的输出都看不到。
    const liveOutput = provider === 'shell'
      ? session.liveOutput
      : (session.agent?.id ? '' : session.agent?.liveOutput);
    return [{
      id: session.agent?.id || `tmux:${provider}:${session.name}`,
      provider,
      readOnly: provider === 'codex',
      tmux: {
        name: session.name,
        ...(session.createdAt != null ? { createdAt: session.createdAt } : {}),
        title: session.agent?.name || session.name,
        activityAt: session.activityAt,
        ...(session.interactionAt != null ? { interactionAt: session.interactionAt } : {}),
        ...(session.checkpoint ? { checkpoint: session.checkpoint } : {}),
        status: session.status === 'working' || session.status === 'background'
          ? session.status
          : 'done',
        available,
        ...(session.agent?.hasBackgroundProcess ? { hasBackgroundProcess: true } : {}),
        ...(provider === 'agy' && !available && session.agent?.commandMenu ? { nativeCommand: session.agent.commandMenu } : {}),
        ...(['qodercli', 'codex'].includes(provider) && session.agent?.question ? { question: session.agent.question } : {}),
        ...(session.agent?.activity ? { activity: session.agent.activity } : {}),
        ...(liveOutput ? { liveOutput } : {}),
      },
    }];
  });
}

export function findTmuxThreadTarget(threads, target) {
  if (!target?.id || !target?.provider) return null;
  const sessionName = target.tmux?.name;
  return asArray(threads).find((thread) => (
    thread.id === target.id
    && thread.provider === target.provider
    && (!sessionName || thread.tmux?.name === sessionName)
  )) || null;
}

export function findTmuxThreadReplacement(threads, currentThread) {
  const currentTmux = currentThread?.tmux;
  if (!currentTmux?.name) return null;
  const sameSession = asArray(threads).filter((thread) => thread.tmux?.name === currentTmux.name);
  if (currentThread.provider === 'shell') {
    return sameSession.find((thread) => thread.provider !== 'shell') || null;
  }
  const shell = sameSession.find((thread) => thread.provider === 'shell');
  if (shell) return shell;
  return sameSession.find((thread) => (
    thread.provider === currentThread.provider
    && thread.id !== currentThread.id
  )) || null;
}

export function normalizeAgentThread(provider, thread) {
  return {
    ...(thread || {}),
    id: thread?.id || '',
    provider,
    preview: thread?.name || thread?.preview || '新会话',
    turns: asArray(thread?.turns).map(copyTurn),
  };
}

export function userMessageDeliveryBaseline(thread, text) {
  const entries = threadUserMessageEntries(thread);
  const actual = entries.filter((entry) => !entry.item.delivery);
  const anchor = actual.at(-1);
  const baselineUserMessageId = typeof anchor?.item.id === 'string' && anchor.item.id
    ? anchor.item.id
    : null;
  const baselineTurnId = anchor?.turn.id || [...asArray(thread?.turns)]
    .reverse().find((turn) => !turn.deliveryOnly)?.id || null;
  const baselineMatchingTextCount = entries.filter(({ item }) => (
    item.delivery?.baselineVersion === 2
    && item.delivery.baselineUserMessageId === baselineUserMessageId
    && item.delivery.baselineTurnId === baselineTurnId
    && item.delivery.status !== 'unknown'
    && item.delivery.submissionStatus !== 'unconfirmed'
    && userMessageText(item) === text
  )).length;
  const lastItem = asArray(thread?.turns).filter(turn => !turn.deliveryOnly && !turn.localOnly)
    .flatMap(turn => asArray(turn.items)).findLast(item => !item.delivery && item.type !== 'terminalOutput');
  return {
    baselineVersion: 2,
    baselineUserMessageId,
    baselineTurnId,
    baselineMatchingTextCount,
    ...(lastItem?.id ? { baselineLastItemId: lastItem.id } : {}),
  };
}

// Reconnect hints contain evidence to look up, not instructions to submit input.
// Include failed-RPC attempts as well as accepted cards; an accepted send may
// have left pendingDeliveries before the server lost its confirmation cache.
export function sessionDeliveryReceipts(thread, attempts, target) {
  if (!['codex', 'agy'].includes(target?.provider)) return [];
  const matching = candidate => candidate?.provider === target.provider
    && (candidate.threadId || candidate.id) === target.threadId
    && (candidate.tmuxSession || candidate.tmux?.name || '') === (target.tmuxSession || '');
  const candidates = matching(thread) ? threadUserMessages(thread)
    .filter(item => item.delivery).map(item => ({ ...item.delivery, text: userMessageText(item),
      commandId: item.delivery.commandId || item.id?.slice(9) })) : [];
  candidates.push(...asArray(attempts).filter(attempt => attempt.blocked && matching(attempt)));
  const receipts = new Map();
  let size = 2;
  for (const candidate of candidates) {
    if (candidate.baselineVersion !== 2 || !candidate.commandId || !candidate.text
      || candidate.text.startsWith('/') || receipts.has(candidate.commandId)) continue;
    const receipt = {
      commandId: candidate.commandId, text: candidate.text, baselineVersion: 2,
      baselineUserMessageId: candidate.baselineUserMessageId || null,
      baselineTurnId: candidate.baselineTurnId || null,
      baselineMatchingTextCount: candidate.baselineMatchingTextCount || 0,
      ...(candidate.baselineLastItemId ? { baselineLastItemId: candidate.baselineLastItemId } : {}),
    };
    const length = new TextEncoder().encode(JSON.stringify(receipt)).byteLength + 1;
    // Leave room for the openThread envelope under the 128 KiB WS limit.
    if (receipts.size >= 32) break;
    if (size + length > 120_000) continue;
    receipts.set(receipt.commandId, receipt);
    size += length;
  }
  return [...receipts.values()];
}

// An input belongs after what was visible when sent, not before every output in
// its turn. Keep consecutive receipts at the same anchor in submission order.
export function deliveryInsertionIndex(items, lastItemId) {
  const anchor = lastItemId ? items.findIndex(item => item.id === lastItemId) : -1;
  if (anchor < 0) return items.length;
  let index = anchor + 1;
  while (items[index]?.delivery) index += 1;
  return index;
}

function renderedThreadMetadata(thread) {
  return JSON.stringify([
    thread?.id,
    thread?.name,
    thread?.preview,
    thread?.cwd,
    thread?.readOnly,
    thread?.status,
    thread?.liveOutput,
    thread?.nativeCommand?.text,
    thread?.deliveryConfirmations,
    thread?.deliveryConfirmationMode,
    thread?.receivedDeliveryIds,
    thread?.dismissedDeliveryIds,
    thread?.unconfirmedDeliveryIds,
    thread?.historyError,
    thread?.historyLoading,
    thread?.truncated,
    thread?.oldestTurnId,
  ]);
}

export function reconcileAgentThreadRefresh(current, refreshed) {
  if (!current || current.id !== refreshed?.id
    || (current.provider && refreshed?.provider && current.provider !== refreshed.provider)
    || (current.tmux?.name && refreshed?.tmux?.name && current.tmux.name !== refreshed.tmux.name)) return refreshed;
  // AGY history reads omit pane state. Only a pane snapshot can close its menu.
  if (current.provider === 'agy' && current.nativeCommand && !Object.hasOwn(refreshed, 'nativeCommand')) {
    refreshed = { ...refreshed, nativeCommand: current.nativeCommand };
  }
  if (asArray(current.receivedDeliveryIds).length) {
    refreshed = { ...refreshed, receivedDeliveryIds: [...new Set([
      ...current.receivedDeliveryIds, ...asArray(refreshed.receivedDeliveryIds),
    ])] };
  }
  const allCurrentTurns = asArray(current.turns);
  // 流只推尾部窗口时 (refreshed.truncated), 窗口之前的历史不在这一帧里 —— 它们
  // 是已有的, 不是被删的。不保留就等于每秒把用户往回翻的历史清一次。
  // 没有该标记时保持原语义: 服务端没给的 turn 就是被删了。
  const firstSharedTurn = refreshed?.truncated
    ? allCurrentTurns.findIndex((turn) => turn.id === asArray(refreshed.turns)[0]?.id)
    : -1;
  // A reconnect may advance by an entire tail window. No overlap does not mean
  // the history the user already loaded was deleted.
  const windowStart = refreshed?.truncated && firstSharedTurn < 0 ? allCurrentTurns.length : firstSharedTurn;
  if (firstSharedTurn > 0) refreshed = {
    ...refreshed, truncated: Boolean(current.truncated),
    oldestTurnId: current.oldestTurnId || allCurrentTurns[0]?.id || null,
    historyCursor: current.historyCursor || null,
  };
  const resolvedDeliveries = resolvedDeliveryItems(current, refreshed);
  const refreshedItemIds = new Set(asArray(refreshed.turns).flatMap((turn) => (
    asArray(turn?.items).map((item) => item?.id).filter(Boolean)
  )));
  let retainedChanged = false;
  const retained = (windowStart > 0 ? allCurrentTurns.slice(0, windowStart) : []).flatMap(turn => {
    const items = asArray(turn.items).filter(item => !resolvedDeliveries.has(item.id)
      && !(item.delivery && refreshedItemIds.has(item.id)));
    if (items.length === asArray(turn.items).length) return [turn];
    retainedChanged = true;
    return !items.length && turn.deliveryOnly ? [] : [{ ...turn, items }];
  });
  const currentTurns = windowStart > 0 ? allCurrentTurns.slice(windowStart) : allCurrentTurns;
  const currentById = new Map(currentTurns.map((turn) => [turn.id, turn]));
  const refreshedTurnIds = new Set(asArray(refreshed.turns).map((turn) => turn.id));
  const turns = asArray(refreshed.turns).flatMap((turn) => {
    const existing = currentById.get(turn.id);
    if (!existing) return [turn];
    const merged = mergeTurnItems(existing, turn, resolvedDeliveries, refreshedItemIds);
    if (merged.deliveryOnly && !asArray(merged.items).length) return [];
    return [JSON.stringify(existing) === JSON.stringify(merged) ? existing : merged];
  });
  for (const turn of currentTurns) {
    if ((!turn.deliveryOnly && !turn.localOnly) || refreshedTurnIds.has(turn.id)) continue;
    const items = asArray(turn.items).filter((item) => (
      !resolvedDeliveries.has(item.id) && !refreshedItemIds.has(item.id)
    ));
    if (!items.length) continue;
    turns.push(items.length === asArray(turn.items).length ? turn : { ...turn, items });
  }
  const sameTurns = turns.length === currentTurns.length
    && turns.every((turn, index) => turn === currentTurns[index]);
  if (sameTurns && !retainedChanged && renderedThreadMetadata(current) === renderedThreadMetadata(refreshed)) return current;
  return {
    ...refreshed,
    turns: sameTurns && !retainedChanged ? allCurrentTurns : retained.length ? [...retained, ...turns] : turns,
    ...(current?.tmux ? { tmux: { ...current.tmux } } : {}),
  };
}

export function normalizeInteractionQuestions(params) {
  return asArray(params?.questions).slice(0, 4).map((question, index) => ({
    id: typeof question?.id === 'string' && question.id ? question.id : `question-${index + 1}`,
    header: question?.header || `问题 ${index + 1}`,
    question: question?.question || '请补充信息',
    options: asArray(question?.options).slice(0, 8).map((option) => (
      typeof option === 'string'
        ? { label: option, description: '' }
        : { label: option?.label || '', description: option?.description || '' }
    )).filter((option) => option.label),
    multiSelect: Boolean(question?.multiSelect),
    isOther: Boolean(question?.isOther),
    isSecret: Boolean(question?.isSecret),
  }));
}

function mergeTurn(current, incoming) {
  if (!current) return copyTurn(incoming);
  const incomingItems = asArray(incoming?.items);
  return mergeTurnItems(current, {
    ...current,
    ...(incoming || {}),
    items: incomingItems.length ? incomingItems.map(copyItem) : current.items,
  });
}

function updateTurn(thread, turnId, update) {
  const turns = asArray(thread.turns);
  const index = turns.findIndex((candidate) => candidate.id === turnId);
  const current = index < 0
    ? { id: turnId || crypto.randomUUID(), status: 'inProgress', items: [] }
    : turns[index];
  const next = update(current, index >= 0);
  if (next === current && index >= 0) return thread;
  const updated = [...turns];
  if (index < 0) updated.push(next);
  else updated[index] = next;
  return { ...thread, turns: updated };
}

export function applyAgentEvent(currentThread, method, params = {}) {
  if (!currentThread || params.threadId !== currentThread.id) return currentThread;
  if (method === 'turn/started' || method === 'turn/completed') {
    const incoming = params.turn || { id: params.turnId };
    const turnId = incoming.id || params.turnId;
    const observed = updateTurn(currentThread, turnId, () => copyTurn({ ...incoming, id: turnId }));
    let thread = currentThread;
    for (const id of resolvedDeliveryItems(currentThread, observed).keys()) {
      thread = removeUserMessage(thread, id);
    }
    return updateTurn(thread, turnId, (turn, exists) => (
      exists ? mergeTurn(turn, incoming) : copyTurn({ ...incoming, id: turnId })
    ));
  }
  if (method === 'item/started' || method === 'item/completed') {
    const item = copyItem(params.item);
    let thread = currentThread;
    const targetTurn = asArray(thread.turns).find((turn) => turn.id === params.turnId);
    if (thread.deliveryConfirmationMode !== 'server' && item.type === 'userMessage'
      && !asArray(targetTurn?.items).some((candidate) => candidate.id === item.id)) {
      const text = userMessageText(item);
      const delivery = text && threadUserMessages(thread).find((candidate) => (
        candidate.delivery && userMessageText(candidate) === text
      ));
      if (delivery) thread = removeUserMessage(thread, delivery.id);
    }
    return updateTurn(thread, params.turnId, (turn) => {
      const items = asArray(turn.items);
      let index = items.findIndex((candidate) => candidate.id === item.id);
      if (index < 0 && thread.deliveryConfirmationMode !== 'server' && item.type === 'userMessage') {
        index = items.findIndex((candidate) => (
          candidate.type === 'userMessage'
          && candidate.delivery
          && userMessageText(candidate) === userMessageText(item)
        ));
      }
      const updated = [...items];
      if (index < 0) updated.push(item);
      else updated[index] = { ...items[index], ...item };
      return { ...turn, items: updated };
    });
  }
  if (method === 'item/agentMessage/delta') {
    return updateTurn(currentThread, params.turnId, (turn) => {
      const items = asArray(turn.items);
      const index = items.findIndex((candidate) => candidate.id === params.itemId);
      const item = index < 0
        ? { id: params.itemId, type: 'agentMessage', text: params.delta || '' }
        : { ...items[index], text: `${items[index].text || ''}${params.delta || ''}` };
      const updated = [...items];
      if (index < 0) updated.push(item);
      else updated[index] = item;
      return { ...turn, items: updated };
    });
  }
  if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
    return updateTurn(currentThread, params.turnId, (turn) => {
      const items = asArray(turn.items);
      const index = items.findIndex((candidate) => candidate.id === params.itemId);
      const existing = index < 0
        ? { id: params.itemId, type: 'commandExecution', command: '', status: 'inProgress' }
        : items[index];
      const item = {
        ...existing,
        aggregatedOutput: `${existing.aggregatedOutput || ''}${params.delta || ''}`,
      };
      const updated = [...items];
      if (index < 0) updated.push(item);
      else updated[index] = item;
      return { ...turn, items: updated };
    });
  }
  if (method === 'thread/status/changed') {
    return { ...currentThread, status: params.status };
  }
  if (method === 'error') {
    return updateTurn(currentThread, params.turnId || `error-${Date.now()}`, (turn) => ({
      ...turn,
      status: 'failed',
      error: turnErrorText(params.message || params.error) || 'Agent request failed',
    }));
  }
  return currentThread;
}

export function applyAcceptedUserMessage(currentThread, {
  turnId, text, commandId, baselineVersion, baselineUserMessageId, baselineTurnId,
  baselineMatchingTextCount, baselineLastItemId, inputWasQueued = false, inputReceived = false, submissionStatus,
} = {}) {
  if (!currentThread || !commandId || currentThread.dismissedDeliveryIds?.includes(commandId) || typeof text !== 'string' || !text.trim()) {
    return currentThread;
  }
  const id = `delivery:${commandId}`;
  const currentUsers = threadUserMessages(currentThread);
  if (currentUsers.some((item) => item.id === id)) return currentThread;
  const fallback = userMessageDeliveryBaseline(currentThread, text);
  const delivery = baselineVersion === 2 ? {
    status: 'accepted',
    baselineVersion,
    baselineUserMessageId: baselineUserMessageId || null,
    baselineTurnId: baselineTurnId || null,
    baselineMatchingTextCount: Number.isSafeInteger(baselineMatchingTextCount)
      && baselineMatchingTextCount >= 0 ? baselineMatchingTextCount : 0,
    ...(inputWasQueued ? { inputWasQueued: true } : {}),
    ...(baselineLastItemId ? { baselineLastItemId } : {}),
  } : { status: 'accepted', ...fallback };
  if (inputReceived) delivery.status = 'received';
  if (submissionStatus === 'submitted' || submissionStatus === 'unconfirmed') {
    delivery.submissionStatus = submissionStatus;
  }
  delivery.commandId = commandId;
  const acceptedItem = {
    id,
    type: 'userMessage',
    content: [{ type: 'text', text }],
    delivery,
  };
  if (matchingUserAfterDeliveryBaseline(currentThread, acceptedItem)) return currentThread;
  const anchoredTurn = inputWasQueued && delivery.baselineLastItemId
    && asArray(currentThread.turns).find(turn => asArray(turn.items).some(item => item.id === delivery.baselineLastItemId));
  const queuedTurnId = inputWasQueued
    ? anchoredTurn?.id || asArray(currentThread.turns).find(turn => turn.id === baselineTurnId)?.id
    : null;
  const targetTurnId = turnId || queuedTurnId || `delivery-turn:${commandId}`;
  return updateTurn(currentThread, targetTurnId, (turn) => {
    const items = asArray(turn.items);
    // The send handler can preserve pre-send pane output after capturing the
    // baseline. That local checkpoint also precedes this input.
    const checkpointId = `terminal-checkpoint:${commandId}`;
    const lastItemId = items.some(item => item.id === checkpointId) ? checkpointId : delivery.baselineLastItemId;
    const nextItems = [...items];
    nextItems.splice(deliveryInsertionIndex(items, lastItemId), 0, acceptedItem);
    return {
      ...turn,
      ...(!turnId && !queuedTurnId ? { status: 'completed', deliveryOnly: true } : {}),
      items: nextItems,
    };
  });
}

export function latestRunningTurn(thread) {
  // AGY reads SQLite steps without live structured streaming items or mid-turn steering;
  // its live progress and follow-up receipts are driven by tmux.status and AgentHub.
  if (thread?.provider === 'agy') return null;
  if (thread?.tmux?.question || ['done', 'background'].includes(thread?.tmux?.status)) return null;
  const latest = asArray(thread?.turns).findLast(turn => !turn.deliveryOnly && !turn.localOnly);
  return ['inProgress', 'running'].includes(latest?.status) ? latest : null;
}

export function effectiveTurnStatus(turn, thread, provider = thread?.provider) {
  const kind = provider || thread?.provider;
  if (turn?.status === 'inProgress' && kind === 'agy' && thread?.tmux?.status === 'done') {
    return 'completed';
  }
  return turn?.status;
}

export function checkpointTerminalActivity(currentThread, { commandId, output, turnId } = {}) {
  const capturedOutput = output != null;
  if (!currentThread || currentThread.provider === 'shell' || !commandId
    || (!capturedOutput
      && (currentThread.tmux?.status !== 'working' || latestRunningTurn(currentThread)))) return currentThread;
  const text = String(output ?? currentThread.liveOutput ?? currentThread.tmux?.liveOutput ?? '').trimEnd();
  if (!text.trim()) return currentThread;
  const turns = asArray(currentThread.turns);
  const itemId = `terminal-checkpoint:${commandId}`;
  if (turns.some((turn) => asArray(turn.items).some((item) => (
    item.id === itemId
  )))) return currentThread;
  const item = {
    id: itemId,
    type: 'terminalOutput',
    text,
    status: 'completed',
  };
  const anchoredTurnIndex = turnId ? turns.findIndex((turn) => turn.id === turnId) : -1;
  const turnIndex = anchoredTurnIndex >= 0
    ? anchoredTurnIndex
    : turns.findLastIndex((turn) => !turn.deliveryOnly && (currentThread.provider === 'agy' || turn.status !== 'inProgress'));
  if (turnIndex < 0) {
    const checkpointTurn = {
      id: `terminal-checkpoint-turn:${commandId}`,
      status: 'interrupted',
      localOnly: true,
      items: [item],
    };
    const nextTurnIndex = capturedOutput
      ? turns.findIndex((turn) => turn.status === 'inProgress')
      : -1;
    const updated = [...turns];
    updated.splice(nextTurnIndex < 0 ? turns.length : nextTurnIndex, 0, checkpointTurn);
    return { ...currentThread, turns: updated };
  }
  const updated = [...turns];
  updated[turnIndex] = {
    ...turns[turnIndex],
    items: [...asArray(turns[turnIndex].items), item],
  };
  return { ...currentThread, turns: updated };
}

export function applyTmuxSnapshot(thread, tmux) {
  if (!thread || !tmux) return false;
  const completed = thread.tmux?.status === 'working' && tmux.status !== 'working';
  const commandOutput = thread.tmux?.commandOutput;
  // A slash command repaints the pane before its RPC response arrives. That repaint can
  // already be queued as a transient "working" snapshot and must not immediately close
  // the result dialog. A real turn/started event and the next submission clear it.
  thread.tmux = { ...tmux, ...(commandOutput ? { commandOutput } : {}) };
  return completed;
}

// 工作期间正文的补充节奏。完全不刷会让整段运行的正文一动不动, 跑完一次性全出现;
// 而每 tick 都刷又白费往返 —— pane 卡片已经在显示实时输出了。
export const WORKING_THREAD_REFRESH_MS = 1_500;

export function shouldRefreshTmuxThread(thread, {
  force = false, now = Date.now(), refreshUntil = 0, lastRefreshAt = 0,
} = {}) {
  const tmux = thread?.tmux;
  if (!thread?.id || !tmux?.name || tmux.available === false) return false;
  if (force) return true;
  const working = tmux.status === 'working';
  // The pane excerpt now rides the thread's own stream, so read it from the thread first;
  // keying only on tmux.liveOutput would make this always poll once the session list
  // stopped carrying it, trading the bytes we saved for a round trip per tick.
  const liveOutput = thread.liveOutput || tmux.liveOutput;
  if (working && (liveOutput || tmux.activity === '后台任务运行中')) {
    return now - lastRefreshAt >= WORKING_THREAD_REFRESH_MS;
  }
  return working || now < refreshUntil;
}

export function shouldShowTerminalActivity(thread) {
  const tmux = thread?.tmux;
  if (!tmux) return false;
  if (thread.nativeCommand?.text || tmux.commandOutput?.text) return true;
  if (thread.provider === 'shell' || tmux.available === false) return true;
  if (latestRunningTurn(thread)) return false;
  if (tmux.status === 'working') return true;
  if (!thread.liveOutput && !tmux.liveOutput) return false;

  // 这张卡片只是兜底: Claude 偶尔会渲染出一个从没写进 JSONL 的最终回答，Codex
  // 失败 turn 也可能只有结构化 error 而没有 agentMessage。判据因此是"这一轮有没有
  // 留下回答", 而不是"屏幕上的字和回答对不对得上" ——
  // pane 上除了回答还有工具调用的代码和输出, 它们永远不会出现在 agent 消息里, 所以
  // 那种比对注定不成立, 卡片也就永远不消失。修了两次都在补这个比对, 方向是错的。
  const latest = asArray(thread.turns).at(-1);
  if (asArray(latest?.items).some((item) => item?.type === 'agentMessage' && item.text)) return false;
  if (thread.provider === 'claude') return true;
  return thread.provider === 'codex'
    && (latest?.status === 'failed' || latest?.status === 'errored' || Boolean(latest?.error));
}

export function agentActivityText(thread) {
  const turn = latestRunningTurn(thread);
  if (!turn) return thread?.tmux?.status === 'working'
    ? thread.tmux.activity || '终端 Agent 正在工作'
    : '';
  const items = asArray(turn.items);
  const item = [...items].reverse().find((candidate) => (
    candidate?.status === 'inProgress' || candidate?.status === 'running'
  )) || items.at(-1);
  if (!item) return '正在处理';
  if (item.type === 'reasoning') return '正在思考';
  if (item.type === 'commandExecution') return '正在运行命令';
  if (item.type === 'fileChange') return '正在修改文件';
  if (item.type === 'agentMessage') return '正在回复';
  if (/tool|mcp/i.test(item.type || '')) return '正在调用工具';
  return '正在处理';
}

export function threadTimestamp(thread) {
  const raw = thread?.updatedAt || thread?.createdAt || 0;
  return raw > 10_000_000_000 ? raw : raw * 1000;
}

export function userMessageText(item) {
  const text = typeof item?.content === 'string'
    ? item.content
    : asArray(item?.content).filter((part) => part?.type === 'text' || typeof part?.text === 'string')
      .map((part) => part.text || '').join('\n');
  return stripTerminalInputResidue(text);
}
