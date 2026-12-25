# 项目公共黑板（Project Blackboard）

面向「失忆症天才 + 公共黑板（Blackboard Pattern）」工作流：无需额外搭建 Hugo/Oink 文档站，直接把本地项目的 `AGENTS.md`、`RESEARCH.md`、`docs/`、`spec/`、`journal/` 以**零拷贝只读**方式挂载到 Codeck，让人类（桌面/手机）与原生 Agent（Codex / Claude Code / Antigravity）围绕同一份白盒文档协作。

## 核心能力

1. **内置全屏实时文档站（`/blackboards/:id/`）**
   - 无需外挂 Hugo/Oink，挂载即可获得完整独立文档站：左栏多级折叠目录 + 正文搜索（快捷键 `/`）、中栏面包屑 + 上/下一篇 + 站内相对 `.md` 链接原生跳转、右栏批注/对抗 Review/派发抽屉，支持 YAML frontmatter（`title / weight / status / tags / date`）与类 `hugo serve` 的实时热刷新（文档落盘自动更新）。
2. **五层纵深安全边界**
   - **双层不透明源沙盒防 XSS**：外层文档站壳锁定 `script-src 'nonce-...'` 且绝不拼接 Markdown HTML；正文帧 `/blackboards/:id/content` 运行在 `sandbox allow-scripts` 不透明源（`connect-src 'none'`、`img-src data: blob:`），无法访问父页 DOM/Cookie/API，也不能通过外链图片回传数据。
   - **严格只读与敏感文件硬屏蔽**：所有目录和文件经 `fs.realpath()` 根目录隔离，强制屏蔽 `.env* / *.pem / *.key / id_rsa* / secrets.* / credentials.json / client.json` 等凭据文件；批注存于 `~/.codeck/blackboards.json`，绝不污染业务 Git 仓库。
   - **防 CSRF 与只读沙盒盲审**：文档站写操作强制校验 `Sec-Fetch-Site !== 'cross-site'` + `X-Codeck-Blackboard-Action: site`；冷启动对抗 Review 强制在只读沙盒执行；派发到会话必须人工显式确认。
3. **自动 `llms.txt` 与黑板锚定交接（Blackboard-Anchored Handoff）**
   - 独立提供 `/blackboards/:id/llms.txt` 与 `/blackboards/:id/raw?path=...`，一键复制交接锚点 Prompt；执行 `codeck session handoff` 时自动按目录匹配或 `--blackboard` 显式锚定。
4. **一键冷启动异构对抗 Review 与派发到活会话**
   - 直接针对某份 Spec/ADR 或整站总览唤起零上下文只读异构模型（`codex` / `claude` / `agy` / `qodercli`）独立挑刺，并可一键派发给活 Agent 会话落地修改。

## 常用 CLI 命令

```bash
# 挂载项目黑板（省略 --docs 时自动发现 AGENTS.md / RESEARCH.md / README.md / docs / spec / journal）
codeck blackboard add Codeck --root /data/code/codeck --desc "Codeck 架构与功能黑板"
codeck blackboard list

# 查看文档树、读取单篇文档、输出 llms.txt 索引或生成交接锚点
codeck blackboard tree bb-codeck
codeck blackboard read bb-codeck --path docs/blackboards.md
codeck blackboard llms bb-codeck
codeck blackboard anchor bb-codeck --path docs/mission-packs.md --goal "评审插件契约"

# 给文档记录侧栏批注（不改动 git）
codeck blackboard note bb-codeck --path docs/mission-packs.md --text "补齐超时退避边界测试"

# 发起冷启动异构对抗 Review（可附带 --diff 与 --publish 发布 Page）
codeck blackboard review bb-codeck --path docs/blackboards.md --provider codex --diff --publish

# 一键将黑板文档或某条对抗 Review / 批注派发到指定活会话
codeck blackboard dispatch bb-codeck --session codeck --path docs/blackboards.md --note-id note-xxx --text "按审稿意见补齐边界"

# 黑板锚定跨引擎交接（--blackboard none 可显式关闭按目录自动匹配）
codeck session handoff research --provider codex --blackboard bb-py --doc RESEARCH.md --note "复核新实验脚本"

# 仅移除挂载配置（不会删除本地任何文件）
codeck blackboard remove bb-codeck
```
