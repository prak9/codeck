import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotFeed } from '../src/snapshot-feed.js';

test('one snapshot load fans out to every subscriber and only changed values advance sequence', async () => {
  let value = { sessions: [{ name: 'codeck', status: 'done' }] };
  let loads = 0;
  const scheduled = [];
  const feed = createSnapshotFeed(async () => {
    loads += 1;
    return value;
  }, {
    epoch: 'epoch-1',
    intervalMs: 750,
    schedule: (callback) => {
      scheduled.push(callback);
      return callback;
    },
    cancel: () => {},
  });
  const first = [];
  const second = [];
  const unsubscribeFirst = feed.subscribe('sessions', (event) => first.push(event));
  const unsubscribeSecond = feed.subscribe('sessions', (event) => second.push(event));

  await feed.refresh('sessions');

  assert.equal(loads, 1);
  assert.deepEqual(first, [{ epoch: 'epoch-1', sequence: 1, snapshot: value }]);
  assert.deepEqual(second, first);
  assert.equal(scheduled.length, 1);

  await feed.refresh('sessions');
  assert.equal(loads, 2);
  assert.equal(first.length, 1);

  value = { sessions: [{ name: 'codeck', status: 'working' }] };
  await feed.refresh('sessions');
  assert.equal(first.at(-1).sequence, 2);
  assert.equal(second.at(-1).snapshot.sessions[0].status, 'working');

  unsubscribeFirst();
  unsubscribeSecond();
  feed.close();
});

test('snapshot feed coalesces concurrent refreshes and reports recoverable loader errors', async () => {
  let release;
  let fail = true;
  let loads = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const errors = [];
  const feed = createSnapshotFeed(async () => {
    loads += 1;
    await gate;
    if (fail) throw new Error('tmux unavailable');
    return { sessions: [] };
  }, {
    epoch: 'epoch-2',
    schedule: () => 1,
    cancel: () => {},
  });
  feed.subscribe('sessions', () => {}, (error) => errors.push(error.message));

  const first = feed.refresh('sessions');
  const concurrent = feed.refresh('sessions');
  release();
  await assert.rejects(first, /tmux unavailable/);
  await assert.rejects(concurrent, /tmux unavailable/);
  assert.equal(loads, 1);
  assert.deepEqual(errors, ['tmux unavailable']);

  fail = false;
  const recovered = await feed.refresh('sessions');
  assert.equal(recovered.sequence, 1);
  assert.deepEqual(recovered.snapshot, { sessions: [] });
  feed.close();
});

test('an idle resource drops its snapshot without resetting the stream sequence', async () => {
  let value = { turns: [{ id: 'turn-1' }] };
  const feed = createSnapshotFeed(() => value, {
    epoch: 'epoch-3', schedule: () => 1, cancel: () => {},
  });
  const first = [];
  const unsubscribe = feed.subscribe('thread-1', (event) => first.push(event));
  await feed.refresh('thread-1');
  unsubscribe();

  value = { turns: [{ id: 'turn-1' }, { id: 'turn-2' }] };
  const second = [];
  feed.subscribe('thread-1', (event) => second.push(event));
  await feed.refresh('thread-1');

  assert.equal(first[0].sequence, 1);
  assert.equal(second[0].sequence, 2);
  assert.equal(second[0].snapshot.turns.length, 2);
  feed.close();
});

test('a recovered feed republishes an unchanged snapshot after an error', async () => {
  let fail = false;
  const events = [];
  const errors = [];
  const snapshot = { sessions: [{ name: 'codeck' }] };
  const feed = createSnapshotFeed(async () => {
    if (fail) throw new Error('temporary failure');
    return snapshot;
  }, { epoch: 'epoch-4', schedule: () => 1, cancel: () => {} });
  feed.subscribe('sessions', (event) => events.push(event), (error) => errors.push(error.message));
  await feed.refresh('sessions');

  fail = true;
  await assert.rejects(feed.refresh('sessions'), /temporary failure/);
  fail = false;
  await feed.refresh('sessions');

  assert.deepEqual(errors, ['temporary failure']);
  assert.deepEqual(events.map((event) => event.sequence), [1, 2]);
  feed.close();
});

test('an invalidation during a load performs a fresh load instead of publishing stale state only', async () => {
  let releaseFirst;
  let loads = 0;
  let value = 'before';
  const firstLoad = new Promise((resolve) => { releaseFirst = resolve; });
  const events = [];
  const feed = createSnapshotFeed(async () => {
    loads += 1;
    const captured = value;
    if (loads === 1) await firstLoad;
    return { value: captured };
  }, { epoch: 'epoch-5', schedule: () => 1, cancel: () => {} });
  feed.subscribe('sessions', (event) => events.push(event));
  await Promise.resolve();
  assert.equal(loads, 1);
  value = 'after';
  const invalidated = feed.invalidate('sessions');
  releaseFirst();
  await invalidated;
  for (let attempt = 0; attempt < 20 && events.at(-1)?.snapshot.value !== 'after'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  assert.equal(loads, 2);
  assert.equal(events.length, 1);
  assert.equal(events.at(-1).snapshot.value, 'after');
  feed.close();
});

test('a fresh subscription skips in-flight stale reads, starts with a full base, then resumes deltas', async () => {
  let value = { text: 'x'.repeat(2000) };
  let gate;
  let release;
  const feed = createSnapshotFeed(async () => { const captured = value; await gate; return captured; }, {
    epoch: 'fresh', schedule: () => 1, cancel: () => {},
  });
  const existing = [];
  feed.subscribeFrom('thread', null, frame => existing.push(frame));
  await feed.refresh('thread');
  gate = new Promise(resolve => { release = resolve; });
  const oldRead = feed.refresh('thread');
  await Promise.resolve();
  const fresh = [];
  feed.subscribeFrom('thread', null, frame => fresh.push(frame), () => {}, { fresh: true });
  value = { text: `${value.text} new` };
  gate = null;
  release();
  await oldRead;
  await feed.refresh('thread');
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].kind, 'snapshot');
  assert.deepEqual(fresh[0].snapshot, value);
  assert.equal(existing.at(-1).kind, 'delta', 'existing subscribers retain their valid base');
  const base = fresh[0].sequence;
  value = { text: `${value.text} next` };
  await feed.refresh('thread');
  assert.equal(fresh.at(-1).kind, 'delta');
  assert.equal(fresh.at(-1).baseSequence, base);
  feed.close();
});

test('snapshot feed selects its next interval from the latest snapshot', async () => {
  let active = false;
  const delays = [];
  const feed = createSnapshotFeed(() => ({ active }), {
    intervalMs: (snapshot) => snapshot?.active ? 750 : 5_000,
    schedule: (callback, delay) => {
      delays.push(delay);
      return callback;
    },
    cancel: () => {},
  });
  feed.subscribe('sessions', () => {});
  await feed.refresh('sessions');
  assert.equal(delays.at(-1), 5_000);

  active = true;
  await feed.refresh('sessions');
  assert.equal(delays.at(-1), 750);
  feed.close();
});

test('snapshot feed can wake only matching subscribed resources', async () => {
  const loads = new Map();
  const feed = createSnapshotFeed((resource) => {
    loads.set(resource, (loads.get(resource) || 0) + 1);
    return { resource };
  }, { schedule: () => 1, cancel: () => {} });
  feed.subscribe('thread-1', () => {});
  feed.subscribe('thread-2', () => {});
  await Promise.all([feed.refresh('thread-1'), feed.refresh('thread-2')]);
  const before = new Map(loads);

  await feed.refreshSubscribed((resource) => resource === 'thread-2');

  assert.equal(loads.get('thread-1'), before.get('thread-1'));
  assert.equal(loads.get('thread-2'), before.get('thread-2') + 1);
  feed.close();
});

test('a cursor subscriber replays contiguous thread patches without another full snapshot', async () => {
  const initialText = 'x'.repeat(2_000);
  let value = { thread: { id: 'thread-1', turns: [{ id: 'turn-1', text: initialText }] } };
  const feed = createSnapshotFeed(() => value, {
    epoch: 'epoch-v2', intervalMs: 60_000, schedule: () => 1, cancel: () => {},
  });
  const live = [];
  const unsubscribe = feed.subscribeFrom('thread-1', null, (frame) => live.push(frame));
  await feed.refresh('thread-1');
  await Promise.resolve();
  assert.equal(live[0].kind, 'snapshot');
  const firstCursor = { epoch: live[0].epoch, sequence: live[0].sequence };

  value = { thread: { id: 'thread-1', turns: [{ id: 'turn-1', text: `${initialText} world` }] } };
  await feed.refresh('thread-1');
  assert.equal(live.at(-1).kind, 'delta');
  assert.equal(live.at(-1).baseSequence, firstCursor.sequence);
  unsubscribe();

  const resumed = [];
  feed.subscribeFrom('thread-1', firstCursor, (frame) => resumed.push(frame));
  await Promise.resolve();
  assert.deepEqual(resumed.map((frame) => frame.kind), ['delta', 'synchronized']);
  assert.equal(resumed[0].sequence, 2);
  assert.equal(resumed[1].sequence, 2);
  feed.close();
});

test('a cursor older than the bounded journal falls back to one current snapshot', async () => {
  let value = { value: 'one' };
  const feed = createSnapshotFeed(() => value, {
    epoch: 'epoch-gap', journalLimit: 1, intervalMs: 60_000,
    schedule: () => 1, cancel: () => {},
  });
  const live = [];
  const unsubscribe = feed.subscribeFrom('resource', null, (frame) => live.push(frame));
  await feed.refresh('resource');
  const staleCursor = { epoch: 'epoch-gap', sequence: 1 };
  value = { value: 'two' };
  await feed.refresh('resource');
  value = { value: 'three' };
  await feed.refresh('resource');
  unsubscribe();

  const resumed = [];
  feed.subscribeFrom('resource', staleCursor, (frame) => resumed.push(frame));
  await Promise.resolve();
  assert.deepEqual(resumed.map((frame) => frame.kind), ['snapshot', 'synchronized']);
  assert.equal(resumed[0].sequence, 3);
  assert.deepEqual(resumed[0].snapshot, value);
  feed.close();
});

test('an exact cursor resumes with synchronization only and remains resumable while retained', async () => {
  const feed = createSnapshotFeed(() => ({ value: 'stable' }), {
    epoch: 'epoch-current', intervalMs: 60_000, schedule: () => 1, cancel: () => {},
  });
  const initial = [];
  const unsubscribe = feed.subscribeFrom('resource', null, (frame) => initial.push(frame));
  await feed.refresh('resource');
  const cursor = { epoch: 'epoch-current', sequence: 1 };
  unsubscribe();
  assert.equal(feed.canResume('resource', cursor), true);

  const resumed = [];
  feed.subscribeFrom('resource', cursor, (frame) => resumed.push(frame));
  await Promise.resolve();
  assert.deepEqual(resumed.map((frame) => frame.kind), ['synchronized']);
  assert.equal(resumed[0].sequence, 1);
  feed.close();
});

test('a full frame resets the journal so it cannot evict newer deltas', async () => {
  // 会话列表的全量帧是增量帧的数倍大; 让它留在 journal 里只会把后面的增量帧
  // 挤出字节上限, 反而把本可续订的客户端逼回全量。
  let value = { list: [{ id: 'a', text: 'x' }] };
  const feed = createSnapshotFeed(async () => structuredClone(value), {
    intervalMs: 5, patchRatio: 0.9,
  });
  const frames = [];
  const stop = feed.subscribeFrom('resource', null, (frame) => frames.push(frame));
  await feed.refresh('resource');

  value = { list: [{ id: 'a', text: 'x' }, { id: 'b', text: 'y'.repeat(400) }] };
  await feed.refresh('resource');
  value = { list: [{ id: 'a', text: 'x+' }, { id: 'b', text: 'y'.repeat(400) }] };
  await feed.refresh('resource');

  const stats = feed.stats();
  assert.ok(stats.journal.resource >= 1, 'the journal keeps the frames after the last full one');
  stop();
  feed.close();
});

test('the feed counts full and delta frames so the saving is measurable', async () => {
  let value = { list: [{ id: 'a', text: 'x'.repeat(200) }] };
  const feed = createSnapshotFeed(async () => structuredClone(value), { intervalMs: 5 });
  const stop = feed.subscribeFrom('resource', null, () => {});
  await feed.refresh('resource');
  value = { list: [{ id: 'a', text: 'x'.repeat(200) + '!' }] };
  await feed.refresh('resource');

  const stats = feed.stats();
  assert.equal(stats.frames.snapshot.count, 1);
  assert.equal(stats.frames.delta.count, 1);
  assert.ok(stats.frames.snapshot.bytes > stats.frames.delta.bytes);
  stop();
  feed.close();
});

test('idle eviction of V2 subscribeFrom entries keeps sequence monotonic so reconnecting clients never drop snapshots or sync stale state', async () => {
  const { acceptStreamFrame } = await import('../public/stream-state.js');
  const timers = new Map();
  let nextTimerId = 1;
  let value = { version: 1, items: ['old-a'] };
  const feed = createSnapshotFeed(async () => structuredClone(value), {
    epoch: 'epoch-evict',
    intervalMs: 1000,
    retentionMs: 60_000,
    schedule: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    cancel: (id) => timers.delete(id),
  });

  // 1. Client A connects and receives snapshot(1)
  const framesA = [];
  const stopA = feed.subscribeFrom('sessions', null, (frame) => framesA.push(frame));
  await feed.refresh('sessions');
  await new Promise((resolve) => setImmediate(resolve));
  const cursorA = { epoch: 'epoch-evict', sequence: framesA.find((f) => f.kind === 'snapshot').sequence };
  assert.equal(cursorA.sequence, 1);

  // 2. Client A disconnects and >60s idle retention timer fires, evicting entry from `entries`
  stopA();
  const idleEntry = [...timers.entries()].find(([, t]) => t.ms === 60_000);
  assert.ok(idleEntry, 'idle retention timer must be scheduled');
  timers.delete(idleEntry[0]);
  idleEntry[1].fn();

  // 3. State changes while idle; Client B opens the resource and receives a fresh post-eviction snapshot
  value = { version: 2, items: ['new-b', 'new-c'] };
  const framesB = [];
  const stopB = feed.subscribeFrom('sessions', null, (frame) => framesB.push(frame));
  await feed.refresh('sessions');
  await new Promise((resolve) => setImmediate(resolve));
  const snapB = framesB.find((f) => f.kind === 'snapshot');
  assert.ok(snapB.sequence > cursorA.sequence, 'post-eviction snapshot sequence must exceed evicted sequence');

  // 4. Client A reconnects with pre-eviction cursorA -> must receive a full snapshot accepted by acceptStreamFrame, never stale synchronized
  const reconnectA = [];
  const stopA2 = feed.subscribeFrom('sessions', cursorA, (frame) => reconnectA.push(frame));
  await new Promise((resolve) => setImmediate(resolve));
  const firstFrame = reconnectA[0];
  assert.equal(firstFrame?.kind, 'snapshot', 'stale pre-eviction cursor must receive a full snapshot, not bare synchronized/delta');
  assert.deepEqual(firstFrame.snapshot, value);
  const accepted = acceptStreamFrame(cursorA, firstFrame, 'snapshot');
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.cursor.sequence, snapB.sequence);

  stopA2();
  stopB();
  feed.close();
});
