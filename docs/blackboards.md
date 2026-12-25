# 项目公共黑板（Project Blackboard）

面向「失忆症天才 + 公共黑板（Blackboard Pattern）」工作流：无需额外搭建 Hugo/Oink 文档站，直接把本地项目的 `AGENTS.md`、`RESEARCH.md`、`docs/`、`spec/`、`journal/` 以**零拷贝只读**方式挂载到 Codeck，让人类（桌面/手机）与原生 Agent（Codex / Claude Code / Antigravity）围绕同一份白盒文档协作。

## 核心能力

1. **零拷贝只读挂载与安全边界**
   - 挂载配置与人类侧栏批注全部存储在 `~/.codeck/blackboards.json`，**绝不往你的项目 Git 仓库写入隐藏目录或污染工作区**。
   - 所有目录遍历和文件读取均通过 `fs.realpath()` 做根目录严格约束，阻断 `..` 路径穿越与越界符号链接；网页全屏视图 `/blackboards/:id/view` 与 Pages 共用不透明源沙盒 CSP（`sandbox allow-scripts`）。
2. **原生渲染与实时浏览（Web & 手机 Remote）**
   - 在 **Pages → 项目黑板** 页签中直接浏览项目宪法、文档树、Markdown（自动内联本地相对路径图片、告警块、悬浮目录与明暗主题）以及宽表数据账本（`.tsv` / `.csv` 自动转为可横向滚动表格）。
3. **自动 `llms.txt` 与黑板锚定交接（Blackboard-Anchored Handoff）**
   - 一键复制 `llms.txt` 全量索引或精简交接锚点 Prompt，包含项目宪法路径、聚焦文档与近期人工批注。
   - 执行跨引擎交接 `codeck session handoff` 时，若指定 `--blackboard <ID>`（或当前会话 `cwd` 命中已挂载黑板），交接单会自动锚定项目公共黑板。
4. **一键冷启动异构对抗 Review**
   - 无需配置复杂 Bot 组织，直接针对某份 Spec/ADR 或项目总览唤起零上下文只读异构模型（`codex` / `claude` / `agy` / `qodercli`）独立挑刺，支持附带当前 `git diff` 并同步发布为 Codeck Page。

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
