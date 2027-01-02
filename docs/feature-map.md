---
section: ops
---
# Codeck Feature Map & Self-Verification Guide

> 面向 Agent 与协作者的轻量级功能-验证映射表。凡修改用户可见功能、路由或前端交互，必须在同一提交中同步维护本表并跑通对应验证命令。

## 一键总门禁

```bash
npm run verify              # 串联 static + unit (全量 node:test) + browser (无头 Chromium 实机 CDP)
npm run verify:browser      # 仅跑无头 Chromium 桌面/Remote/390px 手机/Pages/Blackboard 实机冒烟
npm run verify:live         # 仅对运行中的 codeck.service 做只读 HTTPS 与资产版本实机核验
node scripts/verify.mjs --help
```

## 核心功能验证矩阵

| 功能域 | 用户/调用入口 | 核心归属文件 | 推荐验证命令 | 预期可观测证据 | 已知盲区（绿灯不代表已覆盖） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **静态语法与缓存版本防呆** | `public/index.html`、`remote.html`、`app.js`、`remote.js` | `public/`、`test/asset-version.test.js` | `node scripts/verify.mjs static --json` | `ok: true`，全库 JS `node --check` 0 错误，`?v=` 与 SHA-256 指纹一致 | 不覆盖浏览器端运行时异步逻辑 |
| **桌面终端 & 快速切换** | `/` + `wss://.../ws` | `public/app.js`、`src/terminal-connection.js`、`src/tmux.js` | `npm run verify:browser` + `node --test test/terminal-connection.test.js` | 1440px 终端壳 0 报错/0 横向溢出，DEC `?2004h` 快速切换不丢失 | 真实 iOS Safari 触摸滚动与中文输入法组合事件 |
| **Remote 对话模式（桌面+手机）** | `/remote.html` | `public/remote.js`、`public/remote.css` | `npm run verify:browser` + `node --test test/remote-style.test.js` | 1440px 与 390px 均 `scrollWidth <= innerWidth`，0 console/page errors，保留截图 | 长流式回复期间真实弱网断连恢复 |
| **Outbox & 独立 Pages（批注/追问/沙盒链接）** | `/pages/:id`、`POST /api/pages/:id/comments/:c/followup` | `src/published-pages.js`、`src/page-feedback-tracker.js`、`src/page-feedback-ui.js`、`public/workstation.js` | `npm run verify:browser` + `node --test test/published-pages.test.js` | Markdown 表格回复正常渲染、追问输入区可展开、`sandbox="allow-scripts"` 不放宽、`?share=` 隔离 | 真实 AGY/Codex 会话多轮长回复延迟 |
| **项目黑板 & 内置文档站 & Drive/Docs** | `/blackboards/:id/`、`GET /api/blackboards/:id/file?forSite=1` | `src/blackboards.js`、`src/blackboard-site.js`、`public/workstation.js` | `npm run verify:browser` + `node --test test/blackboards.test.js` | 跨文档相对链接与 Unicode `#slug` 跳转无 `refused to connect`，敏感文件 403，批注回复同步幂等 | 大型仓库（>2000 文件）首次扫描耗时 |
| **统一 Inbox & 提案派发** | `/api/workstation/inbox`、`POST /api/workstation/proposals/:id/accept` | `src/workstation-inbox.js`、`public/workstation-inbox.js` | `node --test test/workstation-inbox.test.js` | 提案批准、回滚、unconfirmed 归一化、checkpoint 请示全部绿灯 | 真实多 Bot 并发竞争下的外部 API 限流 |
| **Mission Packs & Trust Dial** | `scripts/mission-runner.mjs`、`/api/missions` | `src/mission-loop.js`、`src/mission-pack.js`、`src/mission-mise.js` | `node --test test/mission-loop.test.js test/mission-pack.test.js` | `mise.json`、沉默守卫、按需异构 Critic 触发与二轮自修闭环全绿 | 真实大模型输出漂移与上游 429 超时 |
| **安全边界 & 实机服务存活** | 全部 `/api/*`、`/pages/*`、`/blackboards/*` | `src/server.js`、`src/auth.js`、`src/web-session.js` | `node --test test/server-hardening.test.js` + `npm run verify:live` | 未认证写接口全部 401 JSON，`codeck.service` 实机 `healthy` 且served `?v=` 与本地完全一致 | 宿主机 Nginx 反代 TLS 证书到期需系统级巡检 |

## 交付前强制闭环（DoD）

1. 改代码前先核对本表与 [AGENTS.md](../AGENTS.md)。
2. 改完代码后必须先跑 `npm run verify`（或定向 `static` + `unit` + `browser`）并通过 1 轮独立只读 Review；有阻塞项自动自修并复验，**不把未验的半成品交给人肉测试**。
3. 重启 `codeck.service` 后必须执行 `npm run verify:live` 证实实机提供的新版资产与权限门禁全部生效。
