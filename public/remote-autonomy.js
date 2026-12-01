export const AUTONOMY_PROGRESS_PROMPT = '请用自己的话简述我的目标和要解决的问题。回答前先只读核对最新工作记录（如日志或结果文件），无法核实时注明上次核实时间。说明做到哪一步、有何新结果或卡点，以及下一步怎么做、怎么验证。只汇报，保持当前执行状态。';
const progressPrompts = new Set([
  AUTONOMY_PROGRESS_PROMPT,
  '请用自己的话简述我的目标和要解决的问题。根据最新记录，说明做到哪一步、有何新结果或卡点，以及下一步怎么做、怎么验证。只汇报，保持当前执行状态。',
  '用你自己的话重述你认为我的目标是什么，以及我试图解决的问题是什么，简要说清先做什么、再做什么，以及怎样验证结果。若已开始，补充具体的进展和卡点。只根据已有信息回答，保持当前执行状态。',
  '用自己的话简短说说，我想解决什么问题，怎样算解决了。现在做到哪了，有什么结果已经验证，还差什么？如果卡住了，说清原因，以及是否需要我决定。只根据已有信息汇报，保持当前执行状态。',
  '请用自己的话说清楚：我真正想解决什么问题？我看到什么变化，才算解决了？再用几句话说说现在做到哪一步了，哪些结果已经验证，哪些还只是推测，还差什么。遇到阻塞时，说清卡在哪里、是否需要我决定。',
]);

export const AUTONOMY_CONFIRM_PROMPT = `确认当前对话中最新的自主任务计划，请开始执行。
先检查原生 goal：若支持 get_goal / create_goal，复用与本计划一致的已有目标，或用已确认的目标、验收和边界创建目标。预算未指定就不设默认值，也不重置已有预算。若已有不同的未完成目标，先说明冲突，不覆盖它。
原生 goal 不可用或创建失败时，说明跨回合续跑可能受限，仍在已授权范围内按 iterate skill 执行。实际成功前不要声称已经启用原生 goal。
按规划中的回执记录开始和结束。阶段性结果不是完成；仍有已授权必做事项就继续。目标经过验证完成后，才将原生 goal 标记完成，再输出自主任务总结。用户中止、预算耗尽或受阻时按工具支持的生命周期交接，不冒报完成。`;

export const AUTONOMY_PLANNING_PROMPT = `请基于最近的讨论，使用 iterate skill，为我规划一个自主迭代任务。先读取该 Skill，并结合项目指令及相关领域 Skill。

简要整理目标、预算、评价标准、范围与约束，以及第一步。区分已完成事项和待推进工作；预算未指定就不设默认值，评价标准未指定时根据目标建立，范围与权限沿用当前项目要求，不自行扩大。

规划保持简短，用自然语言表达，不输出 JSON，不要求我逐项填写。完成后只在当前对话中询问：“按此计划开始、调整计划，还是取消？”然后等待我用普通消息回复。此次规划确认不要调用原生提问工具，也不要发起选择弹窗或 Plan 模式审批；不要替我确认。确认前不执行任务。此约定仅用于自主任务的规划确认，不绕过实际执行所需的权限审批。

我确认后，尝试使用原生 goal 设定目标，并按照 iterate skill，在约定的目标、预算和授权范围内自主推进，并执行其探索、验证、成果保留、预算管理和交接要求。原生 goal 不可用时明确说明，预算未指定就不设默认值。

正常回应我的提问和方向调整；进度问询不代表停止，也不重置预算。收到停止要求后，按 Skill 保存状态并交接。无论自主结束还是用户中止，都在对话中输出简洁清晰的进展、结果和下一步，不只更新状态。

现在只给出简短计划，并等待我确认。`;

export function isProgressPrompt(text) {
  return progressPrompts.has(text);
}
export function isAutonomyObservation(text) {
  return isProgressPrompt(text) || /^\/(?:status|usage)$/u.test(text.trim());
}

export function autonomyKey({ provider, threadId, tmuxSession }) {
  return JSON.stringify([provider, threadId, tmuxSession]);
}

// Render from persisted receipt data, not from a final chat reply that may never
// arrive. Both views show the same report and never invent missing evidence.
export function autonomySummaryRows(run) {
  if (run?.status !== 'completed' || !run.plan) return [];
  return [
    ['结束原因', run.reason || '目标完成'],
    ['目标', run.plan.goal],
    ['进展与结果', run.summary || '尚未收到完整总结，请核对终端。'],
    ['版本与验证', [run.checkpoint?.version, run.checkpoint?.verification].filter(Boolean).join('\n')],
    ['证据位置', run.evidence],
    ['下一步', run.next],
  ].filter(([, value]) => value).map(([label, value]) => [label, autonomyDisplayText(value)]);
}

export function autonomySummaryIndex(run, turns = []) {
  if (run?.summaryReceiptId) {
    const index = turns.findLastIndex(turn => (turn.items || []).some(item => {
      const command = item.type === 'commandExecution' ? item.command
        : item.type === 'mcpToolCall' ? item.arguments : null;
      return command != null && JSON.stringify(command).includes(run.summaryReceiptId);
    }));
    if (index >= 0) return index + 1;
  }
  if (Number.isFinite(run?.stoppedAt)) {
    const index = turns.findIndex(turn => {
      const time = Number(turn.startedAt);
      return Number.isFinite(time) && time * 1000 > run.stoppedAt;
    });
    if (index >= 0) return index;
  }
  // A truncated/older transcript cannot establish the completion position.
  // Keep its collapsed report before visible history, never after new messages.
  return 0;
}

// A tracks the task lifecycle, not whether the CLI is currently busy. Keep this
// presentation separate from execution/stop controls and the latched A colors.
export function autonomyExecutionLabel(run, execution, waitingForInput = false) {
  if (waitingForInput || execution === 'waitingForInput') return '等待你的回答';
  if (!['running', 'exiting'].includes(run?.status)) return null;
  return ({ working: '自主执行中', background: '自主后台运行',
    done: '自主模式·当前空闲', idle: '自主模式·当前空闲' })[execution] || null;
}

export function autonomyPresentation(run) {
  const active = ['running', 'exiting'].includes(run?.status);
  const planning = run?.status === 'planning';
  const completed = run?.status === 'completed';
  const resettable = active || planning || completed || (run?.status === 'error' && run?.exitFailed);
  const phase = ({ running: '执行中', exiting: '总结退出中',
    planning: '等待确认', ended: '执行已结束，未报告完成', completed: '目标完成', error: '执行出错', off: '已退出' })[run?.status] || '';
  return {
    text: ['Ⓐ', phase].filter(Boolean).join(' '),
    detail: phase,
    progress: '',
    active, planning, resettable,
    tone: active ? 'running' : 'idle',
    label: run?.status === 'exiting' ? '正在退出并总结' : active ? '退出自主执行并总结' : planning ? '取消规划' : completed ? '任务已完成，退出自主模式' : run?.exitFailed ? '重试退出自主执行' : '请 Agent 规划自主任务',
  };
}

// Protocol remains in the actual transcript for auditing; Remote shows the prose.
export function autonomyDisplayText(text) {
  return String(text || '')
    .replace(/\n\n<codeck-autonomy-context>\n[\s\S]*$/u, '')
    .replace(/(?:\n|^)```codeck-autonomy[^\S\n]*\n[\s\S]*?(?:\n```(?=\n|$)|$)/gu, '\n')
    .replace(/(?:\n|^)```codeck-autonomy[^\S\n]*$/u, '').trimEnd();
}
