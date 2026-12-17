import importlib.util
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    'session_signal_monitor',
    Path(__file__).resolve().parent.parent / 'scripts/session-signal-monitor.py',
)
mod = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(mod)


def test_routine_chat_commits_and_intermediate_reports_filtered_out():
    qa = '是的，你说得完全对——df_lo = 0.35 本身也是经验值（来自历史消融的平台区，并非纯公理推导出来的常数）。'
    score_qa, _, _ = mod.score_session_message(qa)
    assert score_qa < mod.DEFAULT_MIN_SCORE

    midflight = '已完成全部 8 个时段共约 5.2 万字的全文中文逐句对谈译稿；接下来创建 Notion Insight 子页面分块写入全文。'
    score_mid, _, _ = mod.score_session_message(midflight)
    assert score_mid < mod.DEFAULT_MIN_SCORE

    stage_inconclusive = (
        '### 阶段汇报：16 品种日夜盘 4 日完整对照完成，已启动 NODE-005 Part B 并行加速基准\n'
        '| 维度 | T2 | T3 |\n|---|---:|---:|\n| Core-6 | +10,620 | +8,259 |\n'
        '评估结论：4 天单周顺势波动不足以评判长期优劣，继续通过影子盘累积 >=3 周。'
    )
    score_stage, _, _ = mod.score_session_message(stage_inconclusive)
    assert score_stage < mod.DEFAULT_MIN_SCORE

    chore = '已完成两笔聚焦提交并推送到 origin/main，单测全部通过，已重启服务并同步配置。'
    score_chore, _, _ = mod.score_session_message(chore)
    assert score_chore < mod.DEFAULT_MIN_SCORE

    ops_policy = (
        '已将定时监控（mihomo-monitor.py）加固为抗抖动、非必要不切换策略：'
        '首次检测失败后间隔 8 秒复测，必须连续 2 个周期持续失败才会切换。'
    )
    score_ops, _, _ = mod.score_session_message(ops_policy)
    assert score_ops < mod.DEFAULT_MIN_SCORE


def test_real_breakthrough_risk_and_failure_signals_pass():
    oos_breakthrough = (
        '### NODE-006 全量 19 周 OOS 验收结果：正式晋级（PROMOTE）\n'
        '| 维度 | T2 | NODE-006 | Delta |\n|---|---:|---:|---:|\n'
        '| Core-6 净利 | +12,400 | +18,920 | +6,520 (5/5 salt 全胜，胜率 72.4%) |\n'
        '全量验收通过，核心突破显著优于基线，已满足切入实盘标准。'
    )
    score_bt, stype_bt, _ = mod.score_session_message(oos_breakthrough)
    assert score_bt >= mod.DEFAULT_MIN_SCORE
    assert stype_bt == '突破进展'

    paused_risk = (
        '### 一、直接结论\n'
        '本周日盘强（L/PP 日盘 4/4 全胜，+3,516 元），夜盘普遍弱且失血，'
        '52 天滚动 cell_gate 中活跃常规夜盘品种（p/eb/pp/l/pg）全部处于 **`PAUSED`**。\n'
        '| 品种 | 净利 | 胜率 |\n|---|---:|---:|\n| p | -1,270 | 28.6% |'
    )
    score_risk, stype_risk, _ = mod.score_session_message(paused_risk)
    assert score_risk >= mod.DEFAULT_MIN_SCORE
    assert stype_risk == '关键风险'

    score_err, stype_err, _ = mod.score_session_message('', is_error=True, error_text='OOM killed')
    assert score_err >= mod.DEFAULT_MIN_SCORE
    assert stype_err == '异常失败'

    tagged = '【突破性进展】单日实盘模型切换验证完成，回撤降低 38%。'
    score_tag, stype_tag, _ = mod.score_session_message(tagged)
    assert score_tag >= mod.DEFAULT_MIN_SCORE
    assert stype_tag == '显式信号'


def test_session_filtering_excludes_invest_prefix_and_enforces_top_and_daily_cap():
    assert mod.is_monitored_session({'name': 'invest-nvda', 'agent': {'id': '1'}}, set()) is False
    assert mod.is_monitored_session({'name': 'invest', 'agent': {'id': '2'}}, set()) is True
    assert mod.is_monitored_session({'name': 'research', 'agent': {'id': '3'}}, set()) is True
    assert mod.is_monitored_session({'name': 'empty-shell', 'agent': {}}, set()) is False

    cands = [
        {'key': 'k1', 'session': 'research', 'signal_score': 82, 'signal_type': '突破进展', 'headline': 'h1'},
        {'key': 'k2', 'session': 'research', 'signal_score': 61, 'signal_type': '关键风险', 'headline': 'h2'},
        {'key': 'k3', 'session': 'report', 'signal_score': 64, 'signal_type': '关键风险', 'headline': 'h3'},
        {'key': 'k4', 'session': 'skills', 'signal_score': 58, 'signal_type': '突破进展', 'headline': 'h4'},
        {'key': 'k5', 'session': 'invest', 'signal_score': 57, 'signal_type': '突破进展', 'headline': 'h5'},
        {'key': 'k6', 'session': 'agent-0741', 'signal_score': 30, 'signal_type': '常规动态', 'headline': 'h6'},
    ]
    # Per-session dedupe keeps only best per session (research=82), and daily_remaining=2 caps at TOP 2.
    selected, cut, below = mod.select_top_session_signals(
        cands, max_alerts=3, min_score=55, daily_remaining=2, now_ts=10_000.0,
    )
    assert [x['session'] for x in selected] == ['research', 'report']
    assert [x['rank'] for x in selected] == [1, 2]
    assert [x['session'] for x in cut] == ['skills', 'invest']
    assert [x['session'] for x in below] == ['agent-0741']

    # Cooldown suppresses non-urgent repeat within 2h, but urgent errors bypass cooldown.
    sel_cd, cut_cd, _ = mod.select_top_session_signals(
        [
            {'key': 'c1', 'session': 'research', 'signal_score': 70, 'signal_type': '突破进展', 'headline': 'h'},
            {'key': 'c2', 'session': 'report', 'signal_score': 72, 'signal_type': '异常失败', 'headline': 'err'},
        ],
        max_alerts=3, min_score=55, daily_remaining=3,
        session_last_push={'research': 9_500.0, 'report': 9_500.0},
        now_ts=10_000.0,
        cooldown_seconds=7200,
    )
    assert [x['session'] for x in sel_cd] == ['report']
    assert [x['session'] for x in cut_cd] == ['research']
