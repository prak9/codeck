# Codeck 统一 CLI 手册

命令入口：`node /data/code/codeck/scripts/codeck.mjs`，本机已安装为 `~/.local/bin/codeck`。

连接配置 `~/.config/codeck/client.json`：

```json
{"url":"https://192.168.1.16:3392","tokenFile":"/home/x/.config/codeck/client-token","caFile":"/home/x/.config/codeck/client-ca.crt"}
```

将实际主 Token 放入私有 `tokenFile`（0600），证书使用对应服务 CA；不接受 HTTP、不跳过 TLS、不把 Token 写到 argv。`CODECK_URL`、`CODECK_TOKEN`、`CODECK_CA_FILE` 可覆盖配置，`CODECK_CLIENT_CONFIG` 可指定独立配置文件。所有命令均支持 `--json`，且可随时执行 `codeck --help`、`codeck <领域> --help` 或 `codeck help legacy` 查看分层帮助。

## 八大核心领域

### 1. `session` — 原生会话控制（含工作文件与提交关联）
```sh
codeck session list
codeck session read research
codeck session create new-task --provider codex --cwd /data/code/project [--worktree /path]
codeck session send research --file /tmp/task.txt [--allow-agy]
codeck session checkpoint research --record /tmp/note.json
codeck session handoff research --provider codex --fallback claude,qodercli --blackboard bb-py --doc RESEARCH.md --note "切到 Codex 跑回归"
codeck session workfiles list research --json
codeck session workfiles add research --record /absolute/path/source.json
codeck session link research --repo /data/code/project --commit SHA
```

`session create --provider agy` 启动 Google Antigravity 原生终端，默认通过本机 `http://127.0.0.1:7890` 代理，使用 `--dangerously-skip-permissions` 自动批准工具操作；恢复模式使用 `--continue` 继续最近会话。`session create` 只创建并启动 CLI，不附加任务；Agent 身份就绪后再 send。发送不自动重放，返回 accepted 仅代表提交路径完成。

### 2. `blackboard`（简称 `bb`）— 项目公共黑板与内置文档站
```sh
codeck bb list
codeck bb add Codeck --root /data/code/codeck --desc "Codeck 架构与文档黑板"
codeck bb update bb-codeck --section-map /tmp/section-map.json
codeck bb tree bb-codeck
codeck bb read bb-codeck --path docs/blackboards.md
codeck bb search bb-codeck --text "realpath"
codeck bb llms bb-codeck
codeck bb anchor bb-codeck --path docs/blackboards.md --goal "评审安全边界"
codeck bb note bb-codeck --path docs/blackboards.md --text "补齐回归测试"
codeck bb review bb-codeck --path docs/blackboards.md --provider codex --diff --publish
codeck bb dispatch bb-codeck --session codeck --path docs/blackboards.md --text "核实并补齐单测"
codeck bb remove bb-codeck
```

### 3. `context` — 跨库白盒检索
```sh
codeck context overview
codeck context search "Blackboard" [--scope all|history|blackboard|page|clipboard|soul] [--provider agy|codex|claude|qodercli] [--blackboard ID]
codeck context read RESULT_ID
```

### 4. `page` — 已发布只读页面与系统剪贴板
```sh
codeck page list [--folder NAME|/]
codeck page publish brief.md --title '研究报告' --source-key '/project:reports/brief.md' --session research --revision abc123
codeck page publish brief.html --layout report --title '研究简报' --id research-brief
codeck page share source-ID [--ttl 7d]
codeck page revoke source-ID
codeck page delete source-ID
codeck page cleanup --folder quant-research --older-than-days 30 --dry-run
codeck page clipboard list
codeck page clipboard add --title '常用命令' --text 'sudo systemctl restart codeck' --pinned
codeck page clipboard get clip-ID
codeck page clipboard delete clip-ID
```

发布返回页面 ID、链接、source 和 contentHash。无来源时使用 `--id`；有来源时使用 `--source-key`，不要同时传两者。同一 key 在重启及并发发布后仍指向同一页面，已有分享保持不变；变化版本写到 `--revision`。

### 5. `inbox` — 统一待办收件箱与夜间复盘/周期精炼审批
```sh
codeck inbox list
codeck inbox propose "标题" --kind finding --summary "摘要" --url /pages/ID
codeck inbox accept ID [--note TEXT]
codeck inbox dismiss ID [--note TEXT]
codeck inbox review list
codeck inbox review run [2027-01-02] [--mode auto|semantic|heuristic] [--provider agy|claude|codex] [--ignore-watermark]
codeck inbox review show 2027-01-02
codeck inbox review approve 2027-01-02 --id P1 --apply-soul [--note TEXT]
codeck inbox review reject 2027-01-02 --id P1 [--note TEXT]
codeck inbox review meditate [2027-01-02] [--list] [--show 2027-01-02] [--provider agy] [--force]
```

### 6. `worktree`（简称 `wt`）— 仓外 Worktree、串行合并队列与 Trust Dial
```sh
codeck worktree list [--repo /data/code/project]
codeck worktree create feat-auth --repo /data/code/project [--base main] [--branch codeck/feat-auth] [--test-cmd "npm test"]
codeck worktree merge wt-feat-auth-xxxxxx [--approve] [--test-cmd "npm test"] [--no-test] [--timeout 300]
codeck worktree cleanup wt-feat-auth-xxxxxx [--force]
codeck worktree mode --repo /data/code/project --set manual|supervised|auto [--reason "发布前收紧门禁"] [--test-cmd "npm test"]
codeck worktree scan --repo /data/code/project
```

所有托管 worktree 与合并锁均隔离在 `~/.codeck/worktrees/<repoKey>/`，零污染业务 Git 仓库；默认处于 `supervised` 模式（自动 `rebase` + 合并前单测门禁通过后挂起至 Inbox 等待一键批准合并，冲突自动 `rebase --abort`，测试失败拦截且主仓不受影响）。

### 7. `bot` — Bot 组织、SOUL 与 Telegram 绑定
```sh
codeck bot telegram
codeck bot list
codeck bot create codeckbot --session codeckbot --role lead --purpose "每日自主研究与巡检"
codeck bot update codeckbot --purpose "更新职责"
codeck bot show codeckbot
codeck bot org codeckbot
codeck bot soul codeckbot [--file /tmp/SOUL.md]
codeck bot soul-backups codeckbot
codeck bot bind-telegram codeckbot --telegram @codeckbot
codeck bot unbind-telegram codeckbot --telegram @codeckbot
```

接入新 Telegram 账号见 [Telegram 配置指南](telegram.md#绑定工作台-bot)。

### 8. `mission` — 自主闭环、实例 Mission Packs 与多引擎会诊
```sh
codeck mission list [--bot NAME_OR_ID] [--escalated-only]
codeck mission show mission-ID
codeck mission run --title "日常巡检" --bot team-lead --lead agy --worker agy --no-critic --dry-run
codeck mission pack list
codeck mission pack run <pack-id> --dry-run
codeck mission pack status
codeck mission pack mise <pack-id>
codeck mission pack mode <pack-id> --set manual|supervised|auto [--reason "休市暂停自动调度"]
codeck mission council list
codeck mission council show council-ID
codeck mission council run --title "存储架构评审" --file /tmp/brief.md --providers codex,claude,agy --publish --folder council
```

### 9. `health` — 宿主机节点健康体检
```sh
codeck health [--refresh]
```

## 向后兼容说明

原有平铺命令（`codeck workfiles ...`、`codeck history ...`、`codeck clipboard ...`、`codeck review ...`、`codeck telegram list`、`codeck council ...`）以及已冻结的历史 Always-On 兼容命令（`task / timer / memory / blueprint / entity / proposal`，可通过 `codeck help legacy` 查看）全部保留 100% 向后兼容；新脚本与日常操作请优先使用上述 9 大统一领域入口。

配套 Skill 位于 `skills/codeck/SKILL.md`，本机通过符号链接安装；工作文件格式与版本边界见 [workfiles.md](workfiles.md)。
