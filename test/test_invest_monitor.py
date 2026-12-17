import importlib.util
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    'invest_monitor',
    Path(__file__).resolve().parent.parent / 'scripts/invest-monitor.py',
)
mod = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(mod)


def test_ambiguous_short_ticker_app_does_not_match_apple_or_generic_app():
    app = {'ticker': 'APP', 'aliases': ['AppLovin', 'APP']}
    assert mod.headline_mentions_company('Apple launches new app store policy', app) is False
    assert mod.headline_mentions_company('Best mobile app revenue beats estimates', app) is False
    assert mod.headline_mentions_company('AppLovin beats Q4 revenue estimates and raises guidance', app) is True
    assert mod.headline_mentions_company('Why (APP) Q4 earnings surprised Wall Street', app) is True


def test_clickbait_rejected_while_material_catalysts_pass():
    nvda = {'ticker': 'NVDA', 'aliases': ['NVIDIA', 'NVDA']}
    assert mod.classify_news_headline('3 Reasons to Buy NVIDIA Stock Before Earnings', nvda) is None
    assert mod.classify_news_headline('Is NVDA a Buy? Motley Fool Analysis on Revenue', nvda) is None
    assert mod.classify_news_headline('NVIDIA (NVDA) Stock Looks Undervalued On Its Earnings Power', nvda) is None
    assert mod.classify_news_headline('NVIDIA beats Q4 revenue estimates and raises Q1 guidance', nvda) == '业绩/指引'
    assert mod.classify_news_headline('US weighs new export control curb on NVIDIA AI chips', nvda) == '监管/政策/诉讼'

    ntla = {'ticker': 'NTLA', 'aliases': ['Intellia', 'NTLA']}
    assert mod.classify_news_headline("Intellia Wants To Be A Major Player. Why The Biotech's CEO Is Optimistic.", ntla) is None
    assert mod.classify_news_headline('FDA places clinical hold on Intellia Phase 3 trial', ntla) == '临床/FDA'

    rklb = {'ticker': 'RKLB', 'aliases': ['Rocket Lab', 'RKLB']}
    assert mod.classify_news_headline("Rocket Lab's $8 Billion Acquisition Just Received FCC Approval", rklb) == '监管/政策/诉讼'


def test_extract_turn_reply_prefers_inbox_summary_marker():
    thread = {
        'turns': [{
            'items': [{
                'type': 'agentMessage',
                'phase': 'final_answer',
                'text': '详细核验过程...\n\n【Inbox摘要】\n确认 8-K 公告上调指引 8%，LR≈2.5x，建议维持分批进攻姿态。',
            }]
        }]
    }
    assert mod.extract_turn_reply(thread) == '确认 8-K 公告上调指引 8%，LR≈2.5x，建议维持分批进攻姿态。'


def test_watchlist_discovers_new_invest_session_and_respects_disabled(tmp_path):
    wl = tmp_path / 'watchlist.json'
    wl.write_text('{"invest-intel": {"enabled": false}}', encoding='utf-8')
    live = [
        {'name': 'invest', 'agent': {'kind': 'agy', 'id': 'x'}},
        {'name': 'invest-nvda', 'agent': {'kind': 'agy', 'id': 'y'}},
        {'name': 'invest-intel', 'agent': {'kind': 'agy', 'id': 'z'}},
        {'name': 'invest-meta', 'agent': {'kind': 'agy', 'id': 'm'}},
    ]
    companies = mod.load_or_sync_watchlist(live, watchlist_path=wl)
    names = [c['session'] for c in companies]
    assert names == ['invest-meta', 'invest-nvda']
    meta = next(c for c in companies if c['session'] == 'invest-meta')
    assert meta['ticker'] == 'META'
    assert meta['sec_ticker'] == 'META'
