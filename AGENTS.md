# Codeck · 项目宪法（AGENTS.md）

> 本文件是 Codeck 仓库的最高协作约定（Spec-Anchored Blackboard 入口）。任何原生 Agent（Codex / Claude Code / Antigravity / QoderCLI）在修改本仓库前请先阅读本文件与 [docs/architecture.md](docs/architecture.md)。

## 一、产品定位与不可逾越的架构红线

Codeck 是**「原生御三家 CLI（AGY / Codex / Claude Code / QoderCLI）之上的薄控制面 + 白盒公共黑板 + 实例级异步闭环」**，绝不做重型桌面编排壳：

1. **零替代、零污染用户仓库**：直接附着在宿主机真实 `tmux` 会话上，保留 100% 原生终端透明性；绝不向被挂载或被操作的业务 Git 仓库写入隐藏目录、Hook 或框架私货（所有黑板批注、任务包、运行状态均隔离在 `~/.codeck/`）。
2. **绝不把具体业务域写死进核心仓库**：核心仓库只提供通用引擎（`src/mission-loop.js`、`src/mission-pack.js`、`scripts/mission-runner.mjs`）；具体业务（如量化研究、SRE 巡检、增长运营）一律按实例配置在 `~/.codeck/mission-packs/<pack-id>/`。
3. **绝不静默降级**：跨引擎 Handoff、Decision Council 与 Mission Loop 必须显式记录 `requestedProvider` / `realizedProvider` 与失败原因；仅在显式配置 `fallbackProviders` 时按序切换；Mission Critic 默认强制异构且冷启动零推理泄漏。
4. **严格安全边界**：
   - 所有管理/写入/黑板/剪贴板/任务接口一律 `ownerOnly` + `Cache-Control: private, no-store`。
   - 所有本地文件系统访问（黑板、工作文件、上传下载）必须经过 `fs.realpath()` 根目录包含校验，严禁目录穿越或符号链接逃逸。
   - 用户 Markdown / HTML 渲染页（`/pages/:id/content`、`/blackboards/:id/view`）必须采用不透明源沙盒 CSP（`sandbox allow-scripts`），隔离父页面 DOM/Cookie/API。
5. **拒绝平行的重复抽象**：新需求优先复用现有的 `Sessions / Bots / Inbox / Pages(+Blackboard/+Clipboard) / Mission Packs`，不另起平行状态机；历史 `always-on-*` 仅作兼容桥与底层 SQLite 存储，不继续往旧面板堆新功能。

## 二、核心文档锚点（Blackboard）

- 架构分层与模块边界：[docs/architecture.md](docs/architecture.md)
- 工作台与控制面：[docs/workstation.md](docs/workstation.md)
- 项目公共黑板与对抗 Review：[docs/blackboards.md](docs/blackboards.md)
- 按实例配置的 Mission Packs：[docs/mission-packs.md](docs/mission-packs.md)
- CLI 完整命令手册：[docs/codeck-cli.md](docs/codeck-cli.md)
- 已发布页面与批注反馈：[docs/published-pages.md](docs/published-pages.md)
- 工作文件与证据快照：[docs/workfiles.md](docs/workfiles.md)

## 三、开发、测试与部署铁律

1. **前端缓存防呆**：凡修改 `public/` 下被 `app.js` / `remote.js` / `index.html` / `remote.html` 引入的模块或样式，**必须**同步推进对应的 `?v=` 版本号，并更新 [test/asset-version.test.js](test/asset-version.test.js) 的 `APP_VERSION` / `FINGERPRINT` 及 [test/remote-style.test.js](test/remote-style.test.js) 中的版本断言。
2. **先测试再部署**：
   - 定向单测：`node --test test/<file>.test.js`
   - 全量回归：`npm test`（必须 0 失败才可提交部署）
   - 重启服务：`sudo -n systemctl restart codeck && systemctl is-active codeck`
3. **验证诚实原则**：严禁把“单测通过”等同于“实机验收通过”；涉及新路由、CLI 或定时任务时，重启服务后必须跑一遍真实 CLI/接口冒烟。
