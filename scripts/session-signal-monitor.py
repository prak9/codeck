#!/usr/local/bin/python
"""Periodic breakthrough & critical-signal monitor for non-invest Codeck sessions.

Monitors all live Codeck sessions outside `invest-*` (e.g., `research`, `skills`,
`report`, `invest`, `agent-*`, and any future long-running sessions) and applies
a strict pre-filter before pushing to Codeck Inbox:
  - Ignores routine Q&A, mid-flight progress updates, trivial git commits/rollbacks,
    and inconclusive intermediate stage reports.
  - Only pushes genuine breakthroughs (verified OOS/benchmark wins, major milestone
    deliverables), critical risk/production signals (PAUSED/RED gates, severe live
    loss findings), hard failures/errors, explicit human-decision blockers, or
    explicit `【突破性进展】`/`【关键信号】` tags.
  - Enforces a strict signal score floor (--min-score, default 55) and a hard
    TOP N daily cap (--daily-cap / --max-alerts, default 3; pushes 0 on quiet days).
  - First run automatically seeds existing historical turns so old history is never
    re-dumped into Inbox (use --dry-run --ignore-seen to backtest recent turns).
"""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

CST = timezone(timedelta(hours=8))
HOME = Path.home()
CODECK_BIN = HOME / '.local/bin/codeck'
CONFIG_PATH = HOME / '.config/codeck/session-signal-config.json'
STATE_DIR = HOME / '.local/state/codeck-session-signal-monitor'
STATE_PATH = STATE_DIR / 'state.json'

DEFAULT_MIN_SCORE = 55
DEFAULT_MAX_ALERTS = 3
DEFAULT_DAILY_CAP = 3
DEFAULT_SESSION_COOLDOWN_SECONDS = 2 * 3600

# Explicit self-tagging by any agent/skill guarantees immediate high-priority recognition.
EXPLICIT_SIGNAL_TAG_RE = re.compile(
    r'【\s*(?:突破性进展|关键信号|重大突破|重大风险|Inbox推送|关键告警)\s*】',
)

# High-confidence breakthrough / verified win / structural discovery indicators.
BREAKTHROUGH_STRONG_RE = re.compile(
    r'('
    r'突破性进展|重大突破|核心突破|里程碑突破|重大发现|核心发现|关键发现|结构性发现|'
    r'全量验收通过|全部通过验收|正式晋级|晋级候选|\bPROMOTE\b|\bPROMOTED\b|'
    r'全面跑赢|显著优于|大幅领先|创(?:历史|阶段)?新高|根因已(?:精准)?定位|根本原因已(?:查明|定位)|'
    r'全部阶段已完成|核心目标已达成|\bgoal\s+achieved\b|\bmilestone\s+complete\b|'
    r'(?:最终|终版).{0,16}(?:总排名|完整报告|方案已定稿|已正式发布)'
    r')',
    re.IGNORECASE,
)

# Verified positive performance / test completion markers (need quantitative evidence to clear floor).
BREAKTHROUGH_SUPPORT_RE = re.compile(
    r'('
    r'显著提升|净利\s*[+＋]\s*[\d,]+|胜率\s*(?:[6-9]\d|100)(?:\.\d+)?%|'
    r'加速\s*\d+(?:\.\d+)?\s*[x倍]|提速\s*\d+(?:\.\d+)?%|'
    r'通过全部\s*\d+\s*项|OOS\s*(?:验证|验收)通过|实盘验证通过|可(?:切入|上线)实盘|'
    r'已(?:归档|写入)\s*Notion.*(?:核验|完成)|已发布至\s*Pages'
    r')',
    re.IGNORECASE,
)

# Critical risk / production / trading anomaly indicators.
CRITICAL_RISK_RE = re.compile(
    r'('
    r'全部处于[\s*`]{0,5}PAUSED[\s*`]{0,5}|触发.{0,12}(?:熔断|风控|止损|告警)|'
    r'(?:行为健康)?门禁.{0,16}[\s*`]{0,3}\bRED\b|[\s*`]{0,3}\bRED\b.{0,12}(?:门禁|告警|失败|异常)|'
    r'最大实盘杀手|实盘(?:必亏|爆亏|大幅亏损|严重回撤|异常亏损)|全线亏损|'
    r'服务中断|数据损坏|安全漏洞|权限泄露|严重回归|致命错误|'
    r'\bcritical\s+(?:bug|error|regression|alert|failure)\b|\bcircuit\s+breaker\b|\bdrawdown\s+limit\b'
    r')',
    re.IGNORECASE,
)

# Hard blocker / high-stakes decision requiring user intervention (excludes polite offers).
BLOCKER_DECISION_RE = re.compile(
    r'('
    r'无法继续(?:执行|推进)|硬阻塞|严重阻塞|必须由你(?:确认|拍板|决定|授权)|'
    r'需要你(?:确认|拍板|决定|授权|介入)|请(?:确认|拍板|决策).{0,20}是否|'
    r'需人工介入|等待你(?:确认|授权|批准)|'
    r'\bblocked\s+on\b|\bhard\s+blocker\b|\bawaiting\s+your\s+(?:approval|decision)\b'
    r')',
    re.IGNORECASE,
)

# Quantitative verification density markers.
QUANT_TABLE_RE = re.compile(r'\|[\s:-]+\|')
QUANT_METRIC_RE = re.compile(
    r'(?:[+＋-]\s*\d[\d,]*(?:\.\d+)?%?|(?:\d+(?:\.\d+)?%)|(?:\d+(?:\.\d+)?x\b)|'
    r'\b(?:OOS|Sharpe|EV|DCF|LR|G/L|salt|alpha|PnL|bps)\b|胜率|回撤|净利|期望回报|年化)',
    re.IGNORECASE,
)

# Anti-noise patterns: conversational Q&A, intermediate progress, inconclusive reports, routine chores.
CONVERSATIONAL_PREFIX_RE = re.compile(
    r'^\s*\*{0,2}(?:是的|对的|没错|好的|可以|不能直接|先确认一下|感谢|收到|明白|没问题|当然|确实|不太建议|不建议|回答如下|简短回答)',
)

INTERMEDIATE_STAGE_RE = re.compile(
    r'('
    r'阶段汇报|中间进度|阶段性进度|接下来(?:将|准备|创建|继续|执行|推进|启动)|'
    r'已启动.{0,24}(?:基准|任务|实验|回测|运行)|稍后汇报|正在(?:运行|执行|跑|构建|等待)|'
    r'\bin\s+progress\b|\bnext\s+steps?:\b'
    r')',
    re.IGNORECASE,
)

INCONCLUSIVE_RE = re.compile(
    r'('
    r'不足以评判|尚无定论|暂不晋级|暂不建议(?:上线|切换|晋级)|'
    r'维持观望|暂不行动|无需(?:操作|采取行动)|继续.{0,20}累积|'
    r'\binconclusive\b|\bno\s+promotion\b|\bno\s+action\s+needed\b'
    r')',
    re.IGNORECASE,
)

ROUTINE_CHORE_RE = re.compile(
    r'('
    r'已(?:完成)?(?:提交|推送|合并|回滚|取消|清理|恢复|调整|修改|更新|修复)(?:至|到|并|完成)?|'
    r'已将.{0,24}(?:加固|调整|修改|迁移|清理|还原)|'
    r'单测全部通过|测试通过|已重启服务|已同步配置'
    r')',
)

SELF_MONITOR_ECHO_RE = re.compile(
    r'(?:session-signal-monitor|invest-monitor\.py|前置过滤.*TOP\s*3)',
    re.IGNORECASE,
)


def now_cst() -> datetime:
    return datetime.now(CST)


def run_codeck(args: list[str], timeout: int = 45) -> dict:
    env = os.environ.copy()
    env['PATH'] = '/usr/local/bin:/usr/bin:/bin:' + env.get('PATH', '')
    for attempt in range(2):
        proc = subprocess.run(
            [str(CODECK_BIN), *args, '--json'],
            capture_output=True, text=True, timeout=timeout, env=env,
        )
        if proc.returncode == 0:
            return json.loads(proc.stdout) if proc.stdout.strip() else {}
        msg = (proc.stderr or proc.stdout or f'exit {proc.returncode}').strip()
        if attempt == 0 and any(code in msg for code in ('HTTP 502', 'HTTP 503', 'ECONNREFUSED')):
            time.sleep(3)
            continue
        raise RuntimeError(f'codeck {" ".join(args[:3])} 失败: {msg}')
    return {}


def load_config(config_path: Path = CONFIG_PATH) -> dict:
    if config_path.exists():
        try:
            data = json.loads(config_path.read_text(encoding='utf-8'))
            if isinstance(data, dict):
                return data
        except (OSError, ValueError):
            pass
    return {}


def load_state(state_path: Path = STATE_PATH) -> dict:
    if state_path.exists():
        try:
            data = json.loads(state_path.read_text(encoding='utf-8'))
            if isinstance(data, dict):
                return data
        except (OSError, ValueError):
            pass
    return {'initialized': False, 'seen': {}, 'daily_pushed': {}, 'session_last_push': {}}


def save_state(state: dict, state_path: Path = STATE_PATH) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    cutoff = time.time() - 30 * 86400
    seen = {k: v for k, v in (state.get('seen') or {}).items() if isinstance(v, (int, float)) and v >= cutoff}
    # Keep last 14 days of daily push counts.
    recent_dates = sorted((state.get('daily_pushed') or {}).keys())[-14:]
    daily_pushed = {d: int(state['daily_pushed'][d]) for d in recent_dates if isinstance(state['daily_pushed'].get(d), int)}
    session_last = {
        k: v for k, v in (state.get('session_last_push') or {}).items()
        if isinstance(v, (int, float)) and v >= cutoff
    }
    payload = {
        'initialized': True,
        'seen': seen,
        'daily_pushed': daily_pushed,
        'session_last_push': session_last,
        'last_run_at': now_cst().isoformat(),
    }
    tmp = state_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(state_path)


def is_monitored_session(session: dict, exclude_names: set[str]) -> bool:
    name = str(session.get('name') or '').strip()
    if not name:
        return False
    low = name.lower()
    if low.startswith('invest-'):
        return False
    if low in exclude_names:
        return False
    agent = session.get('agent') or {}
    return bool(agent.get('id'))


GENERIC_HEADING_RE = re.compile(
    r'^(?:[一二三四五六七八九十\d]+[、.．]\s*)?(?:直接结论|核心结论|总体结论|总结|结论|摘要|概述|说明|背景|一页纸简报)\s*[：:]?$',
)


def extract_clean_headline(text: str, max_len: int = 48) -> str:
    for raw_line in (text or '').splitlines():
        line = re.sub(r'^[#>*\-\s]+', '', raw_line).strip()
        line = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', line)
        line = re.sub(r'[*`]+', '', line).strip()
        line = re.sub(r'^(?:直接)?结论[：:]\s*', '', line).strip()
        if not line or line.startswith('---') or line.startswith('|'):
            continue
        if len(line) < 6 or GENERIC_HEADING_RE.match(line):
            continue
        if len(line) <= max_len:
            return line
        chunk = line[:max_len]
        cut = max(chunk.rfind(ch) for ch in ('。', '；', '？', '！', '——', '，', '：'))
        if cut >= int(max_len * 0.4):
            return chunk[:cut].rstrip('，：；、 -') + '…'
        return chunk.rstrip('，：；、 -') + '…'
    cleaned = re.sub(r'\s+', ' ', text or '').strip()
    return cleaned[:max_len] + ('…' if len(cleaned) > max_len else '')


def extract_clean_digest(text: str, max_len: int = 420) -> str:
    kept = []
    for raw_line in (text or '').splitlines():
        s = raw_line.strip()
        if not s or s.startswith('|') or s.startswith('```') or set(s) <= {'-', '=', '*', '_'}:
            continue
        s = re.sub(r'\[([^\]]+)\]\([^)]+\)', r'\1', s)
        s = re.sub(r'^#+\s*', '', s)
        s = re.sub(r'[*`]+', '', s).strip()
        if s:
            kept.append(s)
        if sum(len(x) for x in kept) >= max_len + 80:
            break
    joined = '\n'.join(kept).strip()
    if len(joined) > max_len:
        return joined[:max_len - 1].rstrip() + '…'
    return joined


def score_session_message(
    text: str,
    *,
    is_error: bool = False,
    error_text: str = '',
    is_midflight_working: bool = False,
) -> tuple[int, str, list[str]]:
    """Score a completed session turn/message for breakthrough or critical signal strength.

    Returns `(score, signal_type, reasons)` where `signal_type` is one of:
    `'异常失败'`, `'关键风险'`, `'突破进展'`, `'关键阻塞'`, `'显式信号'`, or `'常规动态'`.
    """
    if is_error:
        return (72, '异常失败', [f'执行失败+72 ({(error_text or "turn error")[:40]})'])

    raw = (text or '').strip()
    if not raw:
        return (0, '常规动态', [])

    if is_midflight_working and not EXPLICIT_SIGNAL_TAG_RE.search(raw) and not CRITICAL_RISK_RE.search(raw):
        return (0, '常规动态', ['会话仍在执行中间步骤'])

    # Ignore meta-discussion about the monitor scripts themselves unless explicitly tagged.
    if SELF_MONITOR_ECHO_RE.search(raw[:400]) and not EXPLICIT_SIGNAL_TAG_RE.search(raw):
        return (0, '常规动态', ['监控脚本自身讨论'])

    reasons: list[str] = []
    score = 0
    signal_type = '常规动态'

    has_explicit_tag = bool(EXPLICIT_SIGNAL_TAG_RE.search(raw))
    has_breakthrough = bool(BREAKTHROUGH_STRONG_RE.search(raw))
    has_support = bool(BREAKTHROUGH_SUPPORT_RE.search(raw))
    has_risk = bool(CRITICAL_RISK_RE.search(raw))
    has_blocker = bool(BLOCKER_DECISION_RE.search(raw))

    if has_explicit_tag:
        score += 65
        signal_type = '显式信号'
        reasons.append('显式关键标记+65')

    if has_risk:
        score += 45
        if signal_type == '常规动态':
            signal_type = '关键风险'
        reasons.append('关键风险/异常+45')

    if has_breakthrough:
        score += 42
        if signal_type == '常规动态':
            signal_type = '突破进展'
        reasons.append('突破/重大成果+42')
    elif has_support:
        score += 24
        if signal_type == '常规动态':
            signal_type = '突破进展'
        reasons.append('阶段正向进展+24')

    if has_blocker:
        score += 45
        if signal_type == '常规动态':
            signal_type = '关键阻塞'
        reasons.append('关键决策/阻塞+45')

    # Quantitative verification density (only boosts when there's an actual signal axis).
    has_table = bool(QUANT_TABLE_RE.search(raw))
    metric_hits = len(QUANT_METRIC_RE.findall(raw[:3000]))
    if (has_table or metric_hits >= 4) and (has_breakthrough or has_support or has_risk or has_explicit_tag):
        quant_pts = 15 if (has_table or metric_hits >= 6) else 10
        score += quant_pts
        reasons.append(f'量化实证+{quant_pts}')

    # Anti-noise penalties (never penalize explicit self-tag).
    if not has_explicit_tag:
        if len(raw) < 180 and not has_blocker and not has_risk:
            score -= 30
            reasons.append('过短消息-30')

        if CONVERSATIONAL_PREFIX_RE.search(raw):
            score -= 35
            reasons.append('对话问答-35')

        if INTERMEDIATE_STAGE_RE.search(raw[:400]) and not has_risk and not has_blocker:
            score -= 25
            reasons.append('中间阶段汇报-25')

        if INCONCLUSIVE_RE.search(raw) and not has_risk and not has_blocker:
            score -= 25
            reasons.append('结论待定/观望-25')

        if ROUTINE_CHORE_RE.search(raw[:220]) and not has_breakthrough and not has_risk and not has_blocker:
            score -= 25
            reasons.append('常规提交/维护-25')

    final_score = max(0, min(100, score))
    if final_score < DEFAULT_MIN_SCORE and signal_type != '常规动态' and not has_explicit_tag:
        # Preserve original type for transparent logging even if filtered out.
        pass
    return (final_score, signal_type, reasons)


def collect_session_candidates(
    session: dict,
    thread: dict,
    seen: set[str],
    lookback_turns: int = 2,
) -> tuple[list[dict], list[str]]:
    """Inspect latest completed messages & errors in a session.

    Returns `(candidates, all_keys)` where `all_keys` covers every inspected message/turn key
    (used for first-run bootstrap seeding so old history is never re-pushed).
    """
    sname = session['name']
    state_label = str(session.get('executionState') or '')
    is_working = state_label == 'working' or bool(session.get('hasRunningProcess') and state_label != 'background')
    turns = (thread or {}).get('turns') or []
    if not turns:
        return ([], [])

    recent_turns = turns[-max(1, lookback_turns):]
    candidates: list[dict] = []
    all_keys: list[str] = []

    for t_offset, turn in enumerate(recent_turns):
        is_latest_turn = (t_offset == len(recent_turns) - 1)
        turn_id = str(turn.get('id') or f'idx-{len(turns) - len(recent_turns) + t_offset}')
        turn_status = str(turn.get('status') or '')
        turn_err = str(turn.get('error') or '').strip()

        # 1. Hard turn failure / error
        if turn_err or turn_status in ('failed', 'errored'):
            ekey = f'err:{sname}:{turn_id}'
            all_keys.append(ekey)
            if ekey not in seen:
                score, stype, reasons = score_session_message('', is_error=True, error_text=turn_err or turn_status)
                candidates.append({
                    'key': ekey,
                    'session': sname,
                    'provider': (session.get('agent') or {}).get('kind') or 'agent',
                    'turn_id': turn_id,
                    'signal_score': score,
                    'signal_type': stype,
                    'score_reasons': reasons,
                    'headline': f'会话执行异常：{turn_err[:60] or turn_status}',
                    'digest': f'会话 {sname} 轮次 {turn_id} 出现执行错误（status={turn_status or "error"}）：{turn_err or "请打开会话排查现场"}',
                })

        # 2. Completed agent messages
        agent_msgs = [
            i.get('text', '').strip()
            for i in (turn.get('items') or [])
            if i.get('type') == 'agentMessage' and isinstance(i.get('text'), str) and i.get('text').strip()
        ]
        for m_idx, msg_text in enumerate(agent_msgs):
            is_last_msg_in_turn = (m_idx == len(agent_msgs) - 1)
            # If the session is currently mid-flight working on the final message of the latest turn,
            # do not mark it seen yet — wait until it completes or a subsequent message arrives.
            midflight = bool(is_latest_turn and is_last_msg_in_turn and is_working)
            if midflight:
                continue

            digest_hash = hashlib.sha256(msg_text[:600].encode('utf-8', errors='ignore')).hexdigest()[:16]
            mkey = f'msg:{sname}:{turn_id}:{m_idx}:{digest_hash}'
            all_keys.append(mkey)
            if mkey in seen:
                continue

            score, stype, reasons = score_session_message(msg_text, is_midflight_working=False)
            candidates.append({
                'key': mkey,
                'session': sname,
                'provider': (session.get('agent') or {}).get('kind') or 'agent',
                'turn_id': turn_id,
                'signal_score': score,
                'signal_type': stype,
                'score_reasons': reasons,
                'headline': extract_clean_headline(msg_text),
                'digest': extract_clean_digest(msg_text),
            })

    return (candidates, all_keys)


def select_top_session_signals(
    candidates: list[dict],
    *,
    max_alerts: int = DEFAULT_MAX_ALERTS,
    min_score: int = DEFAULT_MIN_SCORE,
    daily_remaining: int = DEFAULT_DAILY_CAP,
    session_last_push: dict[str, float] | None = None,
    now_ts: float | None = None,
    cooldown_seconds: int = DEFAULT_SESSION_COOLDOWN_SECONDS,
) -> tuple[list[dict], list[dict], list[dict]]:
    """Pre-filter candidates by score floor, per-session cooldown, and TOP N / daily cap."""
    now_val = time.time() if now_ts is None else now_ts
    last_push_map = session_last_push or {}

    # Keep at most the single strongest qualifying signal per session in a given scan cycle.
    best_per_session: dict[str, dict] = {}
    filtered_below: list[dict] = []
    cooldown_skipped: list[dict] = []

    for c in candidates:
        sc = c.get('signal_score', 0)
        if sc < min_score:
            if sc > 0:
                filtered_below.append(c)
            continue
        last_ts = last_push_map.get(c['session'], 0.0)
        is_urgent = c.get('signal_type') in ('异常失败', '显式信号')
        if not is_urgent and cooldown_seconds > 0 and (now_val - last_ts) < cooldown_seconds:
            cooldown_skipped.append(c)
            continue
        prev = best_per_session.get(c['session'])
        if not prev or sc > prev.get('signal_score', 0):
            best_per_session[c['session']] = c

    qualified = sorted(
        best_per_session.values(),
        key=lambda x: (x.get('signal_score', 0), 1 if x.get('signal_type') in ('异常失败', '关键风险') else 0),
        reverse=True,
    )
    cap = max(0, min(max_alerts, daily_remaining))
    selected = qualified[:cap]
    cut_by_cap = qualified[cap:] + cooldown_skipped
    filtered_below.sort(key=lambda x: x.get('signal_score', 0), reverse=True)

    for idx, item in enumerate(selected, start=1):
        item['rank'] = idx
        item['selected_total'] = len(selected)
    return (selected, cut_by_cap, filtered_below)


def push_signal_to_inbox(item: dict, today_str: str) -> str:
    sname = item['session']
    stype = item['signal_type']
    headline = item['headline']
    title = f'{sname} · {stype}：{headline}'
    breakdown = ' / '.join(item.get('score_reasons') or [])
    summary = (
        f'{item["digest"]}\n\n'
        f'【信号判定】{stype} · 前置信号分 {item["signal_score"]}（{breakdown}）'
    )[:3800]
    evidence = f'会话 {sname} · 轮次 {item["turn_id"]}'
    dedupe = f'session-signal:{item["key"]}'

    saved = run_codeck([
        'inbox', 'propose', title[:250],
        '--kind', 'finding',
        '--source', 'session_signal',
        '--source-session', sname,
        '--summary', summary,
        '--evidence', evidence,
        '--dedupe-key', dedupe,
    ], timeout=30)
    return str(saved.get('id') or '')


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass

    parser = argparse.ArgumentParser(description='Breakthrough & critical-signal monitor for non-invest Codeck sessions')
    parser.add_argument('--dry-run', action='store_true', help='Scan and pre-filter only; do not push Inbox or mutate state')
    parser.add_argument('--ignore-seen', action='store_true', help='Ignore seen keys and cooldown (useful with --dry-run)')
    parser.add_argument('--bootstrap', action='store_true', help='Seed all current session messages as seen without pushing')
    parser.add_argument('--session', default='', help='Filter to a single non-invest session name')
    parser.add_argument('--lookback-turns', type=int, default=2, help='Recent turns per session to inspect (default: 2)')
    parser.add_argument('--max-alerts', type=int, default=DEFAULT_MAX_ALERTS, help=f'Max TOP N pushes per run (default: {DEFAULT_MAX_ALERTS})')
    parser.add_argument('--daily-cap', type=int, default=DEFAULT_DAILY_CAP, help=f'Max total pushes per day across all other sessions (default: {DEFAULT_DAILY_CAP})')
    parser.add_argument('--min-score', type=int, default=DEFAULT_MIN_SCORE, help=f'Pre-filter minimum signal score (default: {DEFAULT_MIN_SCORE})')
    args = parser.parse_args(argv)

    STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock_file = STATE_DIR / 'monitor.lock'
    with lock_file.open('a') as lf:
        try:
            fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f'[{now_cst().isoformat()}] session-signal-monitor already running, skip')
            return 0

        today_str = now_cst().strftime('%Y-%m-%d')
        cfg = load_config()
        exclude_names = {str(x).strip().lower() for x in (cfg.get('exclude_sessions') or []) if str(x).strip()}
        state = load_state()
        is_first_run = not bool(state.get('initialized'))
        seen_keys = set() if args.ignore_seen else set((state.get('seen') or {}).keys())

        live_sessions = (run_codeck(['session', 'list'], timeout=30).get('sessions') or [])
        targets = [s for s in sorted(live_sessions, key=lambda x: x['name'].lower()) if is_monitored_session(s, exclude_names)]
        if args.session:
            targets = [s for s in targets if s['name'].lower() == args.session.lower()]
        if not targets:
            print(f'[{today_str}] 未找到可监控的非 invest-* 会话')
            return 0

        all_candidates: list[dict] = []
        all_inspected_keys: list[str] = []
        for s in targets:
            try:
                read_res = run_codeck(['session', 'read', s['name']], timeout=25)
                cands, keys = collect_session_candidates(
                    s, read_res.get('thread') or {}, seen_keys, lookback_turns=args.lookback_turns,
                )
                all_candidates.extend(cands)
                all_inspected_keys.extend(keys)
            except Exception as err:
                print(f'  [WARN ] 读取会话 {s["name"]} 失败: {err}', file=sys.stderr)

        now_ts = time.time()
        if (args.bootstrap or is_first_run) and not args.dry_run and not args.ignore_seen:
            for k in all_inspected_keys:
                state.setdefault('seen', {})[k] = now_ts
            save_state(state)
            print(
                f'[{now_cst().strftime("%Y-%m-%d %H:%M:%S CST")}] 首次初始化基线完成：'
                f'已扫描 {len(targets)} 个会话，标记 {len(all_inspected_keys)} 条历史消息为已读（后续仅推送新增突破/关键信号）'
            )
            return 0

        daily_used = 0 if args.ignore_seen else int((state.get('daily_pushed') or {}).get(today_str, 0))
        daily_remaining = max(0, args.daily_cap - daily_used)
        selected, cut_by_cap, filtered_below = select_top_session_signals(
            all_candidates,
            max_alerts=args.max_alerts,
            min_score=args.min_score,
            daily_remaining=daily_remaining,
            session_last_push={} if args.ignore_seen else (state.get('session_last_push') or {}),
            now_ts=now_ts,
        )

        print(
            f'[{now_cst().strftime("%Y-%m-%d %H:%M:%S CST")}] 非投研会话扫描完成：{len(targets)} 个会话 | '
            f'新增完成消息 {len(all_candidates)} 条 | 达标(≥{args.min_score}分) {len(selected) + len(cut_by_cap)} 条 | '
            f'选中推送 TOP {len(selected)}/{min(args.max_alerts, daily_remaining)}（今日已推 {daily_used}/{args.daily_cap}）'
        )
        if selected:
            print('  --- 前置过滤入选推送 (突破/关键信号) ---')
            for it in selected:
                print(
                    f'  [TOP {it["rank"]}] {it["session"]:<15} score={it["signal_score"]:<3} [{it["signal_type"]}] '
                    f'| {it["headline"]} | {", ".join(it["score_reasons"])}'
                )
        if cut_by_cap:
            print('  --- 达标但受限流/冷却未推 ---')
            for it in cut_by_cap:
                print(
                    f'  [CUT  ] {it["session"]:<15} score={it["signal_score"]:<3} [{it["signal_type"]}] '
                    f'| {it["headline"]} | {", ".join(it["score_reasons"])}'
                )
        if filtered_below:
            print(f'  --- 低于信号阈值 (<{args.min_score}分，已过滤) ---')
            for it in filtered_below[:8]:
                print(
                    f'  [FILT ] {it["session"]:<15} score={it["signal_score"]:<3} [{it["signal_type"]}] '
                    f'| {it["headline"]} | {", ".join(it["score_reasons"])}'
                )

        if args.dry_run:
            return 0

        pushed = 0
        for item in selected:
            try:
                prop_id = push_signal_to_inbox(item, today_str)
                state.setdefault('seen', {})[item['key']] = now_ts
                state.setdefault('session_last_push', {})[item['session']] = now_ts
                pushed += 1
                print(f'  -> 已推送 {item["session"]} ({item["signal_type"]}): score={item["signal_score"]}, inbox={prop_id}')
            except Exception as err:
                print(f'  -> 推送失败 {item["session"]}: {err}', file=sys.stderr)

        # Mark inspected low-signal / non-selected messages as seen so routine turns aren't re-evaluated forever.
        selected_keys = {it['key'] for it in selected}
        for k in all_inspected_keys:
            if k not in selected_keys:
                state.setdefault('seen', {})[k] = now_ts

        if pushed:
            state.setdefault('daily_pushed', {})[today_str] = daily_used + pushed
        save_state(state)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
