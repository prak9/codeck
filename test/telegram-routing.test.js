import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { routerProxyEnv, understandTelegram, validateRoute } from '../src/telegram-routing.js';
const sessions = [{ name: 'research', cwd: '/work/research', agent: { kind: 'codex', id: 'one' } },
  { name: 'report', cwd: '/work/report', agent: { kind: 'qodercli', id: 'two' } }];
const context = { text: '让 research 继续，看看 report 进展', sessions, selected: null };
const action = (kind, session = null, text = null, cwd = null, provider = null) => ({ kind, session, text, cwd, provider });
test('model plans resolve exact existing identities and preserve independent actions', () => {
  const route = validateRoute({ clarification: null, actions: [action('send', 'research', '继续当前任务'), action('status', 'report')] }, context);
  assert.equal(route.actions[0].target.threadId, 'one'); assert.equal(route.actions[1].target.threadId, 'two');
  assert.throws(() => validateRoute({ clarification: null, actions: [action('send', 'missing', 'go')] }, context));
});
test('clarification performs no actions and new tasks cannot invent directories or CLI providers', () => {
  assert.equal(validateRoute({ clarification: '你指哪个项目？', actions: [] }, context).actions.length, 0);
  assert.throws(() => validateRoute({ clarification: '哪个？', actions: [action('stop', 'research')] }, context));
  assert.throws(() => validateRoute({ clarification: null, actions: [action('create', null, 'work', '/invented')] }, context));
  assert.throws(() => validateRoute({ clarification: null, actions: [action('create', null, 'work', null, 'shell')] }, context));
  const route = validateRoute({ clarification: null, actions: [action('create', null, '研究 XX', '/work/research')] }, context);
  assert.equal(route.actions[0].provider, 'codex');
  const agyCreate = validateRoute({ clarification: null, actions: [action('create', null, '用 AGY 看下', '/work/research', 'agy')] }, context);
  assert.equal(agyCreate.actions[0].provider, 'agy');
});

test('routing resolves existing AGY sessions just like codex/claude/qodercli', () => {
  const agyContext = {
    text: '看看 quant-lead 进展',
    sessions: [{ name: 'quant-lead', cwd: '/home/x/py', agent: { kind: 'agy', id: 'agy-uuid-1' } }],
    selected: null,
  };
  const route = validateRoute({ clarification: null, actions: [action('status', 'quant-lead')] }, agyContext);
  assert.deepEqual(route.actions[0].target, { provider: 'agy', threadId: 'agy-uuid-1', tmuxSession: 'quant-lead' });
});

test('routerProxyEnv forwards Telegram proxy into CodexAppServer env while preserving NO_PROXY', () => {
  const base = { PATH: '/usr/bin', NO_PROXY: '127.0.0.1,localhost' };
  assert.equal(routerProxyEnv('', base), base);
  const proxied = routerProxyEnv('http://127.0.0.1:7890', base);
  assert.equal(proxied.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(proxied.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(proxied.NO_PROXY, '127.0.0.1,localhost');
});

test('understandTelegram supports explicit routerProvider=agy with proxy env and structured JSON schema', async () => {
  const agyContext = {
    text: '看看 quant-lead 和 invest-lead 进展',
    sessions: [
      { name: 'quant-lead', cwd: '/home/x/py', status: 'done', agent: { kind: 'agy', id: 'agy-uuid-q' } },
      { name: 'invest-lead', cwd: '/home/x/invest', status: 'done', agent: { kind: 'agy', id: 'agy-uuid-i' } },
    ],
    selected: null,
  };
  let seen;
  const route = await understandTelegram(agyContext, {
    routerProvider: 'agy',
    proxy: 'http://127.0.0.1:7890',
    spawnProcess: (command, args, options) => {
      seen = { command, args, options };
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify({
          status: 'SUCCESS',
          structured_output: {
            clarification: null,
            actions: [
              action('status', 'quant-lead'),
              action('status', 'invest-lead'),
            ],
          },
        }));
        child.emit('close', 0);
      });
      return child;
    },
  });
  assert.equal(seen.command, 'agy');
  assert.deepEqual(seen.args.slice(0, 6), ['--disable-slash-commands', '--effort', 'low', '--output-format', 'json', '--json-schema']);
  assert.equal(seen.args[7], '-p');
  assert.match(seen.args[8], /quant-lead/);
  assert.deepEqual(seen.options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(seen.options.env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(seen.options.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(route.clarification, null);
  assert.deepEqual(route.actions, [
    { kind: 'status', target: { provider: 'agy', threadId: 'agy-uuid-q', tmuxSession: 'quant-lead' } },
    { kind: 'status', target: { provider: 'agy', threadId: 'agy-uuid-i', tmuxSession: 'invest-lead' } },
  ]);
  await assert.rejects(
    understandTelegram(agyContext, { routerProvider: 'invalid' }),
    /不支持的 Telegram 路由 Provider/,
  );
  await assert.rejects(
    understandTelegram(agyContext, {
      routerProvider: 'agy',
      spawnProcess: () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => {
          child.stdout.end('not valid json');
          child.emit('close', 0);
        });
        return child;
      },
    }),
    /任务理解返回格式无效，未执行。/,
  );

  // Aborting understandWithAgy escalates to SIGKILL if child ignores SIGTERM
  const signals = [];
  let stuckChild;
  const controller = new AbortController();
  const abortPromise = understandTelegram(agyContext, {
    routerProvider: 'agy',
    signal: controller.signal,
    spawnProcess: () => {
      stuckChild = new EventEmitter();
      stuckChild.stdout = new PassThrough();
      stuckChild.stderr = new PassThrough();
      stuckChild.killed = false;
      stuckChild.exitCode = null;
      stuckChild.signalCode = null;
      stuckChild.kill = (sig) => {
        signals.push(sig);
        if (sig === 'SIGKILL') {
          stuckChild.signalCode = 'SIGKILL';
          stuckChild.emit('close', null, 'SIGKILL');
        }
      };
      queueMicrotask(() => {
        controller.abort();
        stuckChild.emit('error', Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
      return stuckChild;
    },
  });
  await assert.rejects(abortPromise);
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.ok(signals.includes('SIGKILL'), `expected SIGKILL escalation, got ${JSON.stringify(signals)}`);

  // Pre-aborted signal must short-circuit before spawning agy
  let spawned = false;
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    understandTelegram(agyContext, {
      routerProvider: 'agy',
      signal: preAborted.signal,
      spawnProcess: () => { spawned = true; throw new Error('should not spawn'); },
    }),
    /已取消/,
  );
  assert.equal(spawned, false);
});

test('validateRoute accepts an absolute cwd supplied in earlier clarification answers', () => {
  const multiTurnContext = {
    text: '用 codex',
    sessions,
    selected: null,
    clarification: {
      original: '帮我新建一个分析任务',
      answers: ['目录在 /data/new-alpha-repo'],
    },
  };
  const route = validateRoute(
    { clarification: null, actions: [action('create', null, '帮我新建一个分析任务', '/data/new-alpha-repo', 'codex')] },
    multiTurnContext,
  );
  assert.equal(route.actions[0].kind, 'create');
  assert.equal(route.actions[0].cwd, '/data/new-alpha-repo');
});
