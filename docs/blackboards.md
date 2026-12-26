# 项目公共黑板（Project Blackboard）

面向「失忆症天才 + 公共黑板（Blackboard Pattern）」工作流：无需额外搭建 Hugo/Oink 文档站，直接把本地项目的 `AGENTS.md`、`RESEARCH.md`、`docs/`、`spec/`、`journal/` 以**零拷贝只读**方式挂载到 Codeck，让人类（桌面/手机）与原生 Agent（Codex / Claude Code / Antigravity）围绕同一份白盒文档协作。

## 核心能力

1. **内置全屏实时文档站（`/blackboards/:id/`）**
   - 无需外挂 Hugo/Oink，挂载即可获得完整独立文档站：左栏六栏目一键筛选（`core / arch / adr / spec / idea / ops / journal`）+ 多级折叠目录 + 正文搜索（快捷键 `/`）、中栏面包屑 + 上/下一篇 + 站内相对 `.md` 链接原生跳转、右栏批注/对抗 Review/派发抽屉，支持 YAML frontmatter（`title / section / weight / status / tags / date`）与类 `hugo serve` 的实时热刷新（文档落盘自动更新）。
2. **三层无痛六栏目分类（新老项目通吃，绝不强迫老仓库搬家）**
   - 优先级 1：**Frontmatter `section:`**（文档头声明 `section: arch|adr|spec|idea|ops|core|journal`，精准覆盖单篇）。
   - 优先级 2：**黑板外部映射 `sectionMap`**（保存在 `~/.codeck/blackboards.json`，按相对路径或目录前缀映射到标准栏目，**零修改业务仓库 Git**，老项目无需挪动任何现有 `docs/`、`journal/`、`.plan/` 文件）。
   - 优先级 3：**标准目录自动识别**（根目录宪法文件归 `core`，自动识别 `spec/{core,arch,adr,spec,idea,ops}`、`spec/content/<sec>/`、`docs/<sec>/`、`journal/`、`.plan/`；未映射的老目录保留在标准栏目之后）。
   - 新项目可选执行 `codeck blackboard init <DIR> --mount` 一键生成四段式 `AGENTS.md` 与六栏目骨架（严格不覆盖任何既有文件）。
3. **五层纵深安全边界**
   - **双层不透明源沙盒防 XSS**：外层文档站壳锁定 `script-src 'nonce-...'` 且绝不拼接 Markdown HTML；正文帧 `/blackboards/:id/content` 运行在 `sandbox allow-scripts` 不透明源（`connect-src 'none'`、`img-src data: blob:`），无法访问父页 DOM/Cookie/API，也不能通过外链图片回传数据。
   - **严格只读与敏感文件硬屏蔽**：所有目录和文件经 `fs.realpath()` 根目录隔离，强制屏蔽 `.env* / *.pem / *.key / id_rsa* / secrets.* / credentials.json / client.json` 等凭据文件；批注存于 `~/.codeck/blackboards.json`，绝不污染业务 Git 仓库。
   - **防 CSRF 与只读沙盒盲审**：文档站写操作强制校验 `Sec-Fetch-Site !== 'cross-site'` + `X-Codeck-Blackboard-Action: site`；冷启动对抗 Review 强制在只读沙盒执行；派发到会话必须人工显式确认。
4. **自动 `llms.txt` 与黑板锚定交接（Blackboard-Anchored Handoff）**
   - 独立提供 `/blackboards/:id/llms.txt`（按语义栏目顺序输出用途说明与 `[status]` 标签）与 `/blackboards/:id/raw?path=...`，一键复制含 Spec-Anchored 纪律的交接锚点 Prompt；执行 `codeck session handoff` 时自动按目录匹配或 `--blackboard` 显式锚定。
5. **一键冷启动异构对抗 Review 与派发到活会话**
   - 直接针对某份 Spec/ADR 或整站总览唤起零上下文只读异构模型（`codex` / `claude` / `agy` / `qodercli`）独立挑刺，并可一键派发给活 Agent 会话落地修改。

## 常用 CLI 命令

```bash
# 挂载项目黑板（省略 --docs 时自动发现 AGENTS.md / RESEARCH.md / README.md / docs / spec / journal）
codeck blackboard add Codeck --root /data/code/codeck --desc "Codeck 架构与功能黑板"
codeck blackboard list

# 老项目零侵入映射六栏目（只写入 ~/.codeck/blackboards.json，不改动业务仓库）
codeck blackboard update bb-codeck --section-map /tmp/section-map.json

# 新项目可选一键初始化四段式 AGENTS.md + 六栏目骨架（绝不覆盖已有文件，可顺带 --mount 挂载）
codeck blackboard init /path/to/new-project --name "MyProject" --mount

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
