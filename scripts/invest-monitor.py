#!/usr/local/bin/python
"""Daily 06:00 investment monitor for Codeck `invest-*` sessions.

1. Dynamically discovers all live `invest-*` sessions via `codeck session list --json`
   and merges them with `~/.config/codeck/invest-watchlist.json`.
2. Screens each company over the last ~28h across primary sources:
   - Official SEC EDGAR filings (with 8-K item materiality tiering & 6-K body inspection)
   - Official HKEX announcements via Eastmoney API (filtering routine boilerplate)
   - Yahoo Finance benchmark-adjusted price & volume shocks (stripping sector beta)
   - Yahoo Finance Headline RSS with source-domain tiering & clickbait/weak-event filters
3. Applies a strict pre-filter (signal score >= --min-score, default 45) and caps
   dispatch + Inbox push at the highest-signal TOP N (--max-alerts, default 3; 0–3 pushed).
4. For each selected TOP N company:
   - Sends a focused `$invest` monitoring prompt to its corresponding `invest-*` AGY session
   - Waits for the session's concise incremental analysis (up to --wait-seconds)
   - Pushes one structured `invest_monitor` card to Codeck Inbox linked to the session
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import fcntl
import hashlib
import html
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlparse
import xml.etree.ElementTree as ET

import requests

CST = timezone(timedelta(hours=8))
HOME = Path.home()
CODECK_BIN = HOME / '.local/bin/codeck'
WATCHLIST_PATH = HOME / '.config/codeck/invest-watchlist.json'
STATE_DIR = HOME / '.local/state/codeck-invest-monitor'
STATE_PATH = STATE_DIR / 'state.json'
SEC_TICKERS_CACHE = STATE_DIR / 'sec_tickers.json'
DEFAULT_PROXY = os.environ.get('CODECK_INVEST_PROXY', 'http://127.0.0.1:7890')

SEC_HEADERS = {'User-Agent': 'CodeckInvestMonitor/1.0 (personal-research@codeck.local)'}
WEB_HEADERS = {'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'}

MATERIAL_SEC_FORMS = {
    '10-K', '10-K/A', '10-Q', '10-Q/A', '20-F', '20-F/A',
    '8-K', '8-K/A', '6-K', '6-K/A',
    'S-1', 'S-3', 'F-1', 'F-3', '424B2', '424B3', '424B4', '424B5',
    'SC 13D', 'SC 13D/A', 'SC 13E3', 'SC TO-T', 'DEF 14A', 'DEFM14A',
}

HIGH_SIGNAL_SEC_FORMS = {
    '10-K', '10-K/A', '10-Q', '10-Q/A', '20-F', '20-F/A',
    'S-1', 'S-3', 'F-1', 'F-3', '424B2', '424B3', '424B4', '424B5',
    'SC 13D', 'SC 13D/A', 'SC 13E3', 'SC TO-T', 'DEFM14A',
}

# Substantive Form 8-K item numbers (M&A/material contracts, earnings, cyber, impairments, CEO/CFO, restatement).
HIGH_SIGNAL_8K_ITEMS = {
    '1.01', '1.02', '1.03', '1.05',
    '2.01', '2.02', '2.05', '2.06',
    '3.01', '4.01', '4.02', '5.01', '5.02',
}

SEC_6K_NOISE_RE = re.compile(
    r'('
    r'response to disclosure inquiry|no matters have been determined|no decision has been made|'
    r'election of directors|directors?.{0,35}remain unchanged|'
    r'next day disclosure return|monthly return of equity issuer|'
    r'grant of (?:restricted )?(?:share|stock|option)|'
    r'notice of (?:annual|extraordinary) general meeting|proxy statement|record date|'
    r'change in (?:share capital|authorized share)|list of directors and their role'
    r')',
    re.IGNORECASE,
)

SEC_6K_HIGH_RE = re.compile(
    r'('
    r'financial results|quarterly results|earnings release|fiscal year \d{4} results|monthly revenue|'
    r'guidance|outlook|profit warning|'
    r'acquisition|merger|takeover|buyout|spin-?off|divest|'
    r'special dividend|share repurchase|buyback program|convertible (?:senior )?notes?|offering of|'
    r'semiconductor fab|investment plan|capital expenditure|\$[\d.]+\s*billion|'
    r'antitrust|tariff|investigation|regulatory|lawsuit|settlement|'
    r'(?:resignation|departure|termination|appointment)\s+of\s+(?:the\s+)?(?:chief\s+executive|chief\s+financial|ceo|cfo)'
    r')',
    re.IGNORECASE,
)

HK_NOISE_PATTERNS = (
    '翌日披露报表',
    '月报表',
    '证券变动月报表',
    '委任代表表格',
    '代表委任表格',
    '通知信函',
    '申请表格',
    '回条',
    '仅供识别',
    '董事会提名及公司治理委员会章程',
    '审核委员会职权范围',
    '薪酬委员会职权范围',
    '名单与其角色和职能',
)

HK_HIGH_KEYWORDS = (
    '业绩', '盈利', '盈喜', '盈警', '盈利警告', '正面盈利预告', '财报',
    '中期业绩', '年度业绩', '季度业绩', '收购', '出售', '分拆', '合并',
    '私有化', '特别股息', '停牌', '复牌', '短暂停牌', '内幕消息',
    '配售', '供股', '重大', '处罚', '辞任', '委任首席', '行政总裁', '董事长',
)

HK_MATERIAL_KEYWORDS = HK_HIGH_KEYWORDS + (
    '中期报告', '年度报告', '季度', '回购', '注销', '增持', '减持',
    '派息', '股息', '监管', '诉讼', '仲裁', '指引', '资本开支',
    '战略合作', '关联交易', '须予披露',
)

PRIMARY_NEWS_DOMAINS = (
    'reuters.com', 'bloomberg.com', 'wsj.com', 'ft.com', 'cnbc.com',
    'barrons.com', 'apnews.com', 'prnewswire.com', 'businesswire.com',
    'globenewswire.com', 'accesswire.com', 'sec.gov', 'hkexnews.hk',
    'finance.yahoo.com',
)

SECONDARY_NEWS_DOMAINS = (
    'trefis.com', 'tikr.com', 'fool.com', '247wallst.com', 'marketbeat.com',
    'zacks.com', 'benzinga.com', 'investorplace.com', 'simplywall.st',
    'insidermonkey.com', 'tipranks.com', 'gurufocus.com', 'stocknews.com',
    'barchart.com', 'thestreet.com', 'stocktwits.com', 'seekingalpha.com',
    'finbold.com', 'smartasset.com', 'gobankingrates.com', 'coincentral.com',
)

DEFAULT_MAX_ALERTS = 3
DEFAULT_MIN_SCORE = 45

NEWS_CATEGORY_WEIGHTS = {
    '临床/FDA': 48,
    '业绩/指引': 46,
    '资本/并购/管理层': 45,
    '监管/政策/诉讼': 38,
    '重大业务/供应链/评级': 30,
}

CLICKBAIT_RE = re.compile(
    r'('
    r'\bwhy\b.{0,45}\bis a buy\b|'
    r'\bis\b.{0,30}\ba (?:buy|sell|hold)\b|'
    r'\breasons? to (?:buy|sell|avoid|own)\b|'
    r'\bstocks? to (?:buy|watch|own|avoid)\b|'
    r'\bstock looks (?:undervalued|overvalued|rich|cheap|expensive|attractive)\b|'
    r'\bmarket (?:forecast|report|size) to grow\b|\bother key players\b|'
    r'\ba \d+-year-old who bought\b|\bhere[\'’]s what[\'’]s left\b|'
    r'\bper an investor post\b|\bso why own\b|\bretail investors shrug\b|'
    r'\bwants to be a major player\b|\bis optimistic\b|\bhave to deliver\b|'
    r'\bin focus:\b|\bstock market today\b|\binvestor alert:\b|'
    r'\bprice prediction\b|\bwhere will .{0,30} be in\b|'
    r'\bshould you (?:buy|invest|sell)\b|'
    r'\bmillionaire\b|\bif you invested\b|\bwall street analysts? think\b|'
    r'\bmy top\b|\bbest .{0,20} stocks?\b|\btop \d+ .{0,20} stocks?\b|'
    r'\bmotley fool\b|\bzacks\b|\b24/7 wall st\b|\binvestorplace\b|'
    r'\btipranks\b|\bmarketbeat\b|\bgurufocus\b|\bsimply wall st\b|'
    r'\binsider monkey\b|\bstocknews\b|\bseeking alpha\b|\bben[z]inga\b|'
    r'\bquant rating\b|\bdividend stock\b|\bpenny stock\b|'
    r'\bwhat makes .{0,30} a (?:good|great|strong)\b'
    r')',
    re.IGNORECASE,
)

# Empirically observed low-SNR / backward-looking / industry-wide roundup headlines.
WEAK_NEWS_RE = re.compile(
    r'('
    r'\bamong\s+(?:ai|tech|chip|semiconductor|big\s+tech|major|several|\d+)\s+(?:firms?|companies|giants?|makers?|stocks?)\b|'
    r'\beu\s+accepts?\b.{0,45}\b(?:plan|remedy|commitments?|fix)\b|'
    r'\b(?:buyback|repurchase)\s+nears?\s+completion\b|'
    r'\bcompletes?\s+(?:its\s+)?(?:share\s+)?(?:buyback|repurchase)\b|'
    r'\b(?:wraps?\s+up|completes?|completed|closes?|closed)\s+(?:its\s+)?(?:[\w-]+\s+){0,2}(?:acquisition|buyout|purchase|deal)\b'
    r')',
    re.IGNORECASE,
)

CATALYST_PATTERNS = [
    ('业绩/指引', re.compile(
        r'\b(?:posts?\s+(?:strong|weak|q[1-4]|quarterly|fy)|reports?\s+(?:q[1-4]|quarterly|earnings|results?)|'
        r'sees?\s+20\d\d\s+(?:earnings|revenue|eps|profit)|targets?\s+\$[\d.]+\s*(?:billion|million)\s+in\s+revenue|'
        r'(?:beats?|misses?|tops?)\s+(?:\S+\s+){0,3}(?:estimates?|expectations?|consensus)|'
        r'(?:cuts?|raises?|lowers?|lifts?)\s+(?:\S+\s+){0,2}(?:guidance|outlook|forecast)|'
        r'(?:revenue|earnings)\s+outlook\s+(?:trails?|tops?|beats?|misses?)|pre-?announc|profit\s+warning)\b|'
        r'业绩|财报|指引|盈警|盈喜', re.IGNORECASE)),
    ('监管/政策/诉讼', re.compile(
        r'\b(?:sec\b|doj\b|ftc\b|fcc\b|eu\s+(?:fines?|probes?|charges?|approves?|blocks?|raids?|investigates?)|'
        r'antitrust|tariff|tariffs|sanction|sanctions|export\s+(?:control|ban|curb|restrict)|'
        r'halts?\s+(?:china\s+)?shipments?|ban\b|banned|probe|investigat|lawsuit|sued\s+by|settlement|'
        r'fined\b|regulator|subpoena|monopoly|clears?\s+.{0,30}(?:acquisition|merger|deal)|'
        r'received\s+(?:fcc|ftc|doj|eu|regulatory)\s+approval|'
        r'(?:fcc|ftc|doj|eu)\s+approves?\s+.{0,30}(?:acquisition|merger|deal))\b|'
        r'反垄断|制裁|出口管制|关税|调查|诉讼|处罚|监管', re.IGNORECASE)),
    ('临床/FDA', re.compile(
        r'\b(?:fda\b|ema\b|phase\s*[123]\b|clinical\s+(?:trial|hold|data|readout)|trial\s+results?|'
        r'data\s+readout|crl\b|complete\s+response\s+letter|breakthrough\s+therapy|'
        r'adverse\s+event|safety\s+signal|patient\s+death|pivotal\s+trial)\b', re.IGNORECASE)),
    ('资本/并购/管理层', re.compile(
        r'\b(?:acquir|acquisition|merger|buyout|takeover\s+offer|spin-?off|divest|'
        r'buyback|repurchase|doubles?\s+(?:its\s+)?dividend|cuts?\s+(?:its\s+)?dividend|special\s+dividend|'
        r'share\s+offering|secondary\s+offering|convertible\s+(?:note|bond)|stock\s+split|activist|'
        r'(?:ceo|cfo)\s+(?:resign|steps?\s+down|leaves?|exits?|ousted|retir)|'
        r'(?:names?|appoints?)\s+(?:new\s+)?(?:ceo|cfo|chair)|layoff|restructur|reshuffle|overhaul)\b|'
        r'收购|并购|回购|增发|配售|分拆|派息|辞职|裁员|重组', re.IGNORECASE)),
    ('重大业务/供应链/评级', re.compile(
        r'\b(?:\$[\d.]+\s*billion\s+(?:deal|contract|order|plant|investment|factory)|'
        r'major\s+contract|backlog|foundry|tape-?out|'
        r'supply\s+(?:chain|shortage|cut)|production\s+(?:halt|delay|cut)|launch\s+delay|recall|'
        r'data\s+breach|cyberattack|hacked|downgrades?|upgrades?|'
        r'price\s+target\s+(?:cut|slashed|raised)|chip\s+(?:order|ban|delay|talks?))\b|'
        r'大单|订单|产能|延期|召回|下调评级|上调评级|资本开支', re.IGNORECASE)),
]

# Short tickers that are also common English words must only match explicit ticker notation
# (or the company's full name in `aliases`), never arbitrary lowercase words.
AMBIGUOUS_SHORT_TICKERS = {'APP', 'ALL', 'NOW', 'LOW', 'CAR', 'RUN', 'FUN', 'MAN', 'NET', 'BOX', 'TWO', 'ONE'}
NON_COMPANY_INVEST_SESSIONS = {'invest-lead', 'invest-director', 'invest-manager', 'invest-boss', 'invest-ops'}

DEFAULT_WATCHLIST: dict[str, dict] = {
    'invest-adbe': {
        'name': 'Adobe', 'ticker': 'ADBE', 'yahoo': 'ADBE', 'sec_ticker': 'ADBE', 'benchmark': 'QQQ',
        'aliases': ['Adobe', 'ADBE'],
    },
    'invest-app': {
        'name': 'AppLovin', 'ticker': 'APP', 'yahoo': 'APP', 'sec_ticker': 'APP', 'benchmark': 'QQQ',
        'aliases': ['AppLovin'],
    },
    'invest-axp': {
        'name': 'American Express', 'ticker': 'AXP', 'yahoo': 'AXP', 'sec_ticker': 'AXP', 'benchmark': 'XLF',
        'aliases': ['American Express', 'Amex', 'AXP'],
    },
    'invest-baba': {
        'name': 'Alibaba', 'ticker': 'BABA', 'yahoo': 'BABA', 'sec_ticker': 'BABA', 'hk_code': '09988', 'benchmark': 'KWEB',
        'aliases': ['Alibaba', 'BABA', '9988.HK', '阿里', '阿里巴巴'],
    },
    'invest-BKNG': {
        'name': 'Booking Holdings', 'ticker': 'BKNG', 'yahoo': 'BKNG', 'sec_ticker': 'BKNG', 'benchmark': 'QQQ',
        'aliases': ['Booking Holdings', 'Booking.com', 'BKNG'],
    },
    'invest-cbrs': {
        'name': 'Cerebras Systems', 'ticker': 'CBRS', 'yahoo': 'CBRS', 'sec_ticker': 'CBRS', 'benchmark': 'SOXX',
        'aliases': ['Cerebras', 'CBRS'],
    },
    'invest-gev': {
        'name': 'GE Vernova', 'ticker': 'GEV', 'yahoo': 'GEV', 'sec_ticker': 'GEV', 'benchmark': 'XLI',
        'aliases': ['GE Vernova', 'GEV'],
    },
    'invest-google': {
        'name': 'Alphabet (Google)', 'ticker': 'GOOGL', 'yahoo': 'GOOGL', 'sec_ticker': 'GOOGL', 'benchmark': 'QQQ',
        'aliases': ['Alphabet', 'Google', 'GOOGL', 'GOOG', 'Waymo', 'DeepMind'],
    },
    'invest-hls': {
        'name': 'SK Hynix', 'ticker': 'SKHY', 'yahoo': 'SKHY', 'sec_ticker': 'SKHY', 'alt_yahoo': '000660.KS', 'benchmark': 'SOXX',
        'aliases': ['SK Hynix', 'SK hynix', 'SKHY', 'Hynix', '海力士'],
    },
    'invest-intel': {
        'name': 'Intel', 'ticker': 'INTC', 'yahoo': 'INTC', 'sec_ticker': 'INTC', 'benchmark': 'SOXX',
        'aliases': ['Intel', 'INTC'],
    },
    'invest-mrna': {
        'name': 'Moderna', 'ticker': 'MRNA', 'yahoo': 'MRNA', 'sec_ticker': 'MRNA', 'benchmark': 'XBI',
        'aliases': ['Moderna', 'MRNA'],
    },
    'invest-msft': {
        'name': 'Microsoft', 'ticker': 'MSFT', 'yahoo': 'MSFT', 'sec_ticker': 'MSFT', 'benchmark': 'QQQ',
        'aliases': ['Microsoft', 'MSFT', 'Azure'],
    },
    'invest-ntla': {
        'name': 'Intellia Therapeutics', 'ticker': 'NTLA', 'yahoo': 'NTLA', 'sec_ticker': 'NTLA', 'benchmark': 'XBI',
        'aliases': ['Intellia', 'NTLA'],
    },
    'invest-ntra': {
        'name': 'Natera', 'ticker': 'NTRA', 'yahoo': 'NTRA', 'sec_ticker': 'NTRA', 'benchmark': 'XBI',
        'aliases': ['Natera', 'NTRA', 'Signatera'],
    },
    'invest-nvda': {
        'name': 'NVIDIA', 'ticker': 'NVDA', 'yahoo': 'NVDA', 'sec_ticker': 'NVDA', 'benchmark': 'SOXX',
        'aliases': ['NVIDIA', 'Nvidia', 'NVDA'],
    },
    'invest-pdd': {
        'name': 'PDD Holdings', 'ticker': 'PDD', 'yahoo': 'PDD', 'sec_ticker': 'PDD', 'benchmark': 'KWEB',
        'aliases': ['PDD', 'Pinduoduo', 'Temu', '拼多多'],
    },
    'invest-qcom': {
        'name': 'Qualcomm', 'ticker': 'QCOM', 'yahoo': 'QCOM', 'sec_ticker': 'QCOM', 'benchmark': 'SOXX',
        'aliases': ['Qualcomm', 'QCOM'],
    },
    'invest-qsr': {
        'name': 'Restaurant Brands International', 'ticker': 'QSR', 'yahoo': 'QSR', 'sec_ticker': 'QSR', 'benchmark': 'SPY',
        'aliases': ['Restaurant Brands', 'QSR', 'Burger King', 'Tim Hortons', 'Popeyes'],
    },
    'invest-rklb': {
        'name': 'Rocket Lab', 'ticker': 'RKLB', 'yahoo': 'RKLB', 'sec_ticker': 'RKLB', 'benchmark': 'QQQ',
        'aliases': ['Rocket Lab', 'RKLB'],
    },
    'invest-tencent': {
        'name': 'Tencent', 'ticker': '0700.HK', 'yahoo': '0700.HK', 'hk_code': '00700', 'benchmark': '^HSI',
        'aliases': ['Tencent', '0700.HK', 'TCEHY', '腾讯'],
    },
    'invest-tsm': {
        'name': 'TSMC', 'ticker': 'TSM', 'yahoo': 'TSM', 'sec_ticker': 'TSM', 'benchmark': 'SOXX',
        'aliases': ['TSMC', 'Taiwan Semiconductor', 'TSM', '2330.TW', '台积电'],
    },
    'invest-uber': {
        'name': 'Uber', 'ticker': 'UBER', 'yahoo': 'UBER', 'sec_ticker': 'UBER', 'benchmark': 'QQQ',
        'aliases': ['Uber', 'UBER'],
    },
    'invest-unh': {
        'name': 'UnitedHealth Group', 'ticker': 'UNH', 'yahoo': 'UNH', 'sec_ticker': 'UNH', 'benchmark': 'XLV',
        'aliases': ['UnitedHealth', 'UNH', 'Optum'],
    },
    'invest-zhy': {
        'name': '中国海洋石油 (CNOOC)', 'ticker': '0883.HK', 'yahoo': '0883.HK', 'hk_code': '00883', 'benchmark': '^HSI',
        'aliases': ['CNOOC', '0883.HK', '中海油', '中国海洋石油'],
    },
    'invest-zxgj': {
        'name': '中芯国际 (SMIC)', 'ticker': '0981.HK', 'yahoo': '0981.HK', 'hk_code': '00981', 'benchmark': '^HSI',
        'aliases': ['SMIC', '0981.HK', '中芯国际', 'Semiconductor Manufacturing International'],
    },
}


def now_cst() -> datetime:
    return datetime.now(CST)


def make_proxies(proxy_url: str) -> dict[str, str] | None:
    if not proxy_url:
        return None
    return {'http': proxy_url, 'https': proxy_url}


def run_codeck(args: list[str], timeout: int = 90) -> dict:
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


def infer_company_from_session(session: dict) -> dict | None:
    """Auto-infer ticker and name for a newly added `invest-<slug>` session."""
    name = session['name']
    slug = name[len('invest-'):] if name.lower().startswith('invest-') else name
    candidate_ticker = slug.upper()
    aliases = []
    hk_code = None

    tid = (session.get('agent') or {}).get('id')
    if tid:
        transcript = HOME / f'.gemini/antigravity-cli/brain/{tid}/.system_generated/logs/transcript.jsonl'
        if transcript.exists():
            try:
                text = transcript.read_text(errors='ignore')[:40_000]
                m_hk = re.search(r'\b(0\d{3,4})\.HK\b', text, re.IGNORECASE)
                m_us = re.search(r'\b(?:NASDAQ|NYSE|NYSEARCA)\s*[:：]\s*([A-Z]{1,5})\b', text)
                if m_hk:
                    code4 = m_hk.group(1).lstrip('0').zfill(4)
                    candidate_ticker = f'{code4}.HK'
                    hk_code = code4.zfill(5)
                elif m_us:
                    candidate_ticker = m_us.group(1).upper()
            except OSError:
                pass

    if not re.fullmatch(r'[A-Z0-9]{1,6}(?:\.[A-Z]{2})?', candidate_ticker):
        return None
    aliases.append(candidate_ticker)
    if slug.lower() != candidate_ticker.lower() and len(slug) >= 3:
        aliases.append(slug)
    entry = {
        'name': candidate_ticker,
        'ticker': candidate_ticker,
        'yahoo': candidate_ticker,
        'aliases': aliases,
    }
    if hk_code:
        entry['hk_code'] = hk_code
        entry['benchmark'] = '^HSI'
    elif '.' not in candidate_ticker:
        entry['sec_ticker'] = candidate_ticker
        entry['benchmark'] = 'SPY'
    else:
        entry['benchmark'] = 'SPY'
    return entry


def load_or_sync_watchlist(live_sessions: list[dict], watchlist_path: Path = WATCHLIST_PATH) -> list[dict]:
    watchlist_path.parent.mkdir(parents=True, exist_ok=True)
    stored: dict[str, dict] = {}
    if watchlist_path.exists():
        try:
            stored = json.loads(watchlist_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            stored = {}

    merged = {k: dict(v) for k, v in DEFAULT_WATCHLIST.items()}
    for k, v in stored.items():
        if isinstance(v, dict):
            merged[k] = {**merged.get(k, {}), **v}

    live_by_name = {s['name']: s for s in live_sessions}
    updated = not watchlist_path.exists()
    active_companies = []

    for s in sorted(live_sessions, key=lambda x: x['name'].lower()):
        sname = s['name']
        low = sname.lower()
        if not low.startswith('invest-') or low in NON_COMPANY_INVEST_SESSIONS:
            continue
        meta = merged.get(sname)
        if not meta:
            inferred = infer_company_from_session(s)
            if not inferred:
                continue
            merged[sname] = inferred
            meta = inferred
            updated = True
        if meta.get('enabled') is False:
            continue
        if not meta.get('benchmark'):
            meta = {
                **meta,
                'benchmark': '^HSI' if (meta.get('hk_code') or str(meta.get('ticker', '')).endswith('.HK')) else 'SPY',
            }
        active_companies.append({'session': sname, 'live': s, **meta})

    if updated:
        tmp = watchlist_path.with_suffix('.tmp')
        tmp.write_text(json.dumps(merged, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        tmp.replace(watchlist_path)

    return active_companies


def load_sec_cik_map(proxies: dict[str, str] | None) -> dict[str, str]:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if SEC_TICKERS_CACHE.exists():
        age = time.time() - SEC_TICKERS_CACHE.stat().st_mtime
        if age < 7 * 86400:
            try:
                return json.loads(SEC_TICKERS_CACHE.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                pass
    try:
        r = requests.get(
            'https://www.sec.gov/files/company_tickers.json',
            headers=SEC_HEADERS, proxies=proxies, timeout=15,
        )
        r.raise_for_status()
        raw = r.json()
        mapping = {}
        for item in raw.values():
            tk = str(item.get('ticker') or '').upper().strip()
            cik = str(item.get('cik_str') or '').strip()
            if tk and cik.isdigit():
                mapping[tk] = cik.zfill(10)
        tmp = SEC_TICKERS_CACHE.with_suffix('.tmp')
        tmp.write_text(json.dumps(mapping), encoding='utf-8')
        tmp.replace(SEC_TICKERS_CACHE)
        return mapping
    except Exception:
        if SEC_TICKERS_CACHE.exists():
            try:
                return json.loads(SEC_TICKERS_CACHE.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                pass
        return {}


def fetch_yahoo_price(symbol: str, proxies: dict[str, str] | None, now_utc: datetime) -> dict | None:
    try:
        r = requests.get(
            f'https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=10d&interval=1d',
            headers=WEB_HEADERS, proxies=proxies, timeout=10,
        )
        if r.status_code != 200:
            return None
        result = (r.json().get('chart', {}).get('result') or [None])[0]
        if not result:
            return None
        meta = result.get('meta') or {}
        timestamps = result.get('timestamp') or []
        quote = ((result.get('indicators') or {}).get('quote') or [{}])[0]
        closes = quote.get('close') or []
        volumes = quote.get('volume') or []

        valid = [
            (ts, float(c), float(v or 0))
            for ts, c, v in zip(timestamps, closes, volumes)
            if ts is not None and c is not None
        ]
        if len(valid) < 2:
            return None
        last_ts, last_close, last_vol = valid[-1]
        _, prev_close, _ = valid[-2]
        if prev_close <= 0:
            return None
        change_pct = (last_close - prev_close) / prev_close * 100.0
        prior_vols = [v for _, _, v in valid[-6:-1] if v > 0]
        avg_vol = (sum(prior_vols) / len(prior_vols)) if prior_vols else 0.0
        vol_ratio = (last_vol / avg_vol) if (avg_vol > 0 and last_vol > 0) else 1.0
        trade_dt = datetime.fromtimestamp(last_ts, tz=timezone.utc)
        age_hours = (now_utc - trade_dt).total_seconds() / 3600.0
        trade_date = trade_dt.astimezone(CST).strftime('%Y-%m-%d')
        currency = meta.get('currency') or 'USD'
        return {
            'symbol': symbol,
            'price': round(last_close, 4),
            'prev_close': round(prev_close, 4),
            'change_pct': round(change_pct, 2),
            'vol_ratio': round(vol_ratio, 2),
            'trade_date': trade_date,
            'age_hours': round(age_hours, 1),
            'currency': currency,
        }
    except Exception:
        return None


def fetch_benchmarks(companies: list[dict], proxies: dict[str, str] | None, now_utc: datetime) -> dict[str, dict]:
    symbols = sorted({
        str(c.get('benchmark') or ('^HSI' if c.get('hk_code') else 'SPY')).strip()
        for c in companies
        if c.get('benchmark') or c.get('hk_code') or c.get('yahoo')
    })
    if not symbols:
        return {}
    out: dict[str, dict] = {}
    with ThreadPoolExecutor(max_workers=min(6, len(symbols))) as pool:
        futs = {pool.submit(fetch_yahoo_price, sym, proxies, now_utc): sym for sym in symbols}
        for fut in as_completed(futs):
            sym = futs[fut]
            try:
                res = fut.result()
                if res:
                    out[sym] = res
            except Exception:
                continue
    return out


def classify_6k_text(text: str) -> str:
    """Classify Form 6-K body text into 'high', 'low', or 'noise'."""
    cleaned = re.sub(r'\s+', ' ', text or '').strip()
    if not cleaned:
        return 'low'
    has_high = bool(SEC_6K_HIGH_RE.search(cleaned))
    if SEC_6K_NOISE_RE.search(cleaned) and not has_high:
        return 'noise'
    if has_high:
        return 'high'
    return 'low'


def inspect_6k_filing(url: str, desc: str, proxies: dict[str, str] | None) -> str:
    """Fetch a compact prefix of a Form 6-K primary document to separate substantive events from boilerplate."""
    if not url or '/Archives/edgar/data/' not in url:
        return classify_6k_text(desc)
    try:
        r = requests.get(url, headers=SEC_HEADERS, proxies=proxies, timeout=8)
        if r.status_code != 200:
            return classify_6k_text(desc)
        raw = r.text[:48_000]
        raw = re.sub(r'(?is)<(?:script|style)[^>]*>.*?</(?:script|style)>', ' ', raw)
        plain = html.unescape(re.sub(r'<[^>]+>', ' ', raw))
        return classify_6k_text(f'{desc} {plain[:16_000]}')
    except Exception:
        return classify_6k_text(desc)


def classify_sec_filing(
    form: str,
    item_codes: str,
    url: str = '',
    desc: str = '',
    proxies: dict[str, str] | None = None,
    inspect_6k: bool = True,
) -> str:
    """Return materiality tier for an SEC filing: 'high', 'low', or 'noise'."""
    form_u = (form or '').strip().upper()
    if form_u in HIGH_SIGNAL_SEC_FORMS:
        return 'high'
    if form_u in ('8-K', '8-K/A'):
        codes = {c.strip() for c in str(item_codes or '').split(',') if c.strip()}
        return 'high' if (codes & HIGH_SIGNAL_8K_ITEMS) else 'low'
    if form_u in ('6-K', '6-K/A'):
        if inspect_6k:
            return inspect_6k_filing(url, desc, proxies)
        return classify_6k_text(desc)
    return 'low'


def fetch_sec_filings(cik: str, proxies: dict[str, str] | None, cutoff_date: str, seen: set[str]) -> list[dict]:
    try:
        r = requests.get(
            f'https://data.sec.gov/submissions/CIK{cik}.json',
            headers=SEC_HEADERS, proxies=proxies, timeout=12,
        )
        if r.status_code != 200:
            return []
        recent = (r.json().get('filings') or {}).get('recent') or {}
        forms = recent.get('form') or []
        dates = recent.get('filingDate') or []
        acc_nums = recent.get('accessionNumber') or []
        docs = recent.get('primaryDocument') or []
        descs = recent.get('primaryDocDescription') or []
        items_list = recent.get('items') or []

        cik_int = str(int(cik))
        found = []
        for idx in range(min(30, len(forms))):
            fdate = str(dates[idx] or '')
            if not fdate or fdate < cutoff_date:
                continue
            form = str(forms[idx] or '').strip().upper()
            if form not in MATERIAL_SEC_FORMS:
                continue
            acc = str(acc_nums[idx] or '').strip()
            item_key = f'sec:{cik}:{acc}'
            if item_key in seen:
                continue
            acc_nodash = acc.replace('-', '')
            doc = str(docs[idx] or '')
            url = f'https://www.sec.gov/Archives/edgar/data/{cik_int}/{acc_nodash}/{doc}' if doc else f'https://www.sec.gov/edgar/browse/?CIK={cik}'
            desc = str(descs[idx] or '').strip()
            items = items_list[idx] if idx < len(items_list) else []
            item_codes = ','.join(str(x) for x in items) if isinstance(items, list) else str(items or '')
            materiality = classify_sec_filing(form, item_codes, url=url, desc=desc, proxies=proxies, inspect_6k=True)
            if materiality == 'noise':
                continue
            detail = f'{form} ({fdate})'
            if desc and desc.upper() != form:
                detail += f' · {desc}'
            if item_codes:
                detail += f' [Items: {item_codes}]'
            found.append({
                'key': item_key,
                'kind': 'sec_filing',
                'form': form,
                'items': item_codes,
                'materiality': materiality,
                'date': fdate,
                'title': detail,
                'url': url,
            })
        found.sort(key=lambda f: 0 if f['materiality'] == 'high' else 1)
        return found[:5]
    except Exception:
        return []


def fetch_hk_announcements(hk_code: str, cutoff_utc: datetime, seen: set[str]) -> list[dict]:
    try:
        url = f'https://np-anotice-stock.eastmoney.com/api/security/ann?page_size=12&page_index=1&ann_type=H&stock_list={hk_code}'
        r = requests.get(url, headers=WEB_HEADERS, timeout=10)
        if r.status_code != 200:
            return []
        rows = (r.json().get('data') or {}).get('list') or []
        found = []
        for row in rows:
            title = str(row.get('title') or '').strip()
            art_code = str(row.get('art_code') or '').strip()
            raw_date = str(row.get('notice_date') or row.get('display_time') or '').strip()
            if not title or not art_code:
                continue
            try:
                dt = datetime.strptime(raw_date[:19], '%Y-%m-%d %H:%M:%S').replace(tzinfo=CST).astimezone(timezone.utc)
            except ValueError:
                try:
                    dt = datetime.strptime(raw_date[:10], '%Y-%m-%d').replace(tzinfo=CST).astimezone(timezone.utc)
                except ValueError:
                    continue
            if dt < cutoff_utc:
                continue
            if any(noise in title for noise in HK_NOISE_PATTERNS):
                continue
            if not any(kw in title for kw in HK_MATERIAL_KEYWORDS):
                continue
            item_key = f'hkex:{hk_code}:{art_code}'
            if item_key in seen:
                continue
            materiality = 'high' if any(kw in title for kw in HK_HIGH_KEYWORDS) else 'low'
            found.append({
                'key': item_key,
                'kind': 'hkex_filing',
                'materiality': materiality,
                'date': dt.astimezone(CST).strftime('%Y-%m-%d'),
                'title': title,
                'url': f'https://data.eastmoney.com/notices/detail/{hk_code}/{art_code}.html',
            })
        found.sort(key=lambda f: 0 if f['materiality'] == 'high' else 1)
        return found[:5]
    except Exception:
        return []


def headline_mentions_company(title: str, company: dict) -> bool:
    for alias in company.get('aliases') or []:
        alias = str(alias).strip()
        if not alias:
            continue
        if any('\u4e00' <= ch <= '\u9fff' for ch in alias):
            if alias in title:
                return True
        elif alias.isupper() and len(alias) <= 5 and alias.isalpha():
            if alias in AMBIGUOUS_SHORT_TICKERS:
                if re.search(rf'(?:NASDAQ|NYSE|\$|\()\s*{re.escape(alias)}\b', title):
                    return True
            else:
                if re.search(rf'\b{re.escape(alias)}\b', title):
                    return True
        else:
            if re.search(rf'\b{re.escape(alias)}\b', title, re.IGNORECASE):
                return True
    return False


def classify_news_source(url: str) -> tuple[str, str]:
    """Return (source_tier, host) where source_tier is 'primary', 'trade', or 'secondary'."""
    host = (urlparse(url or '').hostname or '').lower()
    if host.startswith('www.'):
        host = host[4:]
    if not host:
        return ('trade', '')
    for dom in SECONDARY_NEWS_DOMAINS:
        if host == dom or host.endswith('.' + dom):
            return ('secondary', host)
    for dom in PRIMARY_NEWS_DOMAINS:
        if host == dom or host.endswith('.' + dom):
            return ('primary', host)
    return ('trade', host)


def classify_news_headline(title: str, company: dict) -> str | None:
    if not title or CLICKBAIT_RE.search(title):
        return None
    if WEAK_NEWS_RE.search(title):
        # Preserve multi-billion M&A closings explicitly quantifying $X billion.
        has_billion = bool(re.search(r'\$\s*\d+(?:\.\d+)?\s*(?:b|billion)\b', title, re.IGNORECASE))
        if not (has_billion and re.search(r'\b(?:acquisition|buyout|deal|merger)\b', title, re.IGNORECASE)):
            return None
    if not headline_mentions_company(title, company):
        return None
    for category, pattern in CATALYST_PATTERNS:
        if pattern.search(title):
            return category
    return None


def fetch_yahoo_rss_news(company: dict, proxies: dict[str, str] | None, cutoff_utc: datetime, seen: set[str]) -> list[dict]:
    symbols = [company['yahoo']]
    if company.get('alt_yahoo') and company['alt_yahoo'] not in symbols:
        symbols.append(company['alt_yahoo'])
    found = []
    seen_titles = set()
    for sym in symbols:
        try:
            r = requests.get(
                f'https://feeds.finance.yahoo.com/rss/2.0/headline?s={sym}&region=US&lang=en-US',
                headers=WEB_HEADERS, proxies=proxies, timeout=10,
            )
            if r.status_code != 200 or '<item>' not in r.text:
                continue
            root = ET.fromstring(r.content)
            for item in root.findall('.//item'):
                title = (item.findtext('title') or '').strip()
                link = (item.findtext('link') or '').strip()
                pub_raw = (item.findtext('pubDate') or '').strip()
                if not title or not pub_raw:
                    continue
                try:
                    pub_dt = parsedate_to_datetime(pub_raw)
                    if pub_dt.tzinfo is None:
                        pub_dt = pub_dt.replace(tzinfo=timezone.utc)
                    else:
                        pub_dt = pub_dt.astimezone(timezone.utc)
                except (TypeError, ValueError):
                    continue
                if pub_dt < cutoff_utc:
                    continue
                category = classify_news_headline(title, company)
                if not category:
                    continue
                norm = re.sub(r'[^a-z0-9\u4e00-\u9fff]+', '', title.lower())[:64]
                if norm in seen_titles:
                    continue
                item_key = 'news:' + hashlib.sha256(f'{company["ticker"]}:{norm}'.encode()).hexdigest()[:20]
                if item_key in seen:
                    continue
                seen_titles.add(norm)
                source_tier, source_host = classify_news_source(link)
                found.append({
                    'key': item_key,
                    'kind': 'news',
                    'category': category,
                    'source_tier': source_tier,
                    'source_host': source_host,
                    'date': pub_dt.astimezone(CST).strftime('%m-%d %H:%M'),
                    'title': title,
                    'url': link,
                })
        except Exception:
            continue
    tier_order = {'primary': 0, 'trade': 1, 'secondary': 2}
    found.sort(key=lambda n: (tier_order.get(n['source_tier'], 2), -NEWS_CATEGORY_WEIGHTS.get(n['category'], 0)))
    core = [n for n in found if n['source_tier'] != 'secondary'][:4]
    secondary = [n for n in found if n['source_tier'] == 'secondary'][:2]
    return core + secondary


def evaluate_price_alert(
    company: dict,
    price: dict | None,
    benchmarks: dict[str, dict] | None,
    seen: set[str],
) -> tuple[dict | None, dict | None]:
    """Attach benchmark excess return to `price` and return (enriched_price, price_alert)."""
    if not price:
        return (None, None)
    enriched = dict(price)
    bench_sym = str(company.get('benchmark') or ('^HSI' if company.get('hk_code') else 'SPY')).strip()
    bench = (benchmarks or {}).get(bench_sym)
    if bench and bench.get('trade_date') == enriched.get('trade_date'):
        excess_pct = round(enriched['change_pct'] - bench['change_pct'], 2)
        enriched['benchmark'] = bench_sym
        enriched['benchmark_change_pct'] = bench['change_pct']
        enriched['excess_pct'] = excess_pct
    else:
        excess_pct = enriched['change_pct']
        enriched['benchmark'] = bench_sym
        enriched['benchmark_change_pct'] = None
        enriched['excess_pct'] = None

    price_alert = None
    if enriched['age_hours'] <= 36.0:
        abs_chg = abs(enriched['change_pct'])
        abs_exc = abs(excess_pct)
        vol = enriched['vol_ratio']
        if (abs_chg >= 4.0 and abs_exc >= 4.0) or (abs_chg >= 3.5 and abs_exc >= 3.5 and vol >= 1.8):
            pkey = f'price:{company["ticker"]}:{enriched["trade_date"]}'
            if pkey not in seen:
                bench_note = (
                    f'，相对 {bench_sym} {excess_pct:+.2f}pp'
                    if enriched['excess_pct'] is not None else ''
                )
                price_alert = {
                    'key': pkey,
                    'kind': 'price_move',
                    'date': enriched['trade_date'],
                    'excess_pct': excess_pct,
                    'title': (
                        f'股价异动 {enriched["change_pct"]:+.2f}%'
                        f'（收 {enriched["price"]} {enriched["currency"]}{bench_note}，成交量 {vol:.1f}x 近5日均量）'
                    ),
                }
    return (enriched, price_alert)


def score_company_signal(result: dict) -> tuple[int, list[str], list[dict]]:
    """Compute composite pre-filter signal score, reasons, and retained news list.

    Secondary recap domains (trefis/tikr/fool/247wallst/marketbeat/...) NEVER trigger standalone:
    they only add modest corroboration context when a high-signal filing or idiosyncratic price
    shock already fired.
    """
    filings = result.get('filings') or []
    price = result.get('price')
    price_alert = result.get('price_alert')
    news = result.get('news') or []

    reasons: list[str] = []

    # 1. Official filings score (0..65)
    high_filings = [f for f in filings if f.get('materiality', 'high') == 'high']
    low_filings = [f for f in filings if f.get('materiality', 'high') != 'high']
    filing_score = 0
    if high_filings:
        weights = []
        for f in high_filings:
            if f.get('kind') == 'hkex_filing':
                weights.append(50)
            elif str(f.get('form') or '').upper().startswith('6-K'):
                weights.append(46)
            else:
                weights.append(55)
        filing_score = min(65, max(weights) + 6 * (len(high_filings) - 1))
        reasons.append(f'高重要度公告+{filing_score}')
    elif low_filings:
        filing_score = min(22, 18 + 2 * (len(low_filings) - 1))
        reasons.append(f'常规公告+{filing_score}')

    # 2. Benchmark-adjusted idiosyncratic price shock score (0..65)
    price_score = 0
    abs_exc_alert = 0.0
    if price_alert and price:
        exc = price['excess_pct'] if price.get('excess_pct') is not None else price['change_pct']
        abs_exc_alert = abs(exc)
        vol = float(price.get('vol_ratio') or 1.0)
        if abs_exc_alert >= 10.0:
            base = 46
        elif abs_exc_alert >= 7.0:
            base = 38
        elif abs_exc_alert >= 5.0:
            base = 30
        elif abs_exc_alert >= 4.0:
            base = 24
        else:
            base = 20
        vol_bonus = 16 if vol >= 2.5 else (10 if vol >= 1.8 else (5 if vol >= 1.4 else (-4 if vol < 1.0 else 0)))
        price_score = max(0, min(65, base + vol_bonus))
        reasons.append(f'超额异动+{price_score}')

    # 3. Source-tiered news score (0..58) with same-event diminishing returns
    primary_news = [n for n in news if n.get('source_tier', 'primary') == 'primary']
    trade_news = [n for n in news if n.get('source_tier') == 'trade']
    secondary_news = [n for n in news if n.get('source_tier') == 'secondary']
    core_news = primary_news + trade_news

    news_score = 0
    retained_news: list[dict] = []
    if core_news:
        item_weights = [
            NEWS_CATEGORY_WEIGHTS.get(n.get('category', ''), 28) * (1.0 if n.get('source_tier', 'primary') == 'primary' else 0.75)
            for n in core_news
        ]
        base_news = max(item_weights)
        distinct_cats = {n.get('category') for n in core_news}
        corrob = 0
        if len(distinct_cats) >= 2:
            corrob = 8 if primary_news else 6
        elif len(core_news) >= 2:
            corrob = 5 if primary_news else 3
        news_score = min(58, round(base_news + corrob))
        retained_news = list(core_news)
        reasons.append(f'{"一手" if primary_news else "行业"}新闻+{news_score}')
    elif secondary_news and (price_alert or high_filings):
        has_major_cat = any(n.get('category') in ('业绩/指引', '临床/FDA', '资本/并购/管理层') for n in secondary_news)
        news_score = 10 if (price_alert and abs_exc_alert >= 6.0 and has_major_cat) else 6
        retained_news = secondary_news[:1]
        reasons.append(f'二手佐证+{news_score}')

    # 4. Multi-channel synergy & market confirmation bonus (0..30)
    channels = int(bool(high_filings)) + int(bool(price_alert)) + int(bool(primary_news))
    synergy = 0
    if channels >= 3:
        synergy = 28
        reasons.append('三源共振+28')
    elif channels == 2:
        synergy = 18
        reasons.append('跨源共振+18')
    elif not price_alert and (high_filings or primary_news) and price:
        exc_raw = price['excess_pct'] if price.get('excess_pct') is not None else price['change_pct']
        if abs(exc_raw) >= 2.0 or float(price.get('vol_ratio') or 1.0) >= 1.6:
            synergy = 6
            reasons.append('行情配合+6')

    total = filing_score + price_score + news_score + synergy
    return (total, reasons, retained_news)


def select_top_signals(
    results: list[dict],
    max_alerts: int = DEFAULT_MAX_ALERTS,
    min_score: int = DEFAULT_MIN_SCORE,
) -> tuple[list[dict], list[dict], list[dict]]:
    """Apply hard signal floor and select up to TOP `max_alerts` highest-signal companies."""
    qualified = [r for r in results if r.get('signal_score', 0) >= min_score]
    qualified.sort(
        key=lambda r: (
            r.get('signal_score', 0),
            1 if any(f.get('materiality', 'high') == 'high' for f in (r.get('filings') or [])) else 0,
            abs(((r.get('price') or {}).get('excess_pct')) if (r.get('price') or {}).get('excess_pct') is not None else ((r.get('price') or {}).get('change_pct') or 0.0)),
            len(r.get('filings') or []) + len(r.get('news') or []),
        ),
        reverse=True,
    )
    cap = max(0, max_alerts)
    selected = qualified[:cap]
    cut_by_cap = qualified[cap:]
    filtered_below_min = sorted(
        [r for r in results if 0 < r.get('signal_score', 0) < min_score],
        key=lambda r: r.get('signal_score', 0),
        reverse=True,
    )
    for idx, r in enumerate(selected, start=1):
        r['rank'] = idx
        r['selected_total'] = len(selected)
    return (selected, cut_by_cap, filtered_below_min)


def screen_company(
    company: dict,
    cik_map: dict[str, str],
    proxies: dict[str, str] | None,
    now_utc: datetime,
    lookback_hours: int,
    seen: set[str],
    benchmarks: dict[str, dict] | None = None,
) -> dict:
    cutoff_utc = now_utc - timedelta(hours=lookback_hours)
    cutoff_sec_date = (now_utc - timedelta(hours=max(28, lookback_hours))).strftime('%Y-%m-%d')

    raw_price = fetch_yahoo_price(company['yahoo'], proxies, now_utc)
    price, price_alert = evaluate_price_alert(company, raw_price, benchmarks, seen)

    filings = []
    sec_tk = str(company.get('sec_ticker') or '').upper().strip()
    if sec_tk and sec_tk in cik_map:
        filings.extend(fetch_sec_filings(cik_map[sec_tk], proxies, cutoff_sec_date, seen))
    hk_code = str(company.get('hk_code') or '').strip()
    if hk_code:
        filings.extend(fetch_hk_announcements(hk_code, cutoff_utc, seen))
    raw_news = fetch_yahoo_rss_news(company, proxies, cutoff_utc, seen)

    draft = {
        'company': company,
        'price': price,
        'price_alert': price_alert,
        'filings': filings,
        'news': raw_news,
    }
    signal_score, score_reasons, retained_news = score_company_signal(draft)

    triggers = []
    if filings:
        triggers.append(f'{len(filings)}份官方公告')
    if price_alert:
        if price and price.get('excess_pct') is not None:
            triggers.append(f'涨跌{price["change_pct"]:+.1f}%(超额{price["excess_pct"]:+.1f}pp)')
        else:
            triggers.append(f'涨跌{price["change_pct"]:+.1f}%')
    if retained_news:
        triggers.append(f'{len(retained_news)}条重点新闻')

    item_keys = (
        [f['key'] for f in filings]
        + [n['key'] for n in retained_news]
        + ([price_alert['key']] if price_alert else [])
    )
    return {
        'company': company,
        'price': price,
        'price_alert': price_alert,
        'filings': filings,
        'news': retained_news,
        'dropped_secondary_count': max(0, len(raw_news) - len(retained_news)),
        'triggers': triggers,
        'item_keys': item_keys,
        'signal_score': signal_score,
        'score_reasons': score_reasons,
        'important': signal_score >= DEFAULT_MIN_SCORE,
    }


def format_price_line(price: dict) -> str:
    bench_part = ''
    if price.get('excess_pct') is not None and price.get('benchmark'):
        bench_part = f'，相对 {price["benchmark"]} {price["excess_pct"]:+.2f}pp'
    return f'{price["price"]} {price["currency"]}（{price["change_pct"]:+.2f}%{bench_part}，量比 {price["vol_ratio"]:.1f}x）'


def build_analysis_prompt(result: dict, today_str: str) -> str:
    c = result['company']
    rank_note = f' · TOP {result["rank"]}/{result["selected_total"]}（信号分 {result["signal_score"]}）' if result.get('rank') else ''
    lines = [
        f'【每日 06:00 投研自动监控 · {today_str}{rank_note}】前置过滤已筛出 {c["name"]}（{c["ticker"]}）的高信号增量信息：',
        '',
    ]
    if result['price']:
        p = result['price']
        lines.append(f'- 最新行情（{p["trade_date"]}）：{format_price_line(p)}')
    if result['price_alert']:
        lines.append(f'- 触发行情异动：{result["price_alert"]["title"]}')
    for f in result['filings']:
        tier_tag = '高重要度' if f.get('materiality') == 'high' else '常规'
        lines.append(f'- 官方公告[{tier_tag}]：{f["title"]} | {f["url"]}')
    for n in result['news']:
        lines.append(f'- [{n["category"]}/{n.get("source_tier", "primary")}] {n["title"]} ({n["date"]}) | {n["url"]}')
    lines.extend([
        '',
        '请按 $invest 的 Monitoring / Sequential Bayesian 规范核实上述一手来源（若为二手转引或重复旧闻请直接标注并降权）：',
        '1. 事实核验：确认核心事实与具体数字（剔除纯噪音/标题党）。',
        '2. 增量影响：对照本会话既有核心假设、估值与证伪条件，评估对盈利路径/估值/下注姿态的影响（给出大致 LR 或明确判定为噪音 LR≈1）。',
        '3. 精炼结论：最后以「【Inbox摘要】」开头，输出一段不超过 260 字的中文精炼结论（核心事件 + 对既有判断的影响 + 是否需要采取行动）。无需重写完整长报告。',
    ])
    return '\n'.join(lines)


def extract_turn_reply(thread: dict) -> str:
    turns = thread.get('turns') or []
    if not turns:
        return ''
    last = turns[-1]
    items = [
        i for i in (last.get('items') or [])
        if i.get('type') == 'agentMessage' and isinstance(i.get('text'), str) and i.get('text').strip()
    ]
    if not items:
        return ''
    finals = [i for i in items if i.get('phase') == 'final_answer']
    # AGY threads often emit intermediate status messages before the final answer without a phase field;
    # prefer explicit 【Inbox摘要】 anywhere in the turn, else take the final agentMessage.
    combined = '\n\n'.join(i['text'].strip() for i in (finals or items)).strip()
    marker = re.search(r'【Inbox摘要】[：:\s]*(.+)', combined, re.DOTALL)
    if marker:
        return marker.group(1).strip()[:1200]
    chosen = (finals or items)[-1]['text'].strip()
    return chosen[:1200]


def dispatch_and_wait(session_name: str, live: dict, prompt: str, wait_seconds: int) -> tuple[str, str]:
    """Send prompt to an AGY invest-* session and wait for its analyzed reply."""
    agent = live.get('agent') or {}
    if agent.get('kind') != 'agy' or not agent.get('id'):
        return ('skipped', '对应会话尚未启动 AGY 对话，仅推送初筛重要信息，请打开会话后手动分析。')
    if live.get('executionState') in ('working', 'background') or agent.get('commandMenu'):
        return ('busy', '对应会话当前正在运行或停留在菜单，已跳过插队发送，请打开会话查看。')

    before_turns = 0
    try:
        before = run_codeck(['session', 'read', session_name], timeout=30)
        before_turns = len((before.get('thread') or {}).get('turns') or [])
    except Exception:
        pass

    with tempfile.NamedTemporaryFile('w', suffix='.txt', encoding='utf-8', delete=False) as tf:
        tf.write(prompt)
        prompt_file = tf.name
    try:
        run_codeck(['session', 'send', session_name, '--file', prompt_file, '--allow-agy'], timeout=45)
    except Exception as err:
        return ('send_error', f'发送到会话失败（{err}），以下为自动初筛信息。')
    finally:
        try:
            os.unlink(prompt_file)
        except OSError:
            pass

    if wait_seconds <= 0:
        return ('sent', '已发送至对应会话后台分析，点击下方按钮进入会话查看完整结果。')

    deadline = time.monotonic() + wait_seconds
    idle_stable = 0
    last_reply = ''
    time.sleep(10)
    while time.monotonic() < deadline:
        try:
            sessions_res = run_codeck(['session', 'list'], timeout=25)
            cur = next((s for s in (sessions_res.get('sessions') or []) if s['name'] == session_name), None)
            state = (cur or {}).get('executionState')
            busy = state in ('working', 'background') or bool((cur or {}).get('hasRunningProcess'))
            read_res = run_codeck(['session', 'read', session_name], timeout=30)
            thread = read_res.get('thread') or {}
            turns = thread.get('turns') or []
            if len(turns) > before_turns:
                reply = extract_turn_reply(thread)
                if reply:
                    last_reply = reply
                last_status = str((turns[-1] or {}).get('status') or '')
                if not busy and reply:
                    if last_status in ('completed', 'failed', 'errored', 'interrupted') or '【Inbox摘要】' in '\n'.join(
                        i.get('text', '') for i in (turns[-1].get('items') or []) if isinstance(i.get('text'), str)
                    ):
                        return ('analyzed', reply)
                    idle_stable += 1
                    if idle_stable >= 2:
                        return ('analyzed', reply)
                else:
                    idle_stable = 0
        except Exception:
            pass
        time.sleep(10)

    if last_reply:
        return ('analyzed', last_reply)
    return ('timeout', '已发送至对应会话分析（仍在推理中），点击「打开会话」查看完整分析结果。')


def push_to_inbox(result: dict, analysis_status: str, analysis_text: str, today_str: str) -> str:
    c = result['company']
    trigger_tag = ' · '.join(result['triggers'])
    rank_prefix = f'[TOP {result["rank"]}] ' if result.get('rank') else ''
    title = f'{rank_prefix}{today_str} · {c["name"]}（{c["ticker"]}）{trigger_tag}'

    signal_lines = []
    if result.get('signal_score'):
        breakdown = ' / '.join(result.get('score_reasons') or [])
        signal_lines.append(f'前置信号分：{result["signal_score"]}（{breakdown}）')
    if result['price']:
        signal_lines.append(f'行情：{format_price_line(result["price"])}')
    for f in result['filings']:
        signal_lines.append(f'公告：{f["title"]}')
    for n in result['news']:
        signal_lines.append(f'[{n["category"]}] {n["title"]}')

    summary_parts = [
        '【触发信号】\n' + '\n'.join(f'- {line}' for line in signal_lines[:7]),
    ]
    if analysis_text:
        label = '会话分析结论' if analysis_status == 'analyzed' else '会话状态'
        summary_parts.append(f'【{label}】\n{analysis_text}')
    summary = '\n\n'.join(summary_parts)[:3800]

    evidence_links = [f['url'] for f in result['filings'] if f.get('url')] + [n['url'] for n in result['news'] if n.get('url')]
    evidence = ' | '.join(evidence_links[:4])[:3800] or f'会话 {c["session"]} · {today_str} 自动监控'

    saved = run_codeck([
        'inbox', 'propose', title[:250],
        '--kind', 'finding',
        '--source', 'invest_monitor',
        '--source-session', c['session'],
        '--summary', summary,
        '--evidence', evidence,
        '--dedupe-key', f'invest-monitor:{today_str}:{c["session"]}',
    ], timeout=30)
    return str(saved.get('id') or '')


def load_state(state_path: Path = STATE_PATH) -> dict:
    if state_path.exists():
        try:
            return json.loads(state_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            pass
    return {'seen': {}}


def save_state(state: dict, state_path: Path = STATE_PATH) -> None:
    state_path.parent.mkdir(parents=True, exist_ok=True)
    # Prune seen keys older than 30 days to keep state compact.
    cutoff = time.time() - 30 * 86400
    seen = {k: v for k, v in (state.get('seen') or {}).items() if isinstance(v, (int, float)) and v >= cutoff}
    payload = {'seen': seen, 'last_run_at': now_cst().isoformat()}
    tmp = state_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    tmp.replace(state_path)


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass

    parser = argparse.ArgumentParser(description='Daily 06:00 monitor for Codeck invest-* sessions')
    parser.add_argument('--dry-run', action='store_true', help='Screen and pre-filter only; do not send to sessions, push Inbox, or update state')
    parser.add_argument('--no-dispatch', action='store_true', help='Skip sending to AGY sessions (still push TOP N to Inbox unless --dry-run)')
    parser.add_argument('--ignore-seen', action='store_true', help='Ignore previously seen dedupe keys in state.json (useful with --dry-run)')
    parser.add_argument('--session', default='', help='Filter to a single invest-* session name')
    parser.add_argument('--lookback-hours', type=int, default=28, help='Lookback window in hours (default: 28)')
    parser.add_argument('--max-alerts', type=int, default=DEFAULT_MAX_ALERTS, help=f'Max TOP N signals to analyze & push (default: {DEFAULT_MAX_ALERTS})')
    parser.add_argument('--min-score', type=int, default=DEFAULT_MIN_SCORE, help=f'Pre-filter minimum signal score floor (default: {DEFAULT_MIN_SCORE})')
    parser.add_argument('--wait-seconds', type=int, default=300, help='Max seconds to wait for AGY analysis per session (default: 300)')
    parser.add_argument('--proxy', default=DEFAULT_PROXY, help='HTTP proxy for US/Yahoo/SEC requests')
    args = parser.parse_args(argv)

    STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock_file = STATE_DIR / 'monitor.lock'
    with lock_file.open('a') as lf:
        try:
            fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(f'[{now_cst().isoformat()}] invest-monitor already running, skip')
            return 0

        now_utc = datetime.now(timezone.utc)
        today_str = now_cst().strftime('%Y-%m-%d')
        proxies = make_proxies(args.proxy)
        state = load_state()
        seen_keys = set() if args.ignore_seen else set((state.get('seen') or {}).keys())

        live_sessions = (run_codeck(['session', 'list'], timeout=30).get('sessions') or [])
        companies = load_or_sync_watchlist(live_sessions)
        if args.session:
            companies = [c for c in companies if c['session'].lower() == args.session.lower()]
        if not companies:
            print(f'[{today_str}] 未找到可监控的 invest-* 会话')
            return 0

        cik_map = load_sec_cik_map(proxies)
        benchmarks = fetch_benchmarks(companies, proxies, now_utc)
        bench_summary = ', '.join(f'{k} {v["change_pct"]:+.2f}%' for k, v in sorted(benchmarks.items()))

        results = []
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {
                pool.submit(screen_company, c, cik_map, proxies, now_utc, args.lookback_hours, seen_keys, benchmarks): c
                for c in companies
            }
            for fut in as_completed(futs):
                results.append(fut.result())
        results.sort(key=lambda r: r['company']['session'].lower())

        selected, cut_by_cap, filtered_below_min = select_top_signals(
            results, max_alerts=args.max_alerts, min_score=args.min_score,
        )
        selected_sessions = {r['company']['session'] for r in selected}
        cut_sessions = {r['company']['session'] for r in cut_by_cap}
        below_sessions = {r['company']['session'] for r in filtered_below_min}

        print(
            f'[{now_cst().strftime("%Y-%m-%d %H:%M:%S CST")}] 扫描完成：{len(results)} 家公司 | '
            f'达标(≥{args.min_score}分) {len(selected) + len(cut_by_cap)} 家 | '
            f'前置过滤选中 TOP {len(selected)}/{args.max_alerts} 家'
            + (f' | 基准: {bench_summary}' if bench_summary else '')
        )

        def print_company_row(flag: str, r: dict, show_details: bool) -> None:
            c = r['company']
            p = r['price']
            if p:
                exc_str = f' vs {p["benchmark"]} {p["excess_pct"]:+.1f}pp' if p.get('excess_pct') is not None else ''
                pstr = f'{p["price"]} {p["currency"]} ({p["change_pct"]:+.2f}%{exc_str}, {p["vol_ratio"]:.1f}x)'
            else:
                pstr = '无行情'
            score_str = f'score={r["signal_score"]:<3}' if r['signal_score'] > 0 else 'score=0  '
            detail_tag = ', '.join(r['score_reasons']) or (', '.join(r['triggers']) or '无重要动态')
            print(f'  [{flag:<5}] {c["session"]:<15} {c["ticker"]:<8} {score_str} | {pstr:<48} | {detail_tag}')
            if show_details:
                for f in r['filings']:
                    print(f'           - 公告[{f.get("materiality", "high")}]: {f["title"]}')
                for n in r['news']:
                    print(f'           - [{n["category"]}/{n.get("source_tier", "primary")}] {n["title"]} ({n["date"]})')

        if selected:
            print('  --- 前置过滤入选推送 (TOP 信号) ---')
            for r in selected:
                print_company_row(f'TOP {r["rank"]}', r, show_details=True)
        if cut_by_cap:
            print(f'  --- 达标但未进 TOP {args.max_alerts} (已限流，未推送) ---')
            for r in cut_by_cap:
                print_company_row('CUT', r, show_details=True)
        if filtered_below_min:
            print(f'  --- 低于信号阈值 (<{args.min_score}分，已过滤) ---')
            for r in filtered_below_min:
                print_company_row('FILT', r, show_details=False)
        quiet = [r for r in results if r['company']['session'] not in (selected_sessions | cut_sessions | below_sessions)]
        if quiet:
            print(f'  --- 静默/纯贝塔/低噪过滤 ({len(quiet)} 家) ---')
            for r in quiet:
                print_company_row('quiet', r, show_details=False)

        if args.dry_run or not selected:
            return 0

        def process_selected(res: dict) -> tuple[dict, str, str]:
            c = res['company']
            if args.no_dispatch:
                status, analysis = ('skipped', '本次以 --no-dispatch 模式运行，未触发会话分析。')
            else:
                prompt = build_analysis_prompt(res, today_str)
                status, analysis = dispatch_and_wait(c['session'], c['live'], prompt, args.wait_seconds)
            prop_id = push_to_inbox(res, status, analysis, today_str)
            return res, status, prop_id

        now_ts = time.time()
        with ThreadPoolExecutor(max_workers=3) as pool:
            futs = [pool.submit(process_selected, r) for r in selected]
            for fut in as_completed(futs):
                try:
                    res, status, prop_id = fut.result()
                    for k in res['item_keys']:
                        state.setdefault('seen', {})[k] = now_ts
                    print(f'  -> 已处理 TOP {res.get("rank")} {res["company"]["session"]}: score={res["signal_score"]}, status={status}, inbox={prop_id}')
                except Exception as err:
                    print(f'  -> 处理失败: {err}', file=sys.stderr)

        save_state(state)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
