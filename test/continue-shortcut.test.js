import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CONTINUE_PROMPT } from '../public/continue-prompt.js';
import { AUTONOMY_PROGRESS_PROMPT, isAutonomyObservation } from '../public/remote-autonomy.js';

const expectedPrompt = '确认，请按当前目标、授权和预算自主推进。阶段汇报后直接继续，不反复请示；关键进展用 Codeck Skill 更新本会话便签；仅在完成、预算耗尽、我要求停止或确需我决策时停下，并总结结果与下一步。';
const expectedProgress = '请用自己的话简述我的目标和要解决的问题。回答前先只读核对最新工作记录（如日志或结果文件），无法核实时注明上次核实时间。说明做到哪一步、有何新结果或卡点，以及下一步怎么做、怎么验证。只汇报，保持当前执行状态。';

for (const remote of [false, true]) test(`${remote ? 'remote' : 'normal'}: independent confirmation sends conversation text, not an autonomy action`, async () => {
  const source = fs.readFileSync(new URL(`../public/${remote ? 'remote' : 'app'}.js`, import.meta.url), 'utf8');
  const name = remote ? 'askProgress' : 'askTerminalProgress';
  const start = source.indexOf(`async function ${name}(`);
  const fn = source.slice(start, source.indexOf('\n}', start) + 2);
  const calls = [], selected = [];
  let waiting = false;
  const target = { provider: 'codex', threadId: 't', tmuxSession: 'work', progressKey: 'key' };
  const context = vm.createContext({
    $: id => { selected.push(id); return { hidden: false, disabled: false }; },
    state: { canWrite: true, terminal: { focus() {} } },
    activeAgentSessionTarget: () => ({ ...target, question: waiting }),
    crypto: { randomUUID: () => 'command' }, syncTerminalProgressButton() {}, setConnectionMessage() {},
    sessionFeedRequest: async (type, args) => { calls.push({ type, text: args.text }); return {}; },
    currentThreadWaitingForInput: () => waiting, focusPendingAgentRequest() {},
    submitComposer: async args => calls.push({ type: 'sendSessionMessage', text: args.presetText }),
    PROGRESS_PROMPT: AUTONOMY_PROGRESS_PROMPT,
    CONTINUE_PROMPT,
  });
  vm.runInContext(fn, context);
  await context[name]({ confirm: true });
  assert.deepEqual(calls, [{ type: 'sendSessionMessage', text: expectedPrompt }]);
  assert.equal(selected[0], remote ? '#continueButton' : '#terminalContinueButton');
  waiting = true; await context[name]({ confirm: true });
  assert.equal(calls.length, 1, 'never blindly answers a native approval');
  waiting = false; await context[name]();
  assert.equal(calls.at(-1).text, expectedProgress, 'question shortcut remains observation-only');
});

test('progress requests from an already-open tab still use observation-only delivery', () => {
  assert.equal(isAutonomyObservation('请用自己的话简述我的目标和要解决的问题。根据最新记录，说明做到哪一步、有何新结果或卡点，以及下一步怎么做、怎么验证。只汇报，保持当前执行状态。'), true);
  assert.equal(isAutonomyObservation('用你自己的话重述你认为我的目标是什么，以及我试图解决的问题是什么，简要说清先做什么、再做什么，以及怎样验证结果。若已开始，补充具体的进展和卡点。只根据已有信息回答，保持当前执行状态。'), true);
  assert.equal(isAutonomyObservation('用自己的话简短说说，我想解决什么问题，怎样算解决了。现在做到哪了，有什么结果已经验证，还差什么？如果卡住了，说清原因，以及是否需要我决定。只根据已有信息汇报，保持当前执行状态。'), true);
  assert.equal(isAutonomyObservation('请用自己的话说清楚：我真正想解决什么问题？我看到什么变化，才算解决了？再用几句话说说现在做到哪一步了，哪些结果已经验证，哪些还只是推测，还差什么。遇到阻塞时，说清卡在哪里、是否需要我决定。'), true);
  assert.equal(isAutonomyObservation(expectedProgress), true);
});
