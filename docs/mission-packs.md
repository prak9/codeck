# 按实例配置的 Mission Packs（自主任务包）

Codeck 核心仓库只提供通用的分层编排引擎（[`src/mission-loop.js`](../src/mission-loop.js)、[`src/session-lead-runner.js`](../src/session-lead-runner.js)、[`src/mission-pack.js`](../src/mission-pack.js)）与统一执行入口（[`scripts/mission-runner.mjs`](../scripts/mission-runner.mjs)），**不内置任何特定业务域规则**。

每个 Codeck 实例可按需在数据目录 `~/.codeck/mission-packs/<pack-id>/` 下创建自己的任务包（例如研发巡检主管、运维架构主管、量化研究主管等），互不污染。

## 目录结构

```text
~/.codeck/mission-packs/<pack-id>/
├── mission.json     # 必填：声明式任务配置（角色、模型、节律、冷却、模式、硬约束等）
├── SOUL.md          # 可选：推荐的 Bot SOUL 模板（--print-soul 输出）
└── adapter.mjs      # 可选：业务域适配器（传感器、隔离沙盒、机器证据校验、清理钩子）
```

## `mission.json` 关键字段

```json
{
  "id": "ops-lead",
  "title": "日常稳定性巡检（{{date}}）",
  "source": "ops_lead",
  "directorTitle": "SRE 主管",
  "bot": "ops-lead",
  "leadSession": "ops-lead",
  "cwd": "/path/to/repo",
  "folder": "ops-reports",
  "objective": "识别跨日重复告警根因并在隔离沙盒验证最小修复方案。",
  "constraints": [
    "严禁直接修改生产配置或推送远程分支。"
  ],
  "lead": { "provider": "agy", "model": "" },
  "worker": { "provider": "agy", "model": "" },
  "critic": false,
  "maxRounds": 2,
  "escalation": "major_only",
  "timeoutSec": 900,
  "cooldownMinutes": 10,
  "blockerCooldownMinutes": 180,
  "trustMode": "supervised",
  "unchangedSilenceMaxHours": 24,
  "soulFile": "SOUL.md",
  "adapter": "./adapter.mjs",
  "adapterOptions": {},
  "modes": {
    "guard": {
      "bypassCooldown": true,
      "recordCooldown": false,
      "skipWorker": true
    }
  }
}
```

- **纯声明式模式与按需异构 Critic**：省略 `adapter` 时，引擎直接按 `objective` / `constraints` + Bot `SOUL.md` 驱动「Lead → Worker → 门禁核验（可选冷启动异构 Critic）→ 分级升级」。支持三种 Critic 触发模式：
  - `"critic": "on_survive"`（或 `{ "mode": "on_survive", "provider": "codex" }` / `--critic-mode on_survive`，**推荐**）：常规 `DIES` / `HARD_BLOCKER` / 确定性硬否决零额外审稿消耗；仅当候选通过预筛拟升级 `SURVIVES` 或 `MAJOR_DISCONFIRMATION` 时，自动启动冷启动异构 Critic 审查，打回 `REVISE` 时自动触发第 2 轮修复闭环。
  - `"critic": "codex"`（`always`）：每轮均运行冷启动异构审稿。
  - `"critic": false` / `--no-critic`（`off`）：关闭外部 Critic，仅保留确定性 `evidenceCollector` 硬否决与沙盒验证直判。
- **适配器插件契约（`adapter.mjs`）**：导出 `createMissionAdapter(ctx)`，可按需返回 `{ sensor, workerExecutor, evidenceCollector, cleanup, dedupeKey, extraMeta }`。`ctx` 自动注入 `{ packId, packDir, config, effective, adapterOptions, mode, dateKey, cwd, getProviderAdapter, sanitizeSlug, now }`，适配器无需写死 Codeck 源码路径。
- **常驻主管会话**：配置 `leadSession` 后，Lead 立题与实验收尾复盘直接在该 live 会话内以自然主管口吻完成（结构化回执走 sidecar JSON 文件，不污染对话），并自动同步进度便签。
- **白盒状态快照（`mise.json`）与内容哈希静默门控**：每次传感器运行都会把当前世界态规范化写入 `~/.codeck/missions/packs/<pack-id>/mise.json`（含 `contentHash`，忽略 `generatedAt` 及相对耗时短语；非默认 `--mode <m>` 独立写入 `mise.<m>.json`）。当相邻两次巡检的 `contentHash` 完全一致且未超过 `unchangedSilenceMaxHours`（默认 `24` 小时，`0` 表示无限静默）且无待提升/强证伪/异常告警时，引擎直接零 LLM 跳过（`outcome: 'SKIPPED'`、`mise.unchangedSkip: true`，不追加冗余 `mission-*.json` / `ledger.tsv`），仅在 `silence-state.json` 推进静默计数；传 `--force` 可强制执行。
- **跨 Pack 统一信任旋钮（Trust Dial + 单调 `ModeEpoch`）**：与 Worktree 合并队列共用 [`src/trust-mode.js`](../src/trust-mode.js) 状态机，状态持久化于 `~/.codeck/missions/packs/<pack-id>/trust-mode.json`（默认 `supervised`，可在 `mission.json` 通过 `trustMode` 指定初始值）：
  - `manual`：自动跳过非 `--force` 的定时唤醒；即使手动触发，在派发 Worker 前也会拦截并将 Lead 方案以 `mission_pack_gate` 推入 Inbox 等待人工确认（或命令行显式传 `--approve-dispatch`）。
  - `supervised`（默认）：允许定时唤醒与 Lead → Worker 隔离执行，但在派发 Worker 前会重新从磁盘读取 `trust-mode.json` 校验 `ModeEpoch`（如执行期间人工切换模式，立即触发 `STALE_EPOCH` 阻断并挂入 Inbox）；涉及合并到主仓分支仍受 Worktree 队列 Inbox 审批保护。
  - `auto`：全自动推进并允许高置信度路径自动推进，仍受确定性验证门禁与 `ModeEpoch` 保护。

## 常用命令

```bash
# 查看当前实例已安装的 Mission Packs（已收口至统一 codeck CLI）
codeck mission pack list

# 查看各 Pack 的实时 Trust Mode / ModeEpoch / mise 摘要与静默统计
codeck mission pack status

# 查看指定 Pack 最新白盒 mise.json 快照
codeck mission pack mise <pack-id>

# 在线切换 Pack 信任模式（单调递增 ModeEpoch，立即拦截运行中旧 epoch 的派发）
codeck mission pack mode <pack-id> --set manual --reason "maintenance window"
codeck mission pack mode <pack-id> --set supervised

# 只读预检（运行传感器与配置检查，零模型消耗、不写盘、不推 Inbox）
codeck mission pack run <pack-id> --dry-run

# 运行指定模式（如零 LLM 消耗的哨兵模式）
codeck mission pack run <pack-id> --mode guard

# 执行一轮完整闭环（自动排他锁 + 冷却退避）
codeck mission pack run <pack-id>

# 临时覆盖配置、信任派发门禁或静默心跳窗口
codeck mission pack run <pack-id> --force --approve-dispatch --max-silent-hours 0 --opt skipReflect=true

# 打印 Pack 附带的 SOUL.md 模板
codeck mission pack run <pack-id> --print-soul

# 查看历史任务账本
codeck mission list
codeck mission list --escalated-only
codeck mission show <mission-id>
```

> 注：底层执行脚本 `node /data/code/codeck/scripts/mission-runner.mjs --pack <pack-id>` 继续保持 100% 兼容，供已有 cron 任务无痛沿用。

## 定时调度示例（按实例配置 Cron）

```cron
*/15 * * * * PATH=/home/x/.local/bin:/usr/local/bin:/usr/bin:/bin /usr/bin/node /data/code/codeck/scripts/mission-runner.mjs --pack <pack-id> >> /var/log/codeck-mission-<pack-id>.log 2>&1
```

每个 Pack 的排他锁与冷却状态独立保存在 `~/.local/state/codeck-missions/<pack-id>/`，白盒状态快照（`mise.json`）、信任旋钮状态（`trust-mode.json`）与静默账本（`silence-state.json`）独立保存在 `~/.codeck/missions/packs/<pack-id>/`，多个实例与多个 Pack 彼此隔离且零污染业务 Git 仓库。
