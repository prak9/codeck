import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  FILING_DEFAULT_FOLDER,
  FILING_DEFAULT_MODEL,
  buildPythonScriptArgs,
  formatFilingResult,
  parseFilingArgs,
  runFilingCommand,
} from '../src/codeck-filing.js';
import { formatCliHelp } from '../src/codeck-client.js';

const exec = promisify(execFile);

test('parseFilingArgs and buildPythonScriptArgs validate options and default to neon-medium', () => {
  const listParsed = parseFilingArgs(['list', 'NVDA', '--form', '10-K', '--limit', '5', '--json']);
  assert.equal(listParsed.action, 'list');
  assert.equal(listParsed.ticker, 'NVDA');
  assert.deepEqual(buildPythonScriptArgs(listParsed), ['list', 'NVDA', '--form', '10-K', '--limit', '5', '--json']);

  const readParsed = parseFilingArgs(['read', 'NVDA', 'FY26-10K', '--full', '--section', 'item7']);
  assert.equal(readParsed.options.mode, 'full');
  assert.deepEqual(buildPythonScriptArgs(readParsed), [
    'read', 'NVDA', 'FY26-10K',
    '--mode', 'full',
    '--section', 'item7',
    '--model', FILING_DEFAULT_MODEL,
    '--json',
  ]);

  assert.throws(() => parseFilingArgs(['read', 'NVDA', '--full', '--mode', 'core']), /不能/);
  assert.throws(() => parseFilingArgs(['read']), /股票代码/);
  assert.throws(() => parseFilingArgs(['unknown', 'NVDA']), /用法/);
  assert.throws(() => parseFilingArgs(['list', 'NVDA', '--bad-flag']), /不支持/);
});

test('runFilingCommand wires invest script output into Outbox page publish and auto-links invest session', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-filing-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const htmlFile = path.join(dir, 'reader.html');
  const mdFile = path.join(dir, 'bilingual.md');
  await fs.writeFile(htmlFile, '<!DOCTYPE html><html><body>ok</body></html>', 'utf8');
  await fs.writeFile(mdFile, '# ok\n', 'utf8');

  const fakeFilingOutput = {
    ticker: 'NVDA',
    company: 'NVIDIA CORP',
    market: 'us',
    form: '10-K',
    period_key: 'FY2026-10K',
    report_date: '2026-01-25',
    filing_date: '2026-02-26',
    title: 'NVIDIA CORP（NVDA）10-K FY2026-10K 中英对照财报',
    source_key: 'filing:NVDA:FY2026-10K',
    revision: '2026-02-26-core',
    artifacts: { html_path: htmlFile, markdown_path: mdFile },
    stats: {
      sections: 16,
      selected_sections: 5,
      selected_prose_blocks: 120,
      translated_prose_blocks: 120,
      tables: 24,
      model: FILING_DEFAULT_MODEL,
      mode: 'core',
      cache_hits: 18,
      elapsed_sec: 12.5,
    },
  };

  const cliCalls = [];
  let scriptCapturedArgs = null;
  const res = await runFilingCommand(
    ['read', 'NVDA', 'FY26-10K'],
    {
      scriptPath: '/fake/read_filing.py',
      execScript: async (_script, pyArgs) => {
        scriptCapturedArgs = pyArgs;
        return fakeFilingOutput;
      },
      loadConnection: async () => ({ url: 'https://127.0.0.1:4310', token: 't' }),
      runCli: async (argv) => {
        cliCalls.push(argv);
        if (argv[0] === 'session' && argv[1] === 'list') {
          return { sessions: [{ name: 'invest-nvda' }, { name: 'dev' }] };
        }
        if (argv[0] === 'page' && argv[1] === 'publish') {
          return { id: 'source-abc1234567890def', url: '/pages/source-abc1234567890def' };
        }
        throw new Error(`unexpected call: ${argv.join(' ')}`);
      },
    },
  );

  assert.ok(scriptCapturedArgs.includes('gemini-4-neon-medium'));
  assert.equal(res.outbox.url, '/pages/source-abc1234567890def');
  assert.equal(res.outbox.folder, FILING_DEFAULT_FOLDER);
  assert.equal(res.outbox.session, 'invest-nvda');

  const publishCall = cliCalls.find(c => c[0] === 'page' && c[1] === 'publish');
  assert.ok(publishCall);
  assert.ok(publishCall.includes('--folder'));
  assert.ok(publishCall.includes('filings'));
  assert.ok(publishCall.includes('--session'));
  assert.ok(publishCall.includes('invest-nvda'));

  const text = formatFilingResult(res);
  assert.match(text, /\/pages\/source-abc1234567890def/);
  assert.match(text, /invest-nvda/);

  // --no-publish skips Outbox publish entirely
  let touchedPublish = false;
  const rawOnly = await runFilingCommand(
    ['read', 'NVDA', 'FY26-10K', '--no-publish'],
    {
      scriptPath: '/fake/read_filing.py',
      execScript: async () => fakeFilingOutput,
      loadConnection: async () => { touchedPublish = true; return {}; },
    },
  );
  assert.equal(touchedPublish, false);
  assert.equal(rawOnly.outbox, undefined);
});

test('codeck CLI exposes progressive help for filing domain without requiring client.json', async t => {
  assert.match(formatCliHelp(), /\bfiling\b/);
  assert.match(formatCliHelp('filing'), /gemini-4-neon-medium/);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-filing-help-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, CODECK_CLIENT_CONFIG: path.join(dir, 'missing.json') };
  const out = (await exec(process.execPath, ['scripts/codeck.mjs', 'filing', '--help'], { env })).stdout;
  assert.match(out, /codeck filing read/);
});
