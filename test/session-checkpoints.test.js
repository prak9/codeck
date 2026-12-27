import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCheckpoints } from '../src/session-checkpoints.js';
test('progress and attention survive restart, cannot leak into a replacement session, and reads do not send inputs', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoints-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  let store = await createCheckpoints(file);
  const session = { name: 'research', createdAt: 1, agent: { id: 'thread', kind: 'codex' }, status: 'working' };
  await store.observe([session]);
  await store.set(session, { text: '复现完成，正在验证', attention: true });
  await store.observe([{ ...session, status: 'done' }]);
  assert.equal(store.get(session).attention.kind, 'review');
  const id = store.get(session).attention.id;
  store = await createCheckpoints(file);
  assert.equal(store.get(session).text, '复现完成，正在验证');
  await store.ack(session, 'stale');
  assert.equal(store.get(session).attention.id, id);
  await store.ack(session, id);
  assert.equal(store.get(session).attention, null);
  assert.equal(store.get({ ...session, createdAt: 2 }), null);
});
test('cold idle is not a result; questions persist until resolved even when acknowledged', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoints-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = await createCheckpoints(path.join(dir, 'state.json'));
  const session = { name: 'x', createdAt: 1, agent: { id: 't', kind: 'qodercli' }, status: 'done' };
  await store.observe([session]); assert.equal(store.get(session)?.attention, null);
  const waiting = { ...session, agent: { ...session.agent, question: { id: 'q' } } };
  await store.observe([waiting]);
  const id = store.get(waiting).attention.id;
  await store.ack(waiting, id); assert.equal(store.get(waiting).attention.kind, 'question');
  await store.observe([session]); assert.equal(store.get(session).attention, null);
});

test('failed turns notify once; reading does not fabricate completion or replay old failures', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'checkpoints-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const store=await createCheckpoints(path.join(dir,'state.json'));
 const session={name:'failed',createdAt:1,agent:{id:'t',kind:'codex'},status:'done'};
 await store.observe([session]);
 const turn={id:'turn1',status:'failed'};await store.observeTurn(session,turn);
 assert.equal(store.get(session).attention.kind,'failed');
 await store.ack(session,store.get(session).attention.id);await store.observeTurn(session,turn);
 assert.equal(store.get(session).attention,null);
});

test('progress survives temporary identity loss and is archived explicitly for a new task', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'progress-record-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const file=path.join(dir,'state.json'),store=await createCheckpoints(file);
 const s={name:'research',createdAt:1,agent:{kind:'codex',id:'thread'},status:'working'};
 await store.set(s,{text:'正在验证',progress:{goal:'修复消息',verified:'复现完成',current:'回归中',next:'部署',needsUser:'',evidence:[{label:'验证页面',url:'/pages/example'}]}});
 const unknown={...s,agent:{kind:'codex',id:null}};await store.observe([unknown]);
 assert.equal(store.get(unknown).text,'正在验证');assert.equal(store.get(unknown).stale,true);
 assert.equal(store.get(s).progress.goal,'修复消息');
 const other={...s,agent:{kind:'codex',id:'new-thread'}};await store.observe([other]);assert.equal(store.get(other).stale,true);
 await store.observeTurn(s,{id:'failed-old',status:'failed'});
 await store.set(s,{text:'新目标',newTask:true,progress:{goal:'新任务'}});
 await store.observeTurn(s,{id:'failed-old',status:'failed'});assert.equal(store.get(s).attention,null,'new tasks do not replay an old failure notification');
 assert.equal(store.get(s).progress.verified,undefined);
 const saved=JSON.parse(await fs.readFile(file,'utf8'));assert.equal(saved.research.archives.at(-1).progress.goal,'修复消息');
 assert.equal((await createCheckpoints(file)).get(s).progress.goal,'新任务');
 assert.equal(store.get({...s,createdAt:2}),null);
});

test('progress links reject unsafe schemes and needs-user survives ordinary running updates', async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'progress-links-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const store=await createCheckpoints(path.join(dir,'state.json'));const s={name:'work',createdAt:1,agent:{kind:'codex',id:'t'},status:'working'};
 assert.throws(()=>store.set(s,{text:'x',progress:{evidence:[{label:'bad',url:'javascript:alert(1)'}]}}));
 assert.throws(()=>store.set(s,{text:'x',progress:{needsUser:'确认口径',sourceTurnId:{id:'421'}}}), /来源轮次/);
 await store.set(s,{text:'需要判断',progress:{needsUser:'选择验收口径',sourceTurnId:'421'}});await store.observe([s]);assert.equal(store.get(s).attention.kind,'review');
 await store.ack(s,store.get(s).attention.id);assert.equal(store.get(s).progress.needsUser,'选择验收口径');
 assert.equal((await createCheckpoints(path.join(dir,'state.json'))).get(s).progress.sourceTurnId, '421');
 await store.set(s,{text:'已选口径',progress:{verified:'验收口径已确认'}});
 assert.equal(store.get(s).progress.sourceTurnId, undefined);
});

test('rename preserves checkpoint even when target name has a stale dead entry', async t => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-rename-'));
 t.after(() => fs.rm(dir, { recursive: true, force: true }));
 const file = path.join(dir, 'state.json');
 const store = await createCheckpoints(file);
 const deadTarget = { name: 'joelead', createdAt: 100, agent: { kind: 'codex', id: 'old-dead' } };
 const activeSrc = { name: 'joe', createdAt: 200, agent: { kind: 'agy', id: 'live-agy' } };
 await store.set(deadTarget, { text: '旧死会话便签', progress: { goal: '旧目标1' } });
 await store.set(deadTarget, { text: '旧死会话新任务', newTask: true, progress: { goal: '旧目标2' } });
 await store.set(activeSrc, { text: '活跃会话便签', progress: { goal: '盯期货日报' } });
 await store.rename('joe', 'joelead', activeSrc);
 const renamed = { ...activeSrc, name: 'joelead' };
 assert.equal(store.get(renamed)?.text, '活跃会话便签');
 assert.equal(store.get(renamed)?.progress?.goal, '盯期货日报');
 assert.equal(store.get(activeSrc), null);
 const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
 assert.ok(persisted.joelead.archives.some((a) => a.progress?.goal === '旧目标1'), 'existing archives on overwritten name must be preserved');
});

test('checkpoint saved under pending agent.id === null is adopted as non-stale when the session exposes its real thread id', async t => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-adopt-'));
 t.after(() => fs.rm(dir, { recursive: true, force: true }));
 const file = path.join(dir, 'state.json');
 const store = await createCheckpoints(file);
 const pending = { name: 'alpha', createdAt: 2000, agent: { kind: 'codex', id: null }, status: 'working' };
 await store.set(pending, { text: '交接初始化', attention: true, progress: { goal: '推进核心重构' } });

 const live = { name: 'alpha', createdAt: 2000, agent: { kind: 'codex', id: 'thread-real' }, status: 'working' };
 assert.equal(store.get(live)?.text, '交接初始化');
 assert.equal(store.get(live)?.stale, false);
 assert.equal(store.get(live)?.progress?.goal, '推进核心重构');

 await store.observe([{ ...live, status: 'done' }]);
 assert.equal(store.get(live)?.attention?.kind, 'review');

 await store.set(live, { text: '交接后进展' });
 const reloaded = await createCheckpoints(file);
 assert.equal(reloaded.get(live)?.stale, false);
 assert.equal(reloaded.get(live)?.text, '交接后进展');
 const differentThread = { name: 'alpha', createdAt: 2000, agent: { kind: 'codex', id: 'thread-other' }, status: 'done' };
 assert.equal(reloaded.get(differentThread)?.stale, true);
});

test('checkpoints cap archives, prune stale inactive sessions/stubs, and skip cloning on unchanged observe()', async t => {
 const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-bounds-'));
 t.after(() => fs.rm(dir, { recursive: true, force: true }));
 const file = path.join(dir, 'state.json');
 let clock = Date.parse('2026-12-27T00:00:00Z');
 const store = await createCheckpoints(file, { now: () => clock });

 const active = { name: 'active', createdAt: 100, agent: { kind: 'agy', id: 'id-1' }, status: 'done' };
 for (let i = 0; i < 10; i += 1) {
  await store.set(active, { text: `task-${i}`, newTask: i > 0 });
 }
 const oldDead = { name: 'old-dead', createdAt: 101, agent: { kind: 'agy', id: 'id-old' }, status: 'done' };
 await store.set(oldDead, { text: 'ancient' });
 const stubDead = { name: 'stub-dead', createdAt: 102, agent: { kind: 'agy', id: 'id-stub' }, status: 'done' };
 await store.observe([active, stubDead]);

 // Advance 31 days and observe only active session: archives capped at 5, old-dead & stub-dead pruned
 clock += 31 * 24 * 60 * 60 * 1000;
 await store.observe([active]);
 const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
 assert.equal(persisted.active.archives.length, 5);
 assert.equal(Object.hasOwn(persisted, 'old-dead'), false);
 assert.equal(Object.hasOwn(persisted, 'stub-dead'), false);

 // Unchanged observe() must short-circuit without rewriting file
 const mtimeBefore = (await fs.stat(file)).mtimeMs;
 await new Promise(r => setTimeout(r, 15));
 await store.observe([active]);
 const mtimeAfter = (await fs.stat(file)).mtimeMs;
 assert.equal(mtimeAfter, mtimeBefore);

 // Concurrent observe([working]) + observe([done]) while initial disk state is 'done' must linearize
 // and not skip the second transition against stale uncommitted state.
 await store.set(active, { text: '并发状态转换', attention: true });
 await store.observe([active]);
 await Promise.all([
  store.observe([{ ...active, status: 'working' }]),
  store.observe([{ ...active, status: 'done' }]),
 ]);
 assert.equal(store.get(active)?.attention?.kind, 'review');
 const finalPersisted = JSON.parse(await fs.readFile(file, 'utf8'));
 assert.equal(finalPersisted.active.status, 'idle');
});
