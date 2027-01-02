# Codeck · 项目宪法（AGENTS.md）

> 本文件是 Codeck 仓库的最高协作约定（Spec-Anchored Blackboard 入口）。任何原生 Agent（Codex / Claude Code / Antigravity / QoderCLI）在修改本仓库前请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

## 一、仓库拓扑与目录边界

Codeck 仓库只包含通用的薄控制面与白盒协作基础设施；所有实例运行状态、黑板侧栏批注与具体业务任务包均隔离在宿主机 `~/.codeck/`，绝不回写进用户业务仓库：

- `AGENTS.md` — 项目宪法、红线与 Spec-Anchored 入口（`core`）
- `src/` — Node.js 服务端核心（Express 4 控制面、`blackboards.js`、`blackboard-site.js`、`session-handoff.js`、`history-index.js`、`context-search.js`、`mission-loop.js`、`mission-pack.js`、`codeck-client.js` 等）
- `public/` — 桌面/移动终端工作台前端静态资源（改动时必须同步推进 `?v=` 缓存指纹）
- `scripts/` — CLI 入口（`codeck.mjs`）与通用任务包执行器（`mission-runner.mjs`）
- `docs/` — 架构、规格与运维文档（保留传统目录，通过黑板 `sectionMap` 无痛映射六大栏目）
- `test/` — `node:test` 全量自动化回归套件（与真实 HTTP/SQLite/沙盒边界联测）
- `~/.codeck/`（仓库外）— 实例私有数据（`blackboards.json`、`mission-packs/<pack-id>/`、`pages/`、`clipboards.json`、`super-agent.db` 等）

## 二、产品定位、目标与明确非目标（Goals & Non-Goals）

### 核心定位
Codeck 是**「原生御三家 CLI（AGY / Codex / Claude Code / QoderCLI）之上的薄控制面 + 白盒公共黑板 + 实例级异步闭环」**。

### 明确非目标（绝不做）
1. **绝不做重型桌面编排壳，绝不污染用户仓库**：直接附着宿主机真实 `tmux` 会话，保留 100% 原生终端透明性；绝不向被挂载或被操作的业务 Git 仓库写入隐藏目录、Hook 或框架私货。
2. **绝不把具体业务域写死进核心仓库**：核心仓库只提供通用引擎（`src/mission-loop.js`、`src/mission-pack.js`、`scripts/mission-runner.mjs`）；具体业务（如量化研究、SRE 巡检、增长运营）一律按实例配置在 `~/.codeck/mission-packs/<pack-id>/`。
3. **绝不静默降级**：跨引擎 Handoff、Decision Council 与 Mission Loop 必须显式记录 `requestedProvider` / `realizedProvider` 与失败原因；仅在显式配置 `fallbackProviders` 时按序切换；Mission Critic 默认强制异构且冷启动零推理泄漏。
4. **绝不另起平行的重复抽象**：新需求优先复用现有的 `Sessions / Bots / Inbox / Pages(+Blackboard/+Clipboard) / Mission Packs`，不新增平行状态机；历史 `always-on-*` 仅作兼容桥与底层 SQLite 存储，不继续往旧面板堆新功能。

## 三、安全边界与开发/发布铁律

### 严格安全底线
- **权限与缓存**：所有管理/写入/黑板/剪贴板/任务接口一律 `ownerOnly` + `Cache-Control: private, no-store`。
- **路径隔离与凭据屏蔽**：所有本地文件系统访问（黑板、工作文件、上传下载）必须经过 `fs.realpath()` 根目录包含校验，严禁目录穿越或符号链接逃逸；黑板强制屏蔽 `.env* / *.pem / *.key / id_rsa* / secrets.* / credentials.json / client.json` 等敏感文件。
- **双层不透明源沙盒 + 防 CSRF**：用户 Markdown / HTML 渲染页（`/pages/:id/content`、`/blackboards/:id/content`、`/blackboards/:id/view`）必须采用不透明源沙盒 CSP（`sandbox allow-scripts`、`connect-src 'none'`），隔离父页面 DOM/Cookie/API；文档站 Cookie 写接口必须强制校验 `Sec-Fetch-Site !== 'cross-site'` + `X-Codeck-Blackboard-Action: site`。

### 两阶段验证与部署节奏
1. **前端缓存防呆**：凡修改 `public/` 下被 `app.js` / `remote.js` / `index.html` / `remote.html` 引入的模块或样式，**必须**同步推进对应的 `?v=` 版本号，并更新 [test/asset-version.test.js](test/asset-version.test.js) 的 `APP_VERSION` / `FINGERPRINT` 及 [test/remote-style.test.js](test/remote-style.test.js) 中的版本断言。
2. **开发迭代期 vs 合并发布期**：
   - 开发迭代期：围绕改动面先跑定向单测 `node --test test/<file>.test.js`，小步快跑验证边界。
   - 合并发布期：必须跑通全量自验证门禁 `npm run verify`（串联静态/缓存指纹校验 + 全量 `npm test` 0 失败 + 无头 Chromium 桌面/Remote/390px 手机/Pages/Blackboard 实机冒烟）并通过 1 轮独立只读 Review（0 P0/P1）后再提交推送；重启服务执行 `sudo -n systemctl restart codeck && systemctl is-active codeck`。
3. **验证诚实原则**：严禁把“单测通过”等同于“实机验收通过”；重启服务后必须运行 `npm run verify:live` 核验线上 HTTPS 路由、未认证 401 门禁与 `?v=` 资产版本全部生效。

## 四、Spec-Anchored 公共黑板索引与协作循环

> 协作循环：**先读 `core / arch / spec` 核对边界 → 再改代码与单测 → 完成后将架构、契约或运维变更回写对应文档**。老文档保持原路径不搬迁，通过黑板三层分类（Frontmatter `section:` > `~/.codeck/blackboards.json` 的 `sectionMap` > 标准目录自动识别）统一归档到六大栏目：

- **`core`（宪章与红线）**：[AGENTS.md](AGENTS.md)、[README.md](README.md)
- **`arch`（架构现状）**：[docs/architecture.md](docs/architecture.md)
- **`spec`（功能规格与契约）**：
  - 项目公共黑板与内置文档站：[docs/blackboards.md](docs/blackboards.md)
  - 按实例配置的 Mission Packs：[docs/mission-packs.md](docs/mission-packs.md)
  - 工作台与控制面：[docs/workstation.md](docs/workstation.md)
  - 已发布页面与批注反馈：[docs/published-pages.md](docs/published-pages.md)
  - 工作文件与证据快照：[docs/workfiles.md](docs/workfiles.md)
  - 历史证据与计划规格：[docs/history-evidence.md](docs/history-evidence.md)、`docs/plans/`
- **`ops`（运维、CLI 与客户端手册）**：
  - CLI 完整命令手册：[docs/codeck-cli.md](docs/codeck-cli.md)
  - Telegram 接入配置：[docs/telegram.md](docs/telegram.md)
  - iOS / 移动端指南：[docs/ios-app.md](docs/ios-app.md)
  - 会话验收清单：[docs/session-verification.md](docs/session-verification.md)
  - 自验证功能映射表（Feature Map）：[docs/feature-map.md](docs/feature-map.md)
- **`adr` / `idea`（决策与探索）**：新增重大架构决策或研究方案时，在 YAML frontmatter 标注 `section: adr` / `section: idea`（或放入 `spec/adr/`、`spec/idea/`），自动归入黑板对应栏目与 `llms.txt`。
