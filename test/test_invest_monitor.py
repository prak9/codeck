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
        {'name': 'invest-lead', 'agent': {'kind': 'agy', 'id': 'lead-1'}},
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
    assert meta['benchmark'] == 'SPY'
    nvda = next(c for c in companies if c['session'] == 'invest-nvda')
    assert nvda['benchmark'] == 'SOXX'


def test_sector_beta_stripped_from_price_alerts():
    benchmarks = {
        'SOXX': {'symbol': 'SOXX', 'change_pct': 6.57, 'trade_date': '2026-12-16', 'age_hours': 20.0},
        'QQQ': {'symbol': 'QQQ', 'change_pct': 1.98, 'trade_date': '2026-12-16', 'age_hours': 20.0},
    }
    intc = {'ticker': 'INTC', 'benchmark': 'SOXX'}
    intc_price = {'price': 53.65, 'currency': 'USD', 'change_pct': 4.54, 'vol_ratio': 1.2, 'trade_date': '2026-12-16', 'age_hours': 20.0}
    enriched_intc, alert_intc = mod.evaluate_price_alert(intc, intc_price, benchmarks, set())
    assert enriched_intc['excess_pct'] == -2.03
    assert alert_intc is None

    qcom = {'ticker': 'QCOM', 'benchmark': 'SOXX'}
    qcom_price = {'price': 157.21, 'currency': 'USD', 'change_pct': 7.69, 'vol_ratio': 1.8, 'trade_date': '2026-12-16', 'age_hours': 20.0}
    enriched_qcom, alert_qcom = mod.evaluate_price_alert(qcom, qcom_price, benchmarks, set())
    assert enriched_qcom['excess_pct'] == 1.12
    assert alert_qcom is None

    cbrs = {'ticker': 'CBRS', 'benchmark': 'SOXX'}
    cbrs_price = {'price': 127.61, 'currency': 'USD', 'change_pct': 17.11, 'vol_ratio': 2.2, 'trade_date': '2026-12-16', 'age_hours': 20.0}
    enriched_cbrs, alert_cbrs = mod.evaluate_price_alert(cbrs, cbrs_price, benchmarks, set())
    assert enriched_cbrs['excess_pct'] == 10.54
    assert alert_cbrs is not None

    rklb = {'ticker': 'RKLB', 'benchmark': 'QQQ'}
    rklb_price = {'price': 53.79, 'currency': 'USD', 'change_pct': -5.66, 'vol_ratio': 3.2, 'trade_date': '2026-12-16', 'age_hours': 20.0}
    enriched_rklb, alert_rklb = mod.evaluate_price_alert(rklb, rklb_price, benchmarks, set())
    assert enriched_rklb['excess_pct'] == -7.64
    assert alert_rklb is not None


def test_source_tiering_and_weak_headline_filtering():
    assert mod.classify_news_source('https://www.trefis.com/stock/nvda/articles/1') == ('secondary', 'trefis.com')
    assert mod.classify_news_source('https://www.tikr.com/blog/tsm') == ('secondary', 'tikr.com')
    assert mod.classify_news_source('https://www.wsj.com/articles/test') == ('primary', 'wsj.com')
    assert mod.classify_news_source('https://finance.yahoo.com/m/abc/story.html') == ('primary', 'finance.yahoo.com')
    assert mod.classify_news_source('https://spacenews.com/rocket-lab-contract') == ('trade', 'spacenews.com')

    axp = {'ticker': 'AXP', 'aliases': ['American Express', 'Amex', 'AXP']}
    assert mod.classify_news_headline("Amex's Resy Restaurant-Reservation Platform Faces Service Outage", axp) is None

    baba = {'ticker': 'BABA', 'aliases': ['Alibaba', 'BABA']}
    assert mod.classify_news_headline('Alibaba Stocks Rise as EU Accepts AliExpress Plan to Fix Digital Rule Breaches', baba) is None

    googl = {'ticker': 'GOOGL', 'aliases': ['Alphabet', 'Google', 'GOOGL']}
    assert mod.classify_news_headline('Update: Alphabet, SpaceX, Anthropic Among AI Firms Sued by States Over Safety Concerns', googl) is None

    qcom = {'ticker': 'QCOM', 'aliases': ['Qualcomm', 'QCOM']}
    assert mod.classify_news_headline('Qualcomm wraps up acquisition of aiMotive from Stellantis', qcom) is None
    assert mod.classify_news_headline('Qualcomm Completed AiMotive Acquisition For Snapdragon Ride Integration', qcom) is None

    rklb = {'ticker': 'RKLB', 'aliases': ['Rocket Lab', 'RKLB']}
    assert mod.classify_news_headline('Rocket Lab Completes $8 Billion Iridium Acquisition', rklb) == '资本/并购/管理层'


def test_sec_materiality_and_6k_text_classification():
    assert mod.classify_sec_filing('8-K', '1.01,7.01,9.01', inspect_6k=False) == 'high'
    assert mod.classify_sec_filing('8-K', '2.02,9.01', inspect_6k=False) == 'high'
    assert mod.classify_sec_filing('8-K', '7.01,9.01', inspect_6k=False) == 'low'
    assert mod.classify_sec_filing('10-Q', '', inspect_6k=False) == 'high'

    skhy_rumor_6k = (
        'Response to Disclosure Inquiry (Rumors or Media Reports) '
        'The Company hereby clarifies that no matters have been determined as of the date hereof.'
    )
    assert mod.classify_6k_text(skhy_rumor_6k) == 'noise'

    tsm_director_6k = (
        'SIGNATURES By /s/ Wendell Huang Senior Vice President & Chief Financial Officer '
        'Election of Directors. The directors of TSMC Arizona Corporation remain unchanged.'
    )
    assert mod.classify_6k_text(tsm_director_6k) == 'noise'

    tsm_fab_6k = (
        'TSMC Announces Plan to Build and Operate an Advanced Semiconductor Fab in Texas '
        'investment plan utilizing 2-nanometer technology.'
    )
    assert mod.classify_6k_text(tsm_fab_6k) == 'high'


def test_secondary_only_news_scores_zero_and_top3_cap_never_pads():
    # Secondary-only recap (like Trefis on NVDA) must score 0 and drop news.
    nvda_res = {
        'company': {'session': 'invest-nvda', 'ticker': 'NVDA'},
        'price': {'change_pct': 3.41, 'excess_pct': -3.16, 'vol_ratio': 1.2},
        'price_alert': None,
        'filings': [],
        'news': [{
            'key': 'news:1', 'category': '监管/政策/诉讼', 'source_tier': 'secondary',
            'title': 'NVDA Halts China Shipments: How Much Revenue At Risk?',
        }],
    }
    score, _, retained = mod.score_company_signal(nvda_res)
    assert score == 0
    assert retained == []

    # Routine 8-K Item 7.01 alone must stay below min_score (never pads TOP 3 on quiet days).
    quiet_8k = {
        'company': {'session': 'invest-adbe', 'ticker': 'ADBE'},
        'price': {'change_pct': 0.5, 'excess_pct': 0.1, 'vol_ratio': 0.9},
        'price_alert': None,
        'filings': [{'key': 'sec:1', 'kind': 'sec_filing', 'form': '8-K', 'materiality': 'low'}],
        'news': [],
    }
    q_score, _, _ = mod.score_company_signal(quiet_8k)
    assert 0 < q_score < mod.DEFAULT_MIN_SCORE
    sel_quiet, cut_quiet, below_quiet = mod.select_top_signals(
        [{**quiet_8k, 'signal_score': q_score}], max_alerts=3, min_score=mod.DEFAULT_MIN_SCORE,
    )
    assert sel_quiet == []
    assert cut_quiet == []
    assert len(below_quiet) == 1

    # When 5 companies qualify, select_top_signals picks strictly TOP 3 ranked by signal_score.
    candidates = [
        {'company': {'session': f'invest-c{i}', 'ticker': f'C{i}'}, 'signal_score': sc, 'filings': [], 'news': [], 'price': {'excess_pct': 0.0}}
        for i, sc in enumerate([52, 125, 48, 108, 62])
    ]
    selected, cut, below = mod.select_top_signals(candidates, max_alerts=3, min_score=45)
    assert [r['company']['session'] for r in selected] == ['invest-c1', 'invest-c3', 'invest-c4']
    assert [r['rank'] for r in selected] == [1, 2, 3]
    assert [r['company']['session'] for r in cut] == ['invest-c0', 'invest-c2']
    assert below == []
