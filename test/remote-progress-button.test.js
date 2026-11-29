import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { checkpointLabel } from '../public/execution-status.js';

const source = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');
const start = source.indexOf('function threadRow(');
const rowSource = source.slice(start, source.indexOf('\nfunction sessionFolderIcon(', start));
function fixture(checkpoint = { text: '已建立基线' }) {
  let opened = 0, shown = 0;
  const thread = { id: 'thread', provider: 'codex', tmux: { name: 'research', checkpoint } };
  const dialog = { open: false, showModal() { shown++; this.open = true; } };
  const details = { open: false };
  const context = vm.createContext({
    workstation: null,
    state: { provider: 'codex', thread, sessionClosePending: false },
    isThreadActive: () => true, providerDetails: () => ({ glyph: 'C' }),
    threadExecutionState: () => 'idle', executionLabel: () => '已就绪', timeAgo: () => '',
    checkpointLabel,
    element(tag, className, text) { return { tag, className, text, dataset: {}, children: [], events: {},
      append(...nodes) { this.children.push(...nodes); }, setAttribute() {},
      addEventListener(type, fn) { this.events[type] = fn; } }; },
    openListedThread: async () => { opened++; }, setLiveMessage() {},
    $: selector => selector === '#progressDialog' ? dialog : details,
  });
  vm.runInContext(rowSource, context);
  const root = context.threadRow(thread, 0);
  const nodes = [];
  const visit = node => { nodes.push(node); node.children.forEach(visit); }; visit(root);
  return { nodes, state: context.state, get opened() { return opened; }, get shown() { return shown; } };
}

test('opening the active session with keyboard or its summary never opens the note', async () => {
  const f = fixture();
  const row = f.nodes.find(node => node.className?.split(' ').includes('thread-row'));
  row.events.click({ detail: 0, target: { closest: () => null } });
  await new Promise(setImmediate);
  assert.equal(f.opened, 1); assert.equal(f.shown, 0);
});

test('the note has its own sibling button rather than a clickable text area inside the session button', async () => {
  const f = fixture();
  const row = f.nodes.find(node => node.className?.split(' ').includes('thread-row'));
  const button = f.nodes.find(node => node.className === 'thread-progress-button');
  assert.ok(button, 'a dedicated note button is required');
  assert.equal(button.tag, 'button'); assert.equal(row.children.includes(button), false);
  button.events.click(); await new Promise(setImmediate);
  assert.equal(f.opened, 1); assert.equal(f.shown, 1);
});

test('the Remote list shows the actual decision separately from runtime and retires it with its task', () => {
  const checkpoint = { text: '基线已建立', progress: { needsUser: '是否保留 sim.py 的已有修改？' } };
  const note = record => fixture(record).nodes.find(node => node.dataset.progressSummary);
  assert.match(note(checkpoint).text, /等你回答.*是否保留 sim.py 的已有修改/);
  assert.ok(fixture(checkpoint).nodes.some(node => node.text === '已就绪'));
  for (const record of [{ ...checkpoint, stale: true }, { ...checkpoint, progress: {} }]) {
    assert.doesNotMatch(note(record).text, /等你回答|sim.py/);
  }
});

test('a delayed note open cannot show a replacement thread under the same session name', async () => {
  const f = fixture();
  f.nodes.find(node => node.className === 'thread-progress-button').events.click();
  f.state.thread = { ...f.state.thread, id: 'other-thread' };
  await new Promise(setImmediate);
  assert.equal(f.shown, 0);
});
