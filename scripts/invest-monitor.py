#!/usr/local/bin/python
"""Daily 06:00 investment monitor for Codeck `invest-*` sessions.

1. Dynamically discovers all live `invest-*` sessions via `codeck session list --json`
   and merges them with `~/.config/codeck/invest-watchlist.json`.
2. Screens each company over the last ~28h across high-signal primary sources:
   - Official SEC EDGAR filings (10-K/10-Q/20-F/8-K/6-K/SC 13D/424B*/etc.)
   - Official HKEX announcements via Eastmoney API (filtering routine boilerplate)
   - Yahoo Finance price & volume anomalies (|1d| >= 4.0% or |1d| >= 3.0% & vol >= 1.8x)
   - Yahoo Finance Headline RSS filtered strictly against clickbait & requiring catalyst match
3. For each company with material new signals (deduplicated via state.json):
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
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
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

HK_MATERIAL_KEYWORDS = (
    '业绩', '盈利', '盈喜', '盈警', '财报', '中期报告', '年度报告', '季度',
    '回购', '注销', '配售', '供股', '增持', '减持', '收购', '出售', '分拆',
    '合并', '私有化', '派息', '股息', '特别股息', '停牌', '复牌', '短暂停牌',
    '内幕消息', '重大', '监管', '处罚', '诉讼', '仲裁', '指引', '资本开支',
    '辞任', '委任首席', '行政总裁', '董事长', '战略合作', '关联交易', '须予披露',
)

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
    r'\bin focus:\b|\bstock market today\b|'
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

CATALYST_PATTERNS = [
    ('业绩/指引', re.compile(
        r'\b(?:posts?\s+(?:strong|weak|q[1-4]|quarterly|fy)|reports?\s+(?:q[1-4]|quarterly|earnings|results?)|'
        r'sees?\s+20\d\d\s+(?:earnings|revenue|eps|profit)|targets?\s+\$[\d.]+\s*(?:billion|million)\s+in\s+revenue|'
        r'(?:beats?|misses?|tops?)\s+(?:\S+\s+){0,3}(?:estimates?|expectations?|consensus)|'
        r'(?:cuts?|raises?|lowers?|lifts?)\s+(?:\S+\s+){0,2}(?:guidance|outlook|forecast)|'
        r'(?:revenue|earnings)\s+outlook\s+(?:trails?|tops?|beats?|misses?)|pre-?announc|profit\s+warning)\b|'
        r'业绩|财报|指引|盈警|盈喜', re.IGNORECASE)),
    ('监管/政策/诉讼', re.compile(
        r'\b(?:sec\b|doj\b|ftc\b|fcc\b|eu\s+(?:accepts?|fines?|probes?|charges?|approves?|blocks?)|'
        r'antitrust|tariff|tariffs|sanction|sanctions|export\s+(?:control|ban|curb|restrict)|'
        r'halts?\s+(?:china\s+)?shipments?|ban\b|banned|probe|investigat|lawsuit|sued\s+by|settlement|'
        r'fined\b|regulator|subpoena|monopoly|clears?\s+.{0,30}(?:acquisition|merger|deal)|'
        r'received\s+(?:fcc|ftc|doj|eu|regulatory)\s+approval)\b|'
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
        r'service\s+outage|data\s+breach|cyberattack|hacked|downgrades?|upgrades?|'
        r'price\s+target\s+(?:cut|slashed|raised)|chip\s+(?:order|ban|delay|talks?))\b|'
        r'大单|订单|产能|延期|召回|下调评级|上调评级|资本开支', re.IGNORECASE)),
]

# Short tickers that are also common English words must only match explicit ticker notation
# (or the company's full name in `aliases`), never arbitrary lowercase words.
AMBIGUOUS_SHORT_TICKERS = {'APP', 'ALL', 'NOW', 'LOW', 'CAR', 'RUN', 'FUN', 'MAN', 'NET', 'BOX', 'TWO', 'ONE'}

DEFAULT_WATCHLIST: dict[str, dict] = {
    'invest-adbe': {
        'name': 'Adobe', 'ticker': 'ADBE', 'yahoo': 'ADBE', 'sec_ticker': 'ADBE',
        'aliases': ['Adobe', 'ADBE'],
    },
    'invest-app': {
        'name': 'AppLovin', 'ticker': 'APP', 'yahoo': 'APP', 'sec_ticker': 'APP',
        'aliases': ['AppLovin'],
    },
    'invest-axp': {
        'name': 'American Express', 'ticker': 'AXP', 'yahoo': 'AXP', 'sec_ticker': 'AXP',
        'aliases': ['American Express', 'Amex', 'AXP'],
    },
    'invest-baba': {
        'name': 'Alibaba', 'ticker': 'BABA', 'yahoo': 'BABA', 'sec_ticker': 'BABA', 'hk_code': '09988',
        'aliases': ['Alibaba', 'BABA', '9988.HK', '阿里', '阿里巴巴'],
    },
    'invest-BKNG': {
        'name': 'Booking Holdings', 'ticker': 'BKNG', 'yahoo': 'BKNG', 'sec_ticker': 'BKNG',
        'aliases': ['Booking Holdings', 'Booking.com', 'BKNG'],
    },
    'invest-cbrs': {
        'name': 'Cerebras Systems', 'ticker': 'CBRS', 'yahoo': 'CBRS', 'sec_ticker': 'CBRS',
        'aliases': ['Cerebras', 'CBRS'],
    },
    'invest-gev': {
        'name': 'GE Vernova', 'ticker': 'GEV', 'yahoo': 'GEV', 'sec_ticker': 'GEV',
        'aliases': ['GE Vernova', 'GEV'],
    },
    'invest-google': {
        'name': 'Alphabet (Google)', 'ticker': 'GOOGL', 'yahoo': 'GOOGL', 'sec_ticker': 'GOOGL',
        'aliases': ['Alphabet', 'Google', 'GOOGL', 'GOOG', 'Waymo', 'DeepMind'],
    },
    'invest-hls': {
        'name': 'SK Hynix', 'ticker': 'SKHY', 'yahoo': 'SKHY', 'sec_ticker': 'SKHY', 'alt_yahoo': '000660.KS',
        'aliases': ['SK Hynix', 'SK hynix', 'SKHY', 'Hynix', '海力士'],
    },
    'invest-intel': {
        'name': 'Intel', 'ticker': 'INTC', 'yahoo': 'INTC', 'sec_ticker': 'INTC',
        'aliases': ['Intel', 'INTC'],
    },
    'invest-msft': {
        'name': 'Microsoft', 'ticker': 'MSFT', 'yahoo': 'MSFT', 'sec_ticker': 'MSFT',
        'aliases': ['Microsoft', 'MSFT', 'Azure'],
    },
    'invest-ntla': {
        'name': 'Intellia Therapeutics', 'ticker': 'NTLA', 'yahoo': 'NTLA', 'sec_ticker': 'NTLA',
        'aliases': ['Intellia', 'NTLA'],
    },
    'invest-ntra': {
        'name': 'Natera', 'ticker': 'NTRA', 'yahoo': 'NTRA', 'sec_ticker': 'NTRA',
        'aliases': ['Natera', 'NTRA', 'Signatera'],
    },
    'invest-nvda': {
        'name': 'NVIDIA', 'ticker': 'NVDA', 'yahoo': 'NVDA', 'sec_ticker': 'NVDA',
        'aliases': ['NVIDIA', 'Nvidia', 'NVDA'],
    },
    'invest-pdd': {
        'name': 'PDD Holdings', 'ticker': 'PDD', 'yahoo': 'PDD', 'sec_ticker': 'PDD',
        'aliases': ['PDD', 'Pinduoduo', 'Temu', '拼多多'],
    },
    'invest-qcom': {
        'name': 'Qualcomm', 'ticker': 'QCOM', 'yahoo': 'QCOM', 'sec_ticker': 'QCOM',
        'aliases': ['Qualcomm', 'QCOM'],
    },
    'invest-qsr': {
        'name': 'Restaurant Brands International', 'ticker': 'QSR', 'yahoo': 'QSR', 'sec_ticker': 'QSR',
        'aliases': ['Restaurant Brands', 'QSR', 'Burger King', 'Tim Hortons', 'Popeyes'],
    },
    'invest-rklb': {
        'name': 'Rocket Lab', 'ticker': 'RKLB', 'yahoo': 'RKLB', 'sec_ticker': 'RKLB',
        'aliases': ['Rocket Lab', 'RKLB'],
    },
    'invest-tencent': {
        'name': 'Tencent', 'ticker': '0700.HK', 'yahoo': '0700.HK', 'hk_code': '00700',
        'aliases': ['Tencent', '0700.HK', 'TCEHY', '腾讯'],
    },
    'invest-tsm': {
        'name': 'TSMC', 'ticker': 'TSM', 'yahoo': 'TSM', 'sec_ticker': 'TSM',
        'aliases': ['TSMC', 'Taiwan Semiconductor', 'TSM', '2330.TW', '台积电'],
    },
    'invest-uber': {
        'name': 'Uber', 'ticker': 'UBER', 'yahoo': 'UBER', 'sec_ticker': 'UBER',
        'aliases': ['Uber', 'UBER'],
    },
    'invest-unh': {
        'name': 'UnitedHealth Group', 'ticker': 'UNH', 'yahoo': 'UNH', 'sec_ticker': 'UNH',
        'aliases': ['UnitedHealth', 'UNH', 'Optum'],
    },
    'invest-zhy': {
        'name': '中国海洋石油 (CNOOC)', 'ticker': '0883.HK', 'yahoo': '0883.HK', 'hk_code': '00883',
        'aliases': ['CNOOC', '0883.HK', '中海油', '中国海洋石油'],
    },
    'invest-zxgj': {
        'name': '中芯国际 (SMIC)', 'ticker': '0981.HK', 'yahoo': '0981.HK', 'hk_code': '00981',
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
    elif '.' not in candidate_ticker:
        entry['sec_ticker'] = candidate_ticker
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
        if not sname.lower().startswith('invest-'):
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
            detail = f'{form} ({fdate})'
            if desc and desc.upper() != form:
                detail += f' · {desc}'
            if item_codes:
                detail += f' [Items: {item_codes}]'
            found.append({
                'key': item_key,
                'kind': 'sec_filing',
                'form': form,
                'date': fdate,
                'title': detail,
                'url': url,
            })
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
            found.append({
                'key': item_key,
                'kind': 'hkex_filing',
                'date': dt.astimezone(CST).strftime('%Y-%m-%d'),
                'title': title,
                'url': f'https://data.eastmoney.com/notices/detail/{hk_code}/{art_code}.html',
            })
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


def classify_news_headline(title: str, company: dict) -> str | None:
    if not title or CLICKBAIT_RE.search(title):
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
                found.append({
                    'key': item_key,
                    'kind': 'news',
                    'category': category,
                    'date': pub_dt.astimezone(CST).strftime('%m-%d %H:%M'),
                    'title': title,
                    'url': link,
                })
        except Exception:
            continue
    return found[:4]


def screen_company(
    company: dict,
    cik_map: dict[str, str],
    proxies: dict[str, str] | None,
    now_utc: datetime,
    lookback_hours: int,
    seen: set[str],
) -> dict:
    cutoff_utc = now_utc - timedelta(hours=lookback_hours)
    cutoff_sec_date = (now_utc - timedelta(hours=max(28, lookback_hours))).strftime('%Y-%m-%d')

    price = fetch_yahoo_price(company['yahoo'], proxies, now_utc)
    filings = []
    sec_tk = str(company.get('sec_ticker') or '').upper().strip()
    if sec_tk and sec_tk in cik_map:
        filings.extend(fetch_sec_filings(cik_map[sec_tk], proxies, cutoff_sec_date, seen))
    hk_code = str(company.get('hk_code') or '').strip()
    if hk_code:
        filings.extend(fetch_hk_announcements(hk_code, cutoff_utc, seen))
    news = fetch_yahoo_rss_news(company, proxies, cutoff_utc, seen)

    price_alert = None
    if price and price['age_hours'] <= 36.0:
        abs_chg = abs(price['change_pct'])
        if abs_chg >= 4.0 or (abs_chg >= 3.0 and price['vol_ratio'] >= 1.8):
            pkey = f'price:{company["ticker"]}:{price["trade_date"]}'
            if pkey not in seen:
                price_alert = {
                    'key': pkey,
                    'kind': 'price_move',
                    'date': price['trade_date'],
                    'title': f'股价异动 {price["change_pct"]:+.2f}%（收 {price["price"]} {price["currency"]}，成交量 {price["vol_ratio"]:.1f}x 近5日均量）',
                }

    triggers = []
    if filings:
        triggers.append(f'{len(filings)}份官方公告')
    if price_alert:
        triggers.append(f'涨跌{price["change_pct"]:+.1f}%')
    if news:
        triggers.append(f'{len(news)}条重点新闻')

    item_keys = [f['key'] for f in filings] + [n['key'] for n in news] + ([price_alert['key']] if price_alert else [])
    return {
        'company': company,
        'price': price,
        'price_alert': price_alert,
        'filings': filings,
        'news': news,
        'triggers': triggers,
        'item_keys': item_keys,
        'important': bool(filings or price_alert or news),
    }


def build_analysis_prompt(result: dict, today_str: str) -> str:
    c = result['company']
    lines = [
        f'【每日 06:00 投研自动监控 · {today_str}】检测到 {c["name"]}（{c["ticker"]}）可能存在重要增量信息：',
        '',
    ]
    if result['price']:
        p = result['price']
        lines.append(
            f'- 最新行情（{p["trade_date"]}）：{p["price"]} {p["currency"]}，日涨跌 {p["change_pct"]:+.2f}%，量比 {p["vol_ratio"]:.1f}x'
        )
    if result['price_alert']:
        lines.append(f'- 触发行情异动：{result["price_alert"]["title"]}')
    for f in result['filings']:
        lines.append(f'- 官方公告：{f["title"]} | {f["url"]}')
    for n in result['news']:
        lines.append(f'- [{n["category"]}] {n["title"]} ({n["date"]}) | {n["url"]}')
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
    title = f'{today_str} · {c["name"]}（{c["ticker"]}）{trigger_tag}'

    signal_lines = []
    if result['price']:
        p = result['price']
        signal_lines.append(f'行情：{p["price"]} {p["currency"]}（{p["change_pct"]:+.2f}%，量比 {p["vol_ratio"]:.1f}x）')
    for f in result['filings']:
        signal_lines.append(f'公告：{f["title"]}')
    for n in result['news']:
        signal_lines.append(f'[{n["category"]}] {n["title"]}')

    summary_parts = [
        '【触发信号】\n' + '\n'.join(f'- {line}' for line in signal_lines[:6]),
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
    parser = argparse.ArgumentParser(description='Daily 06:00 monitor for Codeck invest-* sessions')
    parser.add_argument('--dry-run', action='store_true', help='Screen only; do not send to sessions, push Inbox, or update state')
    parser.add_argument('--no-dispatch', action='store_true', help='Skip sending to AGY sessions (still push to Inbox unless --dry-run)')
    parser.add_argument('--session', default='', help='Filter to a single invest-* session name')
    parser.add_argument('--lookback-hours', type=int, default=28, help='Lookback window in hours (default: 28)')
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
        seen_keys = set((state.get('seen') or {}).keys())

        live_sessions = (run_codeck(['session', 'list'], timeout=30).get('sessions') or [])
        companies = load_or_sync_watchlist(live_sessions)
        if args.session:
            companies = [c for c in companies if c['session'].lower() == args.session.lower()]
        if not companies:
            print(f'[{today_str}] 未找到可监控的 invest-* 会话')
            return 0

        cik_map = load_sec_cik_map(proxies)
        results = []
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {
                pool.submit(screen_company, c, cik_map, proxies, now_utc, args.lookback_hours, seen_keys): c
                for c in companies
            }
            for fut in as_completed(futs):
                results.append(fut.result())
        results.sort(key=lambda r: r['company']['session'].lower())

        important = [r for r in results if r['important']]
        print(f'[{now_cst().strftime("%Y-%m-%d %H:%M:%S CST")}] 扫描完成：{len(results)} 家公司，触发重要信息 {len(important)} 家')
        for r in results:
            c = r['company']
            p = r['price']
            pstr = f'{p["price"]} {p["currency"]} ({p["change_pct"]:+.2f}%, vol {p["vol_ratio"]:.1f}x)' if p else '无行情'
            flag = 'ALERT' if r['important'] else 'quiet'
            print(f'  [{flag:<5}] {c["session"]:<15} {c["ticker"]:<8} | {pstr:<34} | {", ".join(r["triggers"]) or "无重要动态"}')
            if r['important']:
                for f in r['filings']:
                    print(f'           - 公告: {f["title"]}')
                for n in r['news']:
                    print(f'           - [{n["category"]}] {n["title"]} ({n["date"]})')

        if args.dry_run or not important:
            return 0

        def process_important(res: dict) -> tuple[dict, str, str]:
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
            futs = [pool.submit(process_important, r) for r in important]
            for fut in as_completed(futs):
                try:
                    res, status, prop_id = fut.result()
                    for k in res['item_keys']:
                        state.setdefault('seen', {})[k] = now_ts
                    print(f'  -> 已处理 {res["company"]["session"]}: status={status}, inbox={prop_id}')
                except Exception as err:
                    print(f'  -> 处理失败: {err}', file=sys.stderr)

        save_state(state)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
