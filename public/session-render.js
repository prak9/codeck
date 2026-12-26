// 侧栏渲染签名。普通模式与 Remote 模式每收到一帧 sessions 快照若直接整块重建列表
// DOM，在任一会话工作时按 750ms 推送 —— activityAt 与 agent.activity 每秒都在变，
// 会持续拆重建节点（与 xterm 抢主线程，或在 Remote 侧栏吞点击/打断滚动）。
// 侧栏真正显示的只有名字、状态、粗粒度相对时间、图标与便签摘要：相对时间是分桶的，
// 秒级抖动多数根本不改变渲染结果。据此算签名，没变就跳过整轮 DOM 重建。
export function sessionRenderFields(session, { status, timeLabel, summary = () => '' }) {
  return [
    session?.name || '',
    status(session),
    timeLabel(session?.activityAt),
    session?.agent?.kind || '',
    summary(session) || '',
  ].join('\u001f');
}

export function remoteThreadRenderFields(thread, {
  status, timeLabel, summary = () => '', active = () => false,
}) {
  const tmux = thread?.tmux || {};
  return [
    thread?.id || '',
    thread?.provider || '',
    tmux.name || '',
    String(Number(tmux.createdAt) || 0),
    thread?.name || '',
    thread?.preview || '',
    tmux.available === false ? '0' : '1',
    thread?.readOnly ? '1' : '0',
    status(thread),
    timeLabel(tmux.activityAt),
    summary(thread) || '',
    active(thread) ? '1' : '0',
  ].join('\u001f');
}

export function sessionsRenderSignature(sessions, {
  status, timeLabel, summary = () => '', row, active = '', canManage = false, extra = '',
} = {}) {
  const rows = Array.isArray(sessions) ? sessions : [];
  const formatRow = typeof row === 'function'
    ? row
    : (session) => sessionRenderFields(session, { status, timeLabel, summary });
  return [
    active, String(canManage), extra,
    ...rows.map(formatRow),
  ].join('\u0000');
}
