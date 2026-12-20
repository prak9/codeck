# Program: Codeck 核心重构：架构降熵、跨 Harness 韧性与 Inbox/SOUL 闭环

> Single-file current-state plan for direct, independently verifiable work.

- Overall status: `完成`
- Profile: `Lite`
- Contract status: `Confirmed`
- Active plan node: `None`
- Latest evidence: 全量回归 `npm test` 1,499/1,499 通过（0 失败，10.27s，`/tmp/codeck-refactor-final-test.log`）；隔离 HTTPS 鉴权矩阵与真实 CLI 子进程冒烟全部通过（`/tmp/codeck-refactor-https-smoke.log`）
- Current blocker: `None`
- Next step: `None`
- Next checkpoint: `None`
- Next human decision: `None`
- Owner: `Codeck 维护者与实现 Agent`
- Last updated: `2026-12-20`

## Outcome

- Problem: Codeck 已具备多 Agent 会话、工作台与 Pages 基础能力，但存在三处核心瓶颈：(1) Always-On / Workstation / 条件任务 / 复盘语义叠层且 Provider 能力与双端前端（`public/app.js` 2,250 行、`public/remote.js` 3,886 行）存在多处重复定义；(2) 跨 Provider 一键热交接、显式 Failover 链（拒绝静默降级）、单机资源健康守卫与按需多模型决策会诊（Council）缺失；(3) Inbox 缺乏结构化快速决策流（推荐项高亮、语音/短评、单键推进），Bot 缺少白盒 `SOUL.md` 文件与 Nightly Review 差异提案闭环。
- Success: 完成 3 条重构主线：(1) `src/provider-registry.js` 成为 Provider 能力/启动/就绪/标识唯一事实源，统一控制面概览 `src/control-plane.js` 收敛 Sessions/Bots/Inbox/Pages 语义，双端共享核心 `public/session-client-core.js` 去重；(2) 跨 Provider 热交接（保留 workfiles/checkpoint 并支持关联任务/Bot 追踪）、显式 Failover 链（记录 `requestedProvider`/`realizedProvider`/`fallbackAttempts`，绝不静默降级）、主机健康守卫 `/api/system/health` + `codeck health` 与按需并行会诊 `codeck council`（输出可直接发布为只读 Codeck Page）；(3) Bot 白盒 `SOUL.md`（带时间戳备份、与 DB 同步、注入派工提示词）+ Nightly Review 生成 Bot 级 `SOUL.md` Diff 提案 + Inbox 统一快速决策卡片与快捷键/语音短评。
- Collaboration intent: 完整交付规划、代码实现、单元测试、隔离 HTTPS 端到端验证及文档更新；保持人工审批与显式决策边界，不改动生产服务。
- Non-goals: 不给 Pages 增加交互式批注/投票/UI 验收流程（用户明确 Pages 仅用于查看文档效果与 7 天分享）；不引入外部数据库或重型 npm 依赖（继续使用 Node 22 内置 `node:sqlite`）；不重启或改动线上 systemd/Nginx 服务；不向真实用户 tmux 会话发送测试输入；未经用户明确指令不执行 git commit/push。

## Constraints

- Strategic defaults: 严格保持现有 1,486 项测试与对外 API/CLI/Web 契约向后兼容；遵循 `test/asset-version.test.js` 指纹守卫与 `test/remote-style.test.js` 样式/结构守卫。
- Tactical objective: 最大化高内聚低耦合、操作可追溯性（拒绝静默降级与自动改写规则文件）以及高频人工决策吞吐效率。
- Imperative bounds: (1) 所有新增 HTTP 接口必须走 `ownerOnly` 鉴权，分享 token 必须返回 403；(2) 任何跨 Provider Failover 或 Council 执行必须显式记录 `requestedProvider`、`realizedProvider` 及主路径失败原因，严禁静默降级；(3) `SOUL.md` 任何写入必须先生成时间戳备份 `SOUL.backup-YYYYMMDD-HHMMSS-mmm.md`，Nightly Review 提案必须经人工显式批准才允许写入 `SOUL.md`；(4) 所有测试使用临时目录、临时 SQLite 与 stub/mock，零触碰真实 tmux 会话。
- Negotiable space: 新模块内部文件拆分、HTTP 字段扩展命名、UI 样式细节与键盘快捷键绑定。
- Material assumptions: 本环境未安装 Playwright/Chromium，因此前端验收以 `test/remote-style.test.js`、`test/asset-version.test.js`、模块逻辑单测及隔离 HTTPS 服务集成测试为主，真实浏览器渲染检查在交付中显式列为 `Not checked`。
- Active unknowns: None（已完成代码库、测试守卫与基线核验）。
- Escalate when: 任一现有测试守卫需要破坏性放宽、发现需要改动真实用户生产数据或配置、或需引入外部依赖时立即停止并询问用户。

## Acceptance

| ID | Condition | Verification | Pass condition |
|---|---|---|---|
| A-001 | Provider 唯一事实源与控制面收敛不破坏兼容性 | `node --test test/provider-registry.test.js test/agy.test.js test/workstation-automations.test.js test/workstation-inbox.test.js` | Provider 定义、启动命令、派工白名单、屏幕标识与控制面 `/api/workstation/control-plane` 全部通过；分享 token 返回 403；零行为回归。盲点：不覆盖真实远程 SSH 宿主机环境。 |
| A-002 | 双端共享前端核心抽取并通过静态与版本守卫 | `node --test test/session-client-core.test.js test/remote-style.test.js test/asset-version.test.js` | `public/app.js` 与 `public/remote.js` 共享抽取核心，指纹及样式守卫 100% 通过。盲点：无真实浏览器 DOM 布局截图验证。 |
| A-003 | 跨 Provider 热交接、显式 Failover 链与节点健康守卫 | `node --test test/session-handoff.test.js test/node-health-failover.test.js` | 跨 Provider 交接保留 workfiles/checkpoint 并记录 `sourceProvider`/`requestedProvider`/`realizedProvider` 与任务/Bot 重绑信息；Failover 链在主 Provider 失败时显式记录尝试与原因、绝不静默；`/api/system/health` 在过载时阻止非紧急调度并拒绝分享 token。盲点：使用模拟 tmux 与模拟系统负载。 |
| A-004 | 按需多模型会诊（Council）与 Pages 只读文档发布 | `node --test test/decision-council.test.js` | 并行运行多个异构 Provider，部分失败如实报告且不静默替换，生成结构化对比文档并可一键发布为只读 Codeck Page；ownerOnly 强制 403。盲点：使用 stub 执行器而非真实外网模型调用。 |
| A-005 | Bot 白盒 `SOUL.md`、Nightly Review Diff 闭环与 Inbox 快速决策流 | `node --test test/bot-soul-evolution.test.js test/nightly-review.test.js test/workstation-inbox.test.js` | Bot `SOUL.md` 读写同步 DB 并生成时间戳备份；Nightly Review 为匹配 Bot 生成可预览 `SOUL.md` Diff 提案，批准前零写入、批准后原子写入并备份；Inbox 卡片暴露结构化推荐动作/选项/语音短评与快捷键逻辑；所有路由强制 403。盲点：Web Speech API 真实麦克风采集依赖浏览器权限。 |
| A-006 | 全量回归、隔离 HTTPS 服务冒烟与文档同步 | `npm test` + 隔离 HTTPS 启动探测（owner 200 / 未认证 401 / share 403）+ `validate_plan.py --strict` | 全量 1,486+ 新测试 100% 通过，0 失败；隔离服务所有新端点鉴权矩阵通过；`docs/workstation.md` 与 `docs/codeck-cli.md` 同步更新；计划校验严格通过。 |

## Plan

| Node | Status | Action | Verification | Evidence | Reflection |
|---|---|---|---|---|---|
| NODE-001 | `完成` | 抽取 `src/provider-registry.js` 统一 Provider 契约并接入 `tmux.js`/`agents.js`/`session-handoff.js`/`workstation-inbox.js`/`workstation-automations.js`/`workstation-routes.js`/`telegram-task.js`/`codeck-client.js`；新增 `src/control-plane.js` 与 owner-only `/api/workstation/control-plane`。 | A-001 | 44/44 通过（`test/provider-registry.test.js` 等 6 个测试文件全绿，ownerOnly 403 已验证） | None |
| NODE-002 | `完成` | 抽取双端前端共享模块 `public/session-client-core.js`（Provider 元数据、会话状态工具、双模式切换链接、通用鉴权/API 工具），在 `public/app.js` 与 `public/remote.js` 接入并补齐单测。 | A-002 | 45/45 通过（`test/session-client-core.test.js`、`test/remote-style.test.js`、`test/asset-version.test.js` 全绿） | None |
| NODE-003 | `完成` | 实现跨 Provider 热交接升级（`session-handoff.js` + 任务/Bot 关联追踪 + UI/CLI）、`src/provider-failover.js` 显式降级策略、`src/node-health.js` + `/api/system/health` + `codeck health` + 过载延迟调度守卫。 | A-003 | 72/72 通过（跨引擎交接、显式降级、不重试未确认投递、过载延迟调度与 403 鉴权全绿） | R-001 |
| NODE-004 | `完成` | 实现按需决策会诊 `src/decision-council.js`、owner-only `/api/council` 与 CLI `codeck council`（并行异构评估、零静默降级、支持发布只读 Codeck Page）。 | A-004 | 3/3 通过（并行多引擎、失败透明无静默替换、Pages 发布与 403 鉴权全绿） | None |
| NODE-005 | `完成` | 实现 `src/bot-soul.js`（白盒 `SOUL.md` + 备份 + 路由 + `codeck bot soul` CLI + 派工提示词注入）、`src/nightly-review.js` Bot 级 `SOUL.md` Diff 提案闭环，以及 Inbox 快速决策流（推荐项高亮、语音/短评、快捷键与 Diff 一键批准）。 | A-005 | 29/29 通过（`SOUL.md` 自动备份、审批前零写入、审批后原子写入并注入派工、Inbox 快捷键与 403 鉴权全绿） | R-002 |
| NODE-006 | `完成` | 更新静态资源 `?v=` 与 `test/asset-version.test.js` / `test/remote-style.test.js` 版本戳，跑全量 `npm test`、隔离 HTTPS 鉴权冒烟，同步 `docs/workstation.md` 与 `docs/codeck-cli.md`，完成计划反思与收尾。 | A-006 | `npm test` 1,499/1,499（`/tmp/codeck-refactor-final-test.log`）；隔离 HTTPS 5 端点 401/403/200 + CLI 子进程冒烟通过（`/tmp/codeck-refactor-https-smoke.log`） | None |

## Reflection Log

Add `R-*` only when evidence changes an assumption, plan, verifier, scope, or reusable rule. For routine success with no trigger, use explicit `None` in the Plan row.

| ID | Scope | Evidence | Wrong / changed | Right / preserve | Next rule |
|---|---|---|---|---|---|
| R-001 | NODE-003 | `test/workstation-inbox.test.js` 并发锁用例超时挂起（`ReferenceError: input is not defined`） | 在 `acceptProposal(id, overrides)` 内部误引用 `input` 导致进入 `create()` 前提前抛错，测试等待 barrier 永久阻塞。 | `workstation-inbox.js` 对派发失败的回滚保护有效阻止了脏状态，修正参数名为 `overrides` 后并发用例立即 27ms 通过。 | 涉及异步并发 barrier 的路由修改后优先单跑并发用例并检查作用域变量名。 |
| R-002 | NODE-005 | `src/bot-soul.js` 静态检查与 `test/bot-soul-evolution.test.js` | JavaScript Unicode 正则不支持 PCRE `\Z` 结尾锚点；且新交接会话尚未产生 `threadId` 时不能写入伪造 ID 破坏 `canonicalTarget`。 | 用 `(?![\s\S])` 匹配文本末尾；无 `threadId` 时通过 `pendingBotRebinds` 与 `task.updates` 保留交接谱系，避免破坏 `workstationTargetMatches`。 | 在 `node:test` 与 SQLite 契约边界上坚持“先核实既有不变量再扩展字段”。 |

## 交付核验

- 完成日期：2026-12-20（基线 commit `2f6a88d`，未执行 git commit/push，未触碰生产服务或真实用户 tmux 会话）。
- 全量测试：`npm test` 通过 1,499/1,499（新增 13 项，覆盖 Provider Registry / Control Plane / Session Client Core / Cross-Provider Handoff / Explicit Failover / Node Health / Decision Council / Bot `SOUL.md` & Inbox Quick Decisions）。
- 隔离 HTTPS 实测：启动独立 `src/server.js` 临时实例，验证 `/api/providers`、`/api/system/health`、`/api/workstation/control-plane`、`/api/council`、`/api/workstation/inbox` 均满足 `unauth=401 / share=403 / owner=200`，并用真实子进程 `scripts/codeck.mjs health --json` 与 `council list --json` 验证通过。
- 未检验项（盲点）：环境无 Playwright/Chromium，未进行真实浏览器 DOM 截图/布局渲染实测及真实麦克风 Web Speech API 采集；Council 与 Failover 测试使用 stub/mock 执行器而非真实外网模型调用。
