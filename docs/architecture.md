# Codeck 架构分层与模块边界（Architecture Map）

本文档维护 Codeck 的单一架构真相，防止功能演进过程中出现平行抽象与复杂度失控。

## 1. 四大核心层（Thin Control Plane）

| 分层 | 核心模块 | 职责与边界 |
| :--- | :--- | :--- |
| **原生会话附着层** | `src/tmux.js`, `src/agents.js`, `src/provider-registry.js`, `src/agent-connection.js`, `src/terminal-connection.js`, `src/session-handoff.js`, `src/session-checkpoints.js`, `src/workfiles.js` | 直接附着宿主机真实 `tmux` 与原生 CLI（AGY / Codex / Claude / QoderCLI）；统一 Provider 契约；跨引擎显式 Handoff（支持项目黑板锚定）；工作文件与进度便签。 |
| **白盒黑板与交付面** | `src/blackboards.js`, `src/context-search.js`, `src/history-search.js`, `src/history-index.js`, `src/published-pages.js`, `src/page-markdown.js`, `src/clipboards.js` | **统一白盒上下文库**：项目公共黑板（零拷贝直读 Markdown/TSV + 正文全文检索 + `llms.txt` + 侧栏批注 + 冷启动对抗 Review + 一键派发到活会话）、跨引擎历史全文索引（AGY + Codex + Claude + QoderCLI）、已发布页面、多条目系统剪贴板、Bot `SOUL.md`，统一由 `GET /api/context/search` 与 `GET /api/context/overview` 收口检索与盘点。 |
| **工作台与异步闭环** | `src/workstation-store.js`, `src/workstation-inbox.js`, `src/workstation-routes.js`, `src/workstation-actions.js`, `src/workstation-automations.js`, `src/bot-soul.js`, `src/nightly-review.js`, `src/worktree-queue.js`, `src/trust-mode.js`, `src/mission-mise.js`, `src/mission-loop.js`, `src/mission-pack.js`, `src/session-lead-runner.js`, `src/decision-council.js`, `src/control-plane.js`, `src/node-health.js` | Bot 组织层级（`lead/worker/critic` + 白盒 `SOUL.md`）、增量水位线语义复盘（`reflect` + 周期 `meditate`）、仓外隔离 Worktree 串行合并队列（含 post-rebase 测试门禁）、跨仓库与 Mission Packs 统一 Trust Dial（`manual / supervised / auto` + 单调 `ModeEpoch`）、白盒 `mise.json` 世界状态快照与内容哈希静默守卫、高信噪比 Inbox 决策流、按需多引擎会诊、按实例配置的 Mission Packs（`~/.codeck/mission-packs/`）与节点过载守卫。 |
| **接入与通道层** | `src/server.js`, `src/codeck-client.js`, `src/telegram-*.js`, `src/mobile-releases.js`, `public/app.js`, `public/remote.js`, `public/workstation.js` | HTTPS + Token / Web Session 鉴权、CLI 客户端、Telegram 双向路由、桌面终端 Web 与移动端 Remote UI。 |

## 2. 历史兼容桥（Legacy Bridge · 冻结不扩张）

以下模块仍承担底层存储或兼容入口职责，**只维护稳定性与数据留存清理，不再叠加新产品概念**：

- `src/always-on-store.js`：持有 `~/.codeck/super-agent.db` SQLite 连接（供 `WorkstationStore`、`workstation-automations` 与历史表共用），并负责 `events` / `timer_checks` 周期留存裁剪，避免无限膨胀。
- `src/always-on-runtime.js` / `always-on-outbox.js` / `always-on-butler.js` / `always-on-permissions.js` / `always-on-memory.js` / `always-on-architect.js` / `always-on-feedback.js` / `always-on-routes.js` & `public/always-on-panel.*`：旧版个人行动台（默认在侧栏隐藏，仅 `?legacy=1` 可见），由 `control-plane.js` 的 `legacyBridge` 统一汇总统计。
- `src/autonomy.js` / `public/remote-autonomy.js`：会话级自主推进提示与回执状态解析。

## 3. 实例级数据隔离（`~/.codeck/`）

| 路径 | 内容 | 是否污染业务仓库 |
| :--- | :--- | :--- |
| `~/.codeck/super-agent.db` | Bots、Tasks、Proposals、Timers、Telegram 绑定 | 否 |
| `~/.codeck/blackboards.json` | 项目公共黑板挂载清单、侧栏批注与对抗 Review 记录 | 否 |
| `~/.codeck/mission-packs/<id>/` | 各实例按需配置的业务任务包（`mission.json` / `SOUL.md` / `adapter.mjs`） | 否 |
| `~/.codeck/missions/` | Mission Loop 执行记录、`ledger.tsv` 与 `packs/<packId>/{mise.json,trust-mode.json,silence-state.json}` | 否 |
| `~/.codeck/pages/` & `clipboards.json` | 已发布页面与多条目系统剪贴板 | 否 |
| `~/.codeck/bots/<botId>/SOUL.md` | Bot 白盒人格与时间戳备份 | 否 |
| `~/.codeck/nightly-reviews/` | 夜间语义复盘报告、`_state.json`（增量水位线 + 拒绝墓志铭）与 `meditate/` 周期审计 | 否 |
| `~/.codeck/worktrees/<repoKey>/` | 仓外隔离 linked worktree、外部合并锁（`merge.lock`）、Trust Dial 状态与 `merge-ledger.tsv` | 否 |
