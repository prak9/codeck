import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const html = fs.readFileSync(new URL('../public/remote.html', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/remote.css', import.meta.url), 'utf8');
const remoteJs = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
const speechJs = fs.readFileSync(new URL('../public/remote-speech.js', import.meta.url), 'utf8');
const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const appCss = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const appHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const rootCss = css.match(/^:root\s*\{([\s\S]*?)^\}/m)?.[1] || '';

test('active autonomy marks only the circular border in both views', () => {
  for (const source of [css, appCss]) {
    for (const [tone, color] of [['running', '#eab308'], ['completed', '#71d77c'], ['error', '#ff8580']]) {
      const rule = source.match(new RegExp(`\\[data-tone="${tone}"\\] \\.\\S*autonomy-(?:icon|symbol)\\s*\\{([^}]*)\\}`))?.[1];
      assert.equal(rule?.trim(), `border-color: ${color};`);
    }
  }
  assert.doesNotMatch(css, /\.autonomy-button\.running\s*\{/);
  assert.doesNotMatch(appCss, /\.terminal-autonomy-button\[aria-pressed="true"\]\s*\{/);
});

test('native approval text preserves command line breaks and indentation', () => {
  assert.match(css, /#nativeQuestionDialog \.question-field > p\s*\{[^}]*white-space:\s*pre-wrap/s);
});

function rootBreakpoint(cssText, width) {
  const match = cssText.match(new RegExp(`@media \\(min-width: ${width}px\\) \\{\\s*:root \\{([^}]*)\\}`));
  return match?.[1] || '';
}

test('remote keeps Courier New in the conversation and uses the normal Apple-style UI font in the sidebar', () => {
  assert.match(html, /\/fonts\/inter\/wght\.css/);
  assert.match(html, /\/fonts\/noto-sans-sc\/wght\.css/);
  // 界面用 Inter、正文用等宽 —— 与终端页同样的分工, 切换模式不该换一套界面字体。
  assert.match(rootCss, /font-family:\s*"Inter Variable",\s*"Noto Sans SC Variable",\s*sans-serif/);
  assert.match(css, /\.turns \{[^}]*font-family: "Courier New"/s);
  assert.match(css, /\.thread-drawer\s*\{[^}]*font-family:\s*"Inter Variable",\s*"Noto Sans SC Variable",\s*sans-serif/s);
  assert.match(css, /\.terminal-live-output[^}]+"Courier New"/s);
});

test('remote voice input is touch-sized, accessible and absent when unsupported', () => {
  assert.ok(html.indexOf('SpeechRecognition') < html.indexOf('/remote.css'));
  assert.match(html, /id="voiceInputButton"[^>]*type="button"[^>]*aria-label="开始语音输入"[^>]*aria-pressed="false"/);
  assert.match(html, /id="speechInputStatus"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(css, /\.speech-input \.composer\s*\{[^}]*grid-template-columns:\s*44px minmax\(0, 1fr\) 44px 44px/s);
  assert.match(css, /\.voice-input-button\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s);
  assert.match(css, /\.voice-input-button\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.speech-input \.voice-input-button\s*\{[^}]*display:\s*grid/s);
  assert.match(css, /\.voice-input-button\.listening/);
  assert.match(remoteJs, /createSpeechInput\(/);
  assert.match(remoteJs, /voiceInputButton'[\s\S]*pointerdown[\s\S]*preventDefault\(\)/);
  assert.match(remoteJs, /speechInput\.abort\(\)/);
  assert.doesNotMatch(speechJs, /fetch\(|WebSocket|MediaRecorder/);
});

test('remote restores and persists a selectable light theme before first paint', () => {
  assert.ok(html.indexOf("localStorage.getItem('codeck-remote-theme')") < html.indexOf('/remote.css'));
  assert.match(html, /id="settingsTheme"[\s\S]*value="dark"[\s\S]*value="light"/);
  assert.match(remoteJs, /function applyTheme\(/);
  assert.match(remoteJs, /localStorage\.setItem\('codeck-remote-theme'/);
  assert.match(css, /:root\[data-theme="light"\]\s*\{[^}]*color-scheme:\s*light[^}]*--base:\s*#fff[^}]*--ink:\s*#111/s);
});

test('remote new sessions request and submit a tmux session name', () => {
  assert.match(html, /<dialog class="sheet settings-sheet" id="newSessionDialog">/);
  assert.match(html, /<label for="sessionNameInput">会话名称<\/label>/);
  assert.match(html, /id="sessionNameInput"[^>]*name="name"[^>]*required/);
  assert.match(remoteJs, /createRemoteSessionPayload/);
  assert.match(remoteJs, /fetch\('\/api\/sessions'/);
  assert.match(remoteJs, /\$\('#drawerNewButton'\)\.addEventListener\('click', openNewSession\)/);
  assert.match(remoteJs, /\$\('#newThreadButton'\)\.addEventListener\('click', openNewSession\)/);
  assert.doesNotMatch(remoteJs, /if \(!state\.thread\)[\s\S]{0,180}openNewSession\(\)/);
  assert.doesNotMatch(remoteJs, /agentRequest\('newThread'/);
});

test('remote keeps the overflow menu as settings instead of session creation', () => {
  const settingsDialog = html.match(/<dialog class="sheet settings-sheet" id="settingsDialog">([\s\S]*?)<\/dialog>/)?.[1] || '';
  assert.match(settingsDialog, /<h2>设置<\/h2>/);
  assert.match(settingsDialog, /id="settingsTheme"/);
  assert.doesNotMatch(settingsDialog, /sessionNameInput/);
  assert.match(remoteJs, /\$\('#settingsButton'\)\.addEventListener\('click', openSettings\)/);
  assert.match(remoteJs, /\$\('#cwdButton'\)\.addEventListener\('click', openSettings\)/);
  assert.match(remoteJs, /\$\('#newSessionForm'\)\.addEventListener\('submit'/);
  assert.match(remoteJs, /\$\('#settingsForm'\)\.addEventListener\('submit'/);
});

test('remote closes only the active tmux session after explicit confirmation', () => {
  const settingsDialog = html.match(/<dialog class="sheet settings-sheet" id="settingsDialog">([\s\S]*?)<\/dialog>/)?.[1] || '';
  const closeDialog = html.match(/<dialog class="sheet destructive-sheet" id="closeSessionDialog"[\s\S]*?<\/dialog>/)?.[0] || '';

  assert.match(settingsDialog, /id="closeSessionButton"[^>]*type="button"[^>]*hidden/);
  assert.match(closeDialog, /id="closeSessionName"/);
  assert.match(closeDialog, /id="confirmCloseSessionButton"[^>]*type="submit"/);
  assert.match(closeDialog, /未保存的进程状态和当前草稿会丢失/);
  assert.match(remoteJs, /function requestSessionClose\(name\)/);
  assert.match(remoteJs, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(name\)\}`,[\s\S]*method: 'DELETE'/);
  assert.match(remoteJs, /nextThreadAfterClose\(state\.threads, sessionName\)/);
  assert.match(remoteJs, /sessionClosePending/);
  assert.match(remoteJs, /clearAttachments\(\[\.\.\.state\.attachments\]\)/);
  assert.match(css, /\.destructive-button\s*\{[^}]*min-height:\s*44px/s);
});

test('remote light theme uses the neutral floating surfaces from the supplied reference', () => {
  assert.match(css, /:root\[data-theme="light"\] \.conversation-shell\s*\{[^}]*background:\s*#fff;/s);
  assert.match(css, /:root\[data-theme="light"\] \.user-message\s*\{[^}]*background:\s*#f4f4f4;[^}]*color:\s*#111;/s);
  assert.match(css, /:root\[data-theme="light"\] \.tool-card\s*\{[^}]*background:\s*#f7f7f8;/s);
  assert.match(css, /:root\[data-theme="light"\] \.composer\s*\{[^}]*border-radius:\s*29px;[^}]*background:\s*#fff;[^}]*box-shadow:\s*0 12px 36px #00000012/s);
  assert.match(css, /:root\[data-theme="light"\] \.sheet\s*\{[^}]*background:\s*#fff;/s);
  assert.match(html, /\/remote\.css\?v=80/);
  assert.match(html, /\/remote\.js\?v=280/);
  assert.match(html, /\/workstation\.css\?v=53/);
  assert.match(appHtml, /\/workstation\.css\?v=53/);
  assert.match(html, /\/history-search\.css\?v=3/);
  assert.match(appHtml, /\/history-search\.css\?v=3/);
  assert.match(appHtml, /\/terminal-theme\.js\?v=6/);
});

test('a closed mobile drawer cannot cast a shadow over the conversation', () => {
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*?\.thread-drawer\s*\{[^}]*box-shadow:\s*none[^}]*\}[\s\S]*?\.thread-drawer\.open\s*\{[^}]*box-shadow:/s);
});

test('remote desktop uses the normal workspace width and sidebar breakpoints', () => {
  assert.match(css, /--content:\s*100%/);

  for (const [width, drawer, gutter] of [[1800, 310, 24], [3000, 350, 32], [4500, 390, 42]]) {
    assert.match(rootBreakpoint(appCss, width), new RegExp(`--sidebar-width:\\s*${drawer}px`));
    assert.match(rootBreakpoint(css, width), new RegExp(`--drawer:\\s*${drawer}px`));
    assert.match(rootBreakpoint(css, width), new RegExp(`--workspace-gutter:\\s*${gutter}px`));
  }

  assert.match(css, /\.assistant-message\s*\{[^}]*max-width:\s*78ch/s);
  assert.match(css, /@media \(min-width: 1800px\)\s*\{[^}]*\}[^}]*\.assistant-message\s*\{[^}]*max-width:\s*100%/s);
  assert.match(css, /\.user-message\s*\{[^}]*620px/s);
  assert.match(css, /grid-template-columns:\s*92px minmax\(0, 1fr\) 92px/);
});

test('completed model turns expose a touch-accessible copy action', () => {
  assert.match(remoteJs, /agentOutputText\(turn\)/);
  assert.match(remoteJs, /agentOutputActions\(output, '复制本轮模型输出'/);
  assert.match(css, /\.message-copy-button\s*\{[^}]*min-height:\s*34px/s);
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*?\.message-copy-button\s*\{[^}]*min-height:\s*44px/s);
});

test('remote history exposes a touch-accessible shortcut to the latest message', () => {
  assert.match(html, /id="scrollLatestButton"[^>]*type="button"[^>]*aria-label="直达最新消息"[^>]*hidden/);
  assert.match(css, /\.scroll-latest-button\s*\{[^}]*min-height:\s*44px/s);
  assert.match(remoteJs, /transcriptNeedsLatestButton\(/);
  assert.match(remoteJs, /scrollLatestButton'\)\.addEventListener\('click', scrollTranscriptToLatest\)/);
  assert.match(remoteJs, /transcript'\)\.addEventListener\('scroll', \(\) => \{\s*transcriptScrollRevision \+= 1;\s*scheduleTranscriptLatestButtonSync\(\)/);
});

test('skills command renders as a structured panel instead of plain terminal text', () => {
  assert.match(remoteJs, /parseSkillsCommandOutput/);
  assert.match(remoteJs, /skillsCommandDialog\(commandOutput\)/);
  assert.match(css, /\.skills-panel\s*\{[^}]*overflow:\s*clip/s);
  assert.match(css, /\.skill-row\s*\{[^}]*grid-template-columns:\s*minmax\(112px,\s*32%\)/s);
});

test('model command renders as a selectable popup list', () => {
  assert.match(remoteJs, /parseModelCommandOutput/);
  assert.match(remoteJs, /modelCommandDialog\(commandOutput\)/);
  assert.match(remoteJs, /openCommandDialog\(commandOutput\)/);
  assert.match(remoteJs, /modelRowButton\(/);
  assert.match(remoteJs, /modelRowButton\(item, parsed\.selected,/);
  assert.match(remoteJs, /agentRequest\('selectSessionModel'/);
  assert.doesNotMatch(remoteJs, /input\.value = `\/model \$\{label\}`/);
  assert.match(remoteJs, /dialog\.showModal\(\)/);
  assert.match(remoteJs, /commandPendingMessage\(/);
  assert.match(remoteJs, /setLiveMessage\(`正在选择 \$\{label\}…`\)/);
  assert.match(css, /\.model-panel\s*\{[^}]*overflow:\s*clip/s);
  assert.match(css, /\.model-row\s*\{[^}]*grid-template-columns:\s*minmax\(112px,\s*32%\)/s);
});

test('model picker can be dismissed without sending a model selection', () => {
  assert.match(html, /<dialog[^>]*class="sheet command-sheet"[^>]*id="commandDialog"/);
  assert.match(html, /id="commandDialogClose"[^>]*type="button"[^>]*aria-label="关闭命令弹窗"/);
  assert.match(remoteJs, /function dismissCommandDialog\(/);
  assert.match(remoteJs, /delete state\.thread\.tmux\.commandOutput/);
  assert.match(remoteJs, /\$\('#commandDialog'\)\.addEventListener\('cancel'/);
  assert.match(remoteJs, /event\.target === event\.currentTarget/);
});

test('all slash command results use the same dismissible dialog', () => {
  assert.match(html, /<dialog[^>]*class="sheet command-sheet"[^>]*id="commandDialog"/);
  assert.match(remoteJs, /function openCommandDialog\(commandOutput\)/);
  assert.match(remoteJs, /normalized\?\.kind === 'modelSelection'/);
  assert.match(remoteJs, /normalized\?\.kind === 'skills'/);
  assert.match(remoteJs, /commandOutput\?\.command\?\.startsWith\('\/'\)/);
  assert.match(remoteJs, /function dismissCommandDialog\(/);
});

test('normal and remote sidebars use the same ready and background status labels', () => {
  for (const source of [appJs, remoteJs]) {
    assert.match(source, /executionLabel\(/);
    assert.doesNotMatch(source, /:\s*'完成'/);
  }
  for (const source of [appCss, css]) {
    assert.match(source, /\.presence\.background/);
  }
});

test('normal sidebar matches the remote session hierarchy and restores its UI typography', () => {
  assert.match(appJs, /const meta = \[statusText, timeAgo\(session\.activityAt\)\]\.filter\(Boolean\)\.join\(' · '\)/);
  assert.match(appJs, /<span class="session-copy"><b[^>]*>\$\{escapeHtml\(session\.name\)\}<\/b><small>\$\{escapeHtml\(meta\)\}<\/small>/);
  assert.doesNotMatch(appJs, /tmux \$\{escapeHtml\(session\.name\)\}/);

  assert.doesNotMatch(appCss, /\.sidebar\s*\{[^}]*font-family:/s);
  assert.match(appCss, /html, body\s*\{[^}]*font-family:\s*"Inter Variable",\s*"Noto Sans SC Variable",\s*sans-serif/s);
  assert.doesNotMatch(appCss, /\.session-row\s*\{[^}]*min-height:\s*(?:66|72|78)px/s);
  assert.doesNotMatch(appCss, /\.session-copy b\s*\{[^}]*font-size:\s*(?:13|14|15)px/s);
});

test('unchanged Agent transcript refreshes are reconciled without a full redraw', () => {
  assert.match(remoteJs, /reconcileAgentThreadRefresh/);
  assert.match(remoteJs, /if \(reconciled === current\) return false/);
});

test('remote streaming reuses unchanged turn nodes and reconciles active turns in place', () => {
  assert.match(remoteJs, /reconcileChildOrder/);
  assert.match(remoteJs, /existingTurnNodes/);
  assert.match(remoteJs, /node\?\._codeckTurn === turn/);
  assert.match(remoteJs, /function reconcileTurnNode\(/);
  assert.match(remoteJs, /function reconcileItemNode\(/);
  assert.match(remoteJs, /function updateToolCard\(/);
  assert.doesNotMatch(remoteJs, /\$\('#turns'\)\.replaceChildren\(\.\.\.nodes\)/);
});

test('remote sidebar skips full DOM rebuilds when rendered thread signature is unchanged', () => {
  assert.match(remoteJs, /sessionsRenderSignature/);
  assert.match(remoteJs, /remoteThreadRenderFields/);
  assert.match(remoteJs, /if \(!force && signature === threadListRenderSignature\) return;/);
});

test('pane-only thread frames update the existing terminal card without redrawing the transcript', () => {
  assert.match(remoteJs, /function applyRefreshedThread\(/);
  assert.match(remoteJs, /reconciled\.turns === current\.turns/);
  assert.match(remoteJs, /if \(paneOnly\) updateTerminalActivity\(\)/);
});

test('sending into pane-only work checkpoints the visible output before tmux replaces it', () => {
  assert.match(remoteJs, /checkpointTerminalActivity/);
  assert.match(remoteJs, /const priorLiveOutput = !running/);
  assert.match(remoteJs, /checkpointTerminalActivity\(state\.thread, \{[\s\S]{0,120}priorLiveOutput/);
  assert.match(remoteJs, /item\.type === 'terminalOutput'/);
  assert.match(css, /\.terminal-checkpoint\s*\{/);
});

test('default pane activity updates in place without scheduling a replacement render', () => {
  assert.match(remoteJs, /const shell = state\.thread\?\.provider === 'shell';[\s\S]*?return \{\s*kind: 'text',\s*presentation: shell \? 'terminal' : 'assistant',\s*status: working \? 'working' : 'done'/);
});

test('remote consumes sequenced session and thread snapshots before using slow polling fallbacks', () => {
  assert.match(remoteJs, /message\.type === 'sessionsSnapshot'/);
  assert.match(remoteJs, /message\.type === 'threadSnapshot'/);
  assert.match(remoteJs, /acceptStreamCursor/);
  assert.match(remoteJs, /matchesThreadStreamTarget/);
  assert.match(remoteJs, /SESSION_LIST_FALLBACK_MS\s*=\s*30_000/);
  assert.match(remoteJs, /THREAD_REFRESH_FALLBACK_MS\s*=\s*10_000/);
  assert.match(remoteJs, /Date\.now\(\) < state\.threadCompletionRefreshUntil[\s\S]*?refreshActiveThread\(\{ force: true \}\)/);
  assert.doesNotMatch(remoteJs, /Date\.now\(\) < state\.threadRefreshUntil[\s\S]*?refreshActiveThread\(\)/);
  assert.match(remoteJs, /if \(applyTmuxSnapshot[\s\S]*?refreshActiveThread\(\{ force: true \}\)/);
  assert.doesNotMatch(remoteJs, /SESSION_LIST_POLL_MS\s*=\s*1_500/);
  assert.doesNotMatch(remoteJs, /THREAD_REFRESH_POLL_MS\s*=\s*1_000/);
});

test('remote sends stable command ids and preserves an uncertain draft for safe retry', () => {
  assert.match(remoteJs, /prepareDeliveryAttempt/);
  assert.match(remoteJs, /commandId:\s*delivery\.commandId/);
  assert.match(remoteJs, /shouldKeepDeliveryAttempt/);
  assert.match(remoteJs, /发送状态未知/);
});

test('an accepted tmux message is echoed before an Agent turn exists', () => {
  assert.match(remoteJs, /if \(stillActive\) \{[\s\S]{0,420}state\.thread = applyAcceptedUserMessage/);
  assert.doesNotMatch(remoteJs, /if \(delivery\.turnId\) \{\s*state\.thread = applyAcceptedUserMessage/s);
  assert.match(remoteJs, /userMessageDeliveryBaseline\(state\.thread, text\)/);
  assert.match(remoteJs, /baselineUserMessageId:\s*delivery\.baselineUserMessageId/);
  assert.match(remoteJs, /baselineMatchingTextCount:\s*delivery\.baselineMatchingTextCount/);
  assert.match(remoteJs, /targetProvider !== 'shell' && !message\.trimStart\(\)\.startsWith\('\/'\)/);
  assert.match(remoteJs, /if \(!turn\.deliveryOnly\)/);
});

test('a completed tmux turn waits for the authoritative session status', () => {
  assert.doesNotMatch(
    remoteJs,
    /message\.method === 'turn\/completed'\)\s*\{\s*updateThreadActivity\([^;]*'done'/s,
  );
  assert.match(remoteJs, /message\.method === 'turn\/completed'[\s\S]*loadThreads\(\{ quiet: true \}\)/);
});

test('remote slash commands use explicit pending status messages', () => {
  assert.match(remoteJs, /commandPendingMessage\(/);
  assert.match(remoteJs, /'正在读取状态…'/);
  assert.match(remoteJs, /'正在切换模型…'/);
  assert.match(remoteJs, /'正在读取用量…'/);
});

test('remote slash command completion is accessible without shifting the composer', () => {
  assert.match(html, /id="composerInput"[^>]*role="combobox"/);
  assert.match(html, /id="composerInput"[^>]*aria-controls="slashCommandMenu"/);
  assert.match(html, /id="slashCommandMenu"[^>]*role="listbox"/);
  assert.match(css, /\.slash-command-menu\s*\{[^}]*position:\s*absolute/s);
  assert.match(css, /\.slash-command-option\s*\{[^}]*min-height:\s*44px/s);
  assert.match(remoteJs, /event\.key === 'ArrowDown'/);
  assert.match(remoteJs, /event\.key === 'Tab'/);
  assert.match(remoteJs, /event\.key === 'Escape'/);
  assert.match(remoteJs, /addEventListener\('pointerdown'/);
});

test('remote composer exposes an accessible image and file attachment flow', () => {
  assert.match(html, /id="attachmentDialog"/);
  assert.match(html, /id="attachmentImageInput"[^>]*type="file"[^>]*accept="image\/\*"[^>]*multiple/);
  assert.match(html, /id="attachmentFileInput"[^>]*type="file"[^>]*multiple/);
  assert.match(html, /id="attachmentTray"[^>]*aria-live="polite"/);
  assert.match(html, /id="composerPlus"[^>]*aria-label="添加图片或文件"/);
  assert.match(remoteJs, /function renderAttachments\(/);
  assert.match(remoteJs, /function uploadAttachment\(/);
  assert.match(remoteJs, /Promise\.allSettled\(attachments\.map\(uploadAttachment\)\)/);
  assert.match(remoteJs, /attachmentMessage\(/);
  assert.match(css, /\.attachment-remove\s*\{[^}]*width:\s*44px[^}]*height:\s*44px/s);
  assert.match(css, /\.attachment-tray\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /\.composer-stack\s*\{[^}]*min-width:\s*0/s);
  assert.match(css, /\.attachment-tray\s*\{[^}]*max-width:\s*100%/s);
});

test('an open Agent session has a labelled touch-sized progress shortcut above the composer', () => {
  assert.match(html, /id="progressButton"[^>]*type="button"[^>]*aria-label="询问 Agent 进度"[^>]*hidden><span class="autonomy-icon" aria-hidden="true">\?<\/span><\/button>/);
  assert.ok(html.indexOf('id="progressButton"') < html.indexOf('id="composerForm"'));
  assert.match(css, /\.progress-button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px/s);
  assert.match(css, /\.composer\s*\{[^}]*grid-template-columns:\s*44px minmax\(0, 1fr\) 44px/s);
  assert.doesNotMatch(css, /progress-enabled/);
  assert.match(remoteJs, /const PROGRESS_PROMPT = AUTONOMY_PROGRESS_PROMPT/);
  assert.match(remoteJs, /progressButton'\)\.addEventListener\('click', askProgress\)/);
  assert.match(html, /remote\.css\?v=80/);
  assert.match(html, /remote\.js\?v=280/);
});

test('remote supports code block copy, scroll memory across thread switches, and Cmd/Ctrl+K quick switch', () => {
  assert.match(html, /id="switchDialog"[^>]*aria-labelledby="switchDialogTitle"/);
  assert.match(html, /id="switchSearchInput"/);
  assert.match(remoteJs, /reply-code-copy/);
  assert.match(remoteJs, /threadScrollMemory/);
  assert.match(remoteJs, /openQuickSwitcher/);
  assert.match(css, /\.reply-code-block\s*\{/);
  assert.match(css, /\.reply-code-copy\s*\{/);
  assert.match(css, /\.switch-row\s*\{/);
  assert.match(css, /\.sheet\.switch-dialog\s*\{[^}]*padding:\s*18px 20px/s);
  assert.match(css, /\.sheet\.switch-dialog \.sheet-head form\s*\{\s*padding:\s*0;\s*\}/s);
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*?\.sheet\.switch-dialog \.sheet-head\s*\{\s*padding-top:\s*18px;\s*\}/s);
  assert.match(css, /@media \(max-width: 430px\)[\s\S]*?grid-template-columns:\s*44px minmax\(0, 1fr\) auto/s);
  assert.doesNotMatch(remoteJs, /autoResizeComposer\(/);
  assert.match(html, /id="pagesButton"[^>]*>[\s\S]*?Outbox/);
  assert.match(appHtml, /id="pagesButton"[^>]*>[\s\S]*?Outbox/);
  assert.doesNotMatch(html, /id="docsButton"/);
  assert.doesNotMatch(appHtml, /id="docsButton"/);
  assert.match(html, /id="driveButton"[^>]*>[\s\S]*?Drive/);
  assert.match(appHtml, /id="driveButton"[^>]*>[\s\S]*?Drive/);
  assert.match(html, /id="drivePreviewToggle"[^>]*aria-controls="stationDrivePreview"/);
  assert.match(appHtml, /id="drivePreviewToggle"[^>]*aria-controls="stationDrivePreview"/);
  assert.match(html, /id="stationCollapsedDock"[^>]*hidden/);
  assert.match(appHtml, /id="stationCollapsedDock"[^>]*hidden/);
  assert.match(appHtml, /Inbox、Bots、Outbox 与 Drive（含 Docs）/);
  assert.doesNotMatch(appHtml, /Inbox、Pages 与 Bots/);
  const wsJs = fs.readFileSync(new URL('../public/workstation.js', import.meta.url), 'utf8');
  const inboxJs = fs.readFileSync(new URL('../public/workstation-inbox.js', import.meta.url), 'utf8');
  const copyJs = fs.readFileSync(new URL('../public/remote-copy.js', import.meta.url), 'utf8');
  const historyOutJs = fs.readFileSync(new URL('../public/terminal-output-history.js', import.meta.url), 'utf8');
  const historySearchJs = fs.readFileSync(new URL('../public/history-search.js', import.meta.url), 'utf8');
  const alwaysOnJs = fs.readFileSync(new URL('../public/always-on-panel.js', import.meta.url), 'utf8');
  const swJs = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  assert.doesNotMatch(wsJs, /\bloadOverview\(/);
  assert.match(wsJs, /pages:\s*'Outbox',\s*docs:\s*'Docs',\s*drive:\s*'Drive'/);
  assert.match(wsJs, /codeck-collapsed-nav-items/);
  assert.match(wsJs, /codeck-collapsed-bots/);
  assert.match(inboxJs, /view\.closest\('\[hidden\]'\)/);
  assert.match(inboxJs, /\['codex', 'claude', 'qodercli', 'agy'\]\.includes\(u\.provider\)/);
  assert.match(copyJs, /remote-autonomy\.js\?v=30/);
  assert.match(historyOutJs, /remote-copy\.js\?v=6/);
  assert.match(historySearchJs, /contextGeneration/);
  assert.match(historySearchJs, /contextController/);
  assert.match(alwaysOnJs, /renderController/);
  assert.match(alwaysOnJs, /stopSpeech\(\)/);
  assert.match(alwaysOnJs, /statusMessage/);
  assert.doesNotMatch(alwaysOnJs, /await renderTimers\(\)/);
  assert.match(historySearchJs, /ctxRun !== contextGeneration \|\| !dialog\.open/);
  assert.match(wsJs, /pendingClose/);
  assert.match(wsJs, /navSeq/);
  assert.doesNotMatch(wsJs, /cancelPendingClose/);
  assert.match(wsJs, /liveBotSessionNames/);
  assert.match(wsJs, /disposeCurrentView/);
  assert.match(inboxJs, /event\.repeat/);
  assert.match(inboxJs, /shortcutBusy/);
  assert.match(inboxJs, /disposeSpeechInputs/);
  assert.match(appJs, /workstation\?\.closing\(\)/);
  assert.match(appJs, /switchToSession\(row\.dataset\.session/);
  assert.match(appJs, /sidebarSessionPartition/);
  assert.match(appJs, /onBotsChange:\s*\(\)\s*=>\s*renderSessions\(\)/);
  assert.match(remoteJs, /sidebarThreadPartition/);
  assert.match(remoteJs, /onBotsChange:\s*\(\)\s*=>\s*renderThreadList\(\)/);
  assert.match(remoteJs, /agent-model\.js\?v=63/);
  assert.match(remoteJs, /effectiveTurnStatus/);
  assert.match(remoteJs, /previousStatus !== state\.thread\.tmux\?\.status/);
  assert.match(remoteJs, /node\?\._codeckTurn === turn && node\._codeckAgyStatus === agyStatus/);
  assert.match(swJs, /event\.waitUntil\(writeAndPrune\)/);
});

test('liveBotSessionNames excludes only live bot-bound sessions so stale/recreated sessions stay reachable', async () => {
  const { liveBotSessionNames } = await import('../public/workstation.js');
  const bots = [
    { id: 'b1', name: 'chief', role: 'lead', target: { session: 'chief', provider: 'agy', threadId: 't-chief', createdAt: 100 } },
    { id: 'b2', name: 'joe', role: 'worker', target: { session: 'joelead', provider: 'agy', threadId: 't-old', createdAt: 200 } },
  ];
  const liveSessions = [
    { name: 'chief', createdAt: 100, agent: { kind: 'agy', id: 't-chief' } },
    { name: 'joelead', createdAt: 300, agent: { kind: 'agy', id: 't-new' } },
    { name: 'dev', createdAt: 400, agent: { kind: 'codex', id: 't-dev' } },
  ];
  const names = liveBotSessionNames(bots, liveSessions);
  assert.equal(names.has('chief'), true);
  assert.equal(names.has('joelead'), false, 'recreated session whose identity drifted must stay visible in bottom session list');
  assert.equal(names.has('dev'), false);
});

test('botExecutionPresence and sortWorkstationBots reflect real working/background/waiting/idle states instead of static green', async () => {
  const { botExecutionPresence, sortWorkstationBots } = await import('../public/workstation.js');
  const wsCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');
  assert.equal(botExecutionPresence({ status: 'done', hasRunningProcess: false }).tone, 'done');
  assert.equal(botExecutionPresence({ status: 'working', hasRunningProcess: true }).tone, 'working');
  assert.equal(botExecutionPresence({ status: 'background', agent: { hasBackgroundProcess: true } }).tone, 'background');
  assert.equal(botExecutionPresence({ status: 'done', agent: { question: { id: 'q1' } } }).tone, 'intervention');
  assert.equal(botExecutionPresence({ executionState: 'working' }).tone, 'working');
  assert.equal(botExecutionPresence({ executionState: 'background' }).tone, 'background');
  assert.equal(botExecutionPresence(null).tone, 'offline');

  const ordered = sortWorkstationBots(
    [
      { id: 'b1', name: 'chief', role: 'lead', target: { session: 'chief', provider: 'agy', threadId: 't1', createdAt: 100 } },
      { id: 'b2', name: 'quant-lead', role: 'lead', target: { session: 'quant-lead', provider: 'agy', threadId: 't2', createdAt: 200 } },
    ],
    [
      { name: 'chief', createdAt: 100, status: 'working', hasRunningProcess: true, agent: { kind: 'agy', id: 't1' } },
      { name: 'quant-lead', createdAt: 200, status: 'background', agent: { kind: 'agy', id: 't2', hasBackgroundProcess: true } },
    ],
  );
  assert.equal(ordered.find(x => x.bot.name === 'chief').presence.tone, 'working');
  assert.equal(ordered.find(x => x.bot.name === 'quant-lead').presence.tone, 'background');
  assert.match(wsCss, /\.station-bot-dot\.working,[\s\S]*?\.station-bot-dot\.background\s*\{[^}]*#ffd45a/);
  assert.match(wsCss, /\.station-bot-dot\.intervention\s*\{[^}]*#ff5c5c/);
});

test('the load-earlier control is styled', () => {
  // 首帧只带尾部若干轮时顶部会出现这个按钮; 没样式会挤在转录内容里。
  assert.match(css, /\.load-earlier\s*\{[^}]*display:\s*flex/s);
  assert.match(css, /\.load-earlier button:disabled/s);
});

test('remote carries the way back to terminal mode in the header, where a phone can reach it', () => {
  // 之前三个入口全在抽屉和设置弹层里; 普通模式那边是顶栏上一个常驻链接。两边对称。
  assert.match(html, /<a class="header-button" href="\/" data-terminal-mode aria-label="切换到终端模式">/);
  assert.match(css, /\.conversation-header \{[^}]*grid-template-columns: 44px minmax\(0, 1fr\) 132px/s);
});

test('both modes draw their chrome in the same face, so switching does not restyle the product', () => {
  // 两边正文早就都是 Courier New、侧栏都是 Inter; 分歧只剩会话图标、kbd 这些小徽标 ——
  // 终端页为它们单独拉了一份 JetBrains Mono。统一到正文那一款, 顺带省掉一个网络字体。
  assert.doesNotMatch(appCss, /JetBrains/);
  assert.doesNotMatch(appHtml, /jetbrains/);
  for (const sheet of [appCss, css]) {
    assert.match(sheet, /\.brand-mark[^}]*"Courier New"/s);
  }
});

test('the terminal output card is cleared once it should no longer show, working or not', () => {
  // 清理条件曾经挂在 .working 上, 而那个元素只在"正在工作"时存在。agent 收尾后面板
  // 是 done 状态, 于是没有任何东西来移除它, 那个框就一直留在对话里。
  assert.match(remoteJs, /if \(!visible\) \{[\s\S]{0,400}?if \(section\) scheduleThreadRender\(false\)/);
  assert.doesNotMatch(remoteJs, /if \(!visible\) \{[\s\S]{0,300}?if \(current\) scheduleThreadRender/);
});

test('leaving the conversation for the terminal keeps the session you were in', () => {
  // 三个入口都是裸 href="/", 于是从某个会话的对话里出去会落到终端的默认页面。
  assert.match(html, /href="\/" data-terminal-mode/);
  assert.match(remoteJs, /a\[data-terminal-mode\]/);
  assert.match(remoteJs, /\/\?session=\$\{encodeURIComponent\(name\)\}/);
  // 终端页只认真实存在的会话名, 不让 URL 里的任意字符串生效。
  assert.match(appJs, /return state\.sessions\.some\(\(session\) => session\.name === requested\) \? requested : '';/);
  assert.match(appJs, /const requested = terminalSessionForReconnect\(\);\s*if \(requested\) return connect\(requested\);/);
});

test('the session travels in both directions between the two modes', () => {
  // 终端 → 对话: 之前是裸链接, 切过去落在空的对话页, 还得再找一次会话。
  assert.match(appHtml, /class="remote-entry" href="\/remote\.html"/);
  assert.match(appJs, /a\.remote-entry/);
  assert.match(appJs, /\/remote\.html\?session=\$\{encodeURIComponent\(state\.active\)\}/);
  // 对话页只认列表里真有的会话, 且只认一次 —— 用户手动切走后不该被拽回来。
  assert.match(remoteJs, /state\.threads\.find\(\(thread\) => thread\.tmux\?\.name === requestedTmuxSession\)/);
  assert.match(remoteJs, /requestedTmuxSession = '';/);
});

test('both modes are drawn from one palette, token for token', () => {
  // 之前两套中性色一冷一暖 (#f5f5f7 vs #f6f4f2, #9b9ba1 vs #a4a09d), 差异落在每一处
  // 文字和边框上 —— 切模式时整个产品像换了一套皮。共有的 token 必须逐字节相同。
  const tokens = (sheet) => Object.fromEntries(
    [...(sheet.match(/^:root \{[\s\S]*?^\}/m)?.[0] || '').matchAll(/(--[\w-]+):\s*([^;]+);/g)]
      .map((m) => [m[1], m[2].trim()]),
  );
  const terminal = tokens(appCss);
  const remote = tokens(css);
  const shared = Object.keys(terminal).filter((key) => key in remote);
  assert.ok(shared.length >= 10, `共有 token 太少, 守卫失效: ${shared.length}`);
  for (const key of shared) {
    assert.equal(remote[key], terminal[key], `${key} 在两个模式里不一致`);
  }
});

test('the modal chrome and press feedback match across modes', () => {
  // 弹层的圆角、底色、投影、毛玻璃, 以及按压回弹, 都与触摸尺寸无关 —— 两边不同
  // 纯粹是漂移。(触摸目标 44px 是有意为之, 不在此列。)
  const dialog = appCss.match(/^dialog \{([^}]*)\}/m)?.[1] || '';
  const sheet = css.match(/^\.sheet \{([^}]*)\}/m)?.[1] || '';
  for (const bit of ['background: #252529f2', 'box-shadow: 0 28px 80px #00000080', 'backdrop-filter: blur(28px) saturate(140%)']) {
    assert.ok(dialog.includes(bit), `普通模式 dialog 缺少 ${bit}`);
    assert.ok(sheet.includes(bit), `对话模式 sheet 缺少 ${bit}`);
  }
  assert.doesNotMatch(css, /transform: scale\(\.95\)/);
});

test('the conversation surface is the terminal surface', () => {
  // 正文区要读起来就是普通模式那块终端: 同一个底色、同一个前景、同一款字体。
  // 之前它是一个暖色径向渐变, 和 #2e3436 完全两回事。
  const terminalBg = appCss.match(/--terminal:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.equal(terminalBg, '#2e3436');
  assert.match(css, new RegExp(`--terminal:\\s*${terminalBg}`, 'i'));
  assert.match(css, /\.conversation-shell \{[^}]*background: var\(--terminal\)/s);
  assert.doesNotMatch(css, /\.conversation-shell \{[^}]*radial-gradient/s);
  assert.match(css, /\.turns \{[^}]*color: var\(--terminal-ink\)[^}]*"Courier New"/s);
  // xterm 的前景色就是这个值, 两边必须同源。
  assert.match(fs.readFileSync(new URL('../public/terminal-palette.js', import.meta.url), 'utf8'), /foreground: '#d3d7cf'/);
  assert.match(css, /--terminal-ink:\s*#d3d7cf/i);
});

test('remote mode shares complete theme parity, cross-mode theme sync, custom light contrast, and sidebar quick-switch', () => {
  assert.match(html, /localStorage\.getItem\('codeck-terminal-theme'\)/);
  assert.match(html, /value="github"/);
  assert.match(html, /value="xcode"/);
  assert.match(html, /id="quickSwitchButton"/);
  assert.match(remoteJs, /localStorage\.setItem\('codeck-terminal-theme'/);
  assert.match(remoteJs, /event\.key === 'codeck-terminal-theme'/);
  assert.match(remoteJs, /#quickSwitchButton'\)\?\.addEventListener\('click', openQuickSwitcher\)/);
  assert.match(css, /:root\[data-theme="github"\]/);
  assert.match(css, /:root\[data-theme="xcode"\]/);
  assert.match(css, /:root\[data-theme-palette="custom"\] \.station-panel\.is-native-workspace > \.station-inner > \.station-heading/);
  assert.match(css, /:root\[data-theme-palette="custom"\] \.sheet label\s*\{[^}]*color:\s*var\(--ink\)/s);
  assert.match(css, /:root\[data-theme-palette="custom"\] \.slash-command-menu/);
  const wsCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');
  assert.match(wsCss, /\.thread-entry:has\(\.session-collapse\) \.thread-row\s*\{\s*padding-right:\s*12px;/);
  assert.match(wsCss, /:root\[data-theme-mode="light"\] \.station-bot-dot\.working/);
});

test('unified workspace tab bar stays single-row on desktop and renders as an always-visible 2-row scrollable strip on mobile', () => {
  const wsCss = fs.readFileSync(new URL('../public/workstation.css', import.meta.url), 'utf8');
  const wsJs = fs.readFileSync(new URL('../public/workstation.js', import.meta.url), 'utf8');
  // #recentTabs / [data-workspace-tabs] must be direct header children so desktop is 1 row and mobile places them in Row 2
  assert.match(appHtml, /<header class="terminal-header">[\s\S]*?<\/div>\s*<div class="recent-tabs" id="recentTabs"/);
  assert.match(html, /<header class="conversation-header">[\s\S]*?<\/div>\s*<div class="recent-tabs" id="recentTabs"/);
  assert.match(wsJs, /<header class="station-heading"><div class="ws-heading-main">[\s\S]*?<\/div><div class="recent-tabs ws-workspace-tabs" data-workspace-tabs/);
  assert.match(appJs, /\$\('\.terminal-header'\)\?\.classList\.toggle\('has-recent-tabs', hasTabs\)/);
  assert.match(remoteJs, /\$\('\.conversation-header'\)\?\.classList\.toggle\('has-recent-tabs', hasTabs\)/);
  assert.match(wsJs, /panel\.querySelector\('\.station-heading'\)\?\.classList\.toggle\('has-recent-tabs', hasTabs\)/);
  // Mobile media queries must NOT hide .recent-tabs and must use 2-row CSS Grid on Terminal, Remote, and Workstation headers
  assert.doesNotMatch(wsCss, /\.terminal-header[\s\S]*?\.recent-tabs\s*\{\s*display:\s*none/s);
  assert.doesNotMatch(wsCss, /\.conversation-header[\s\S]*?\.recent-tabs\s*\{\s*display:\s*none/s);
  assert.match(wsCss, /\.terminal-header\.has-recent-tabs\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto;[^}]*grid-template-rows:\s*auto auto;/s);
  assert.match(wsCss, /\.conversation-header\.has-recent-tabs\s*\{[^}]*grid-template-columns:\s*44px minmax\(0, 1fr\) auto !important;[^}]*grid-template-rows:\s*auto auto;/s);
  assert.match(wsCss, /\.station-panel\.is-native-workspace \.station-heading\.has-recent-tabs\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto;[^}]*grid-template-rows:\s*auto auto;/s);
  assert.match(wsCss, /\.terminal-header\.has-recent-tabs > \.recent-tabs\s*\{[^}]*grid-column:\s*1 \/ -1;\s*grid-row:\s*2;/s);
  assert.match(wsCss, /\.conversation-header\.has-recent-tabs > \.recent-tabs\s*\{[^}]*grid-column:\s*1 \/ -1;\s*grid-row:\s*2;/s);
  assert.match(wsCss, /\.station-panel\.is-native-workspace \.station-heading\.has-recent-tabs > \.ws-workspace-tabs\s*\{[^}]*grid-column:\s*1 \/ -1;\s*grid-row:\s*2;/s);
});

test('both terminal and remote expose convenient direct session-close buttons in topbar, sidebar rows, and folded chips', () => {
  assert.match(appHtml, /id="quickCloseSessionButton"[^>]*aria-label="关闭当前会话"/);
  assert.match(appJs, /data-close-session=/);
  assert.match(appJs, /async function killSessionByName\(/);
  assert.match(appCss, /\.session-close:hover/);
  assert.match(appCss, /\.session-collapsed-close:hover/);
  assert.match(html, /id="headerCloseSessionButton"[^>]*aria-label="关闭当前会话"/);
  assert.match(remoteJs, /closeBtn\.dataset\.closeSession = tmux\.name/);
  assert.match(remoteJs, /function openCloseSessionDialog\(targetName = null\)/);
  assert.match(remoteJs, /if \(!closingActive\)/);
  assert.match(css, /\.session-close:hover/);
  assert.match(css, /\.session-collapsed-close:hover/);
});
