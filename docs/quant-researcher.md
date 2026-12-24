# 每日自主量化研究员（Quant Researcher · Mission Loop）

基于 Codeck 通用分层编排引擎 [`src/mission-loop.js`](../src/mission-loop.js) 与 `/home/x/py` 既有量化底座（`RESEARCH.md`、`scripts/research`、`scripts/research_sandbox.sh`），实现 **「传感器 → 主管立题（Lead）→ 物理沙盒实验（Worker）↔ 冷启动异构盲审（Critic）→ 分级升级（Inbox + Pages）」** 的每日无人值守策略探索闭环。

## 核心架构

1. **Bot 组织层级（通用能力）**
   - `workstation_bots` 支持 `role`（`lead | worker | critic`）、`parentBotId`（汇报线，带防环校验）与 `missionConfig`（JSON 职责配置）。
   - 查看组织：`codeck bot org <Bot名>` 或 `GET /api/workstation/bots/:id/org`；全局收敛视图：`GET /api/workstation/control-plane`。
2. **通用 Mission Loop 引擎（`src/mission-loop.js`）**
   - **异构 Critic 强制校验**：默认强制 `criticProvider !== workerProvider`，严禁静默降级或同源背书。
   - **冷启动零泄漏**：Critic 仅看到客观红线、必检清单、真实 `git diff` / `sandbox_guard` 校验与磁盘核验后的产物，看不到 Builder 内部推理链。
   - **内部自动打回**：Critic 判 `REVISE` 时自动打回 Worker 修订（默认最多 2 轮），全程不打扰人类。
   - **确定性硬否决（Hard Veto）**：若 `exp/sandbox_guard.py` 检测到受保护控制面被触碰，或宣称 `SURVIVES` 但磁盘产物缺失，确定性代码直接否决并覆盖 LLM 误判。
   - **分级升级策略（默认 `major_only`）**：
     - `DIES` / `SKIPPED` / `DEFERRED` → **静默写入 `~/.codeck/missions/ledger.tsv` 并自动清理临时 worktree，0 Inbox 打扰**。
     - `SURVIVES` / `MAJOR_DISCONFIRMATION` / `CRITIC_DISAGREE` / `HARD_BLOCKER` → **保留沙盒现场 + 发布只读 Codeck Page（`quant-research` 目录）+ 推送 1 张高密度 Inbox 拍板卡**。

## 常用命令

```bash
# 1. 只读预检：运行真实 /home/x/py 传感器 + 墓志铭 + 前瞻盲盒检查（零 LLM 消耗、零写盘）
node /data/code/codeck/scripts/quant-researcher.mjs --dry-run

# 2. 仅做前瞻盲盒轨（forward_shadow）晋级/重大反证哨兵核查（零 LLM 消耗）
node /data/code/codeck/scripts/quant-researcher.mjs --check-forward-only

# 3. 执行一轮完整每日探索（默认 Lead=agy / Worker=agy / Cold-Start Critic=codex，最多 2 轮内部打回）
node /data/code/codeck/scripts/quant-researcher.mjs --lead agy --worker agy --critic codex --max-rounds 2

# 4. 打印量化研究员推荐白盒 SOUL.md 模板
node /data/code/codeck/scripts/quant-researcher.mjs --print-soul

# 5. 查看历史自主探索账本（需 Codeck 服务加载最新代码）
codeck mission list
codeck mission list --escalated-only
codeck mission show <mission-id>
```

## 7×24 全天候连续探索 Cron 配置（不分工作日）

- **每 15 分钟自动巡检接力（7×24）**：由 `runner.lock` 排他锁保证严格单实例运行（前序实验仍在跑时自动跳过不堆积）；常规一轮结束后冷却 10 分钟自动开下一题；若遇 `HARD_BLOCKER` / `SKIPPED` 则自动退避 180 分钟防空转，并按 `日期 + 终态 + 选题` 去重避免重复轰炸 Inbox。
- **每日 16:45（不分工作日）**：运行 `--check-forward-only` 零 LLM 消耗刷新前瞻盲盒台账与红灯/晋级哨兵。

```cron
45 16 * * * PATH=/home/x/.local/bin:/usr/local/bin:/usr/bin:/bin HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 /usr/bin/node /data/code/codeck/scripts/quant-researcher.mjs --check-forward-only --bot quant-lead >> /data/logs/quant_forward_guard.log 2>&1 # codeck-quant-forward-guard
*/15 * * * * PATH=/home/x/.local/bin:/usr/local/bin:/usr/bin:/bin HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 /usr/bin/node /data/code/codeck/scripts/quant-researcher.mjs --lead agy --worker agy --critic codex --critic-model gpt-6-luna --max-rounds 2 --cooldown-minutes 10 --blocker-cooldown-minutes 180 --bot quant-lead --lead-session quant-lead >> /data/logs/quant_researcher.log 2>&1 # codeck-quant-researcher
```
