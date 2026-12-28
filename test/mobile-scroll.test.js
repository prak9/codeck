import test from 'node:test';
import assert from 'node:assert/strict';
import { bindMobileScroll } from '../public/mobile-scroll.js';

function touchEvent(type, touches) {
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  return event;
}

function createGesture(options = {}) {
  const container = new EventTarget();
  let selectionStarts = 0;
  container.querySelector = () => { selectionStarts += 1; return null; };
  const terminal = {
    rows: 10,
    options: { fontSize: 16 },
    clearSelection() {},
    getSelection: () => '',
    hasSelection: () => false,
  };
  const cancel = bindMobileScroll(container, terminal, () => {}, {
    isMobile: () => true,
    longPressMs: 5,
    ...options,
  });
  return { cancel, container, selectionStarts: () => selectionStarts };
}

test('touchcancel clears a pending long press', async () => {
  const gesture = createGesture();
  gesture.container.dispatchEvent(touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]));
  gesture.container.dispatchEvent(touchEvent('touchcancel', []));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(gesture.selectionStarts(), 0);
  gesture.cancel();
});

test('one-finger panning while zoomed cannot turn into selection', async () => {
  const gesture = createGesture({ getViewportScale: () => 2 });
  gesture.container.dispatchEvent(touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]));
  gesture.container.dispatchEvent(touchEvent('touchmove', [{ clientX: 10, clientY: 20 }]));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(gesture.selectionStarts(), 0);
  gesture.cancel();
});

function selectionGesture(t, platform, tracking) {
  const document = new EventTarget();
  const mouseEvents = [];
  const frames = new Map();
  const scrolls = [];
  const target = new EventTarget();
  const container = new EventTarget();
  const terminal = {
    rows: 10,
    options: { fontSize: 16, macOptionClickForcesSelection: false },
    modes: { mouseTrackingMode: tracking ? 'drag' : 'none' },
    clearSelection() {}, getSelection: () => '', hasSelection: () => false,
  };
  const globals = {
    document, window: {}, navigator: { platform },
    MouseEvent: class extends Event {
      constructor(type, { bubbles, cancelable, ...init }) {
        super(type, { bubbles, cancelable });
        Object.assign(this, init);
      }
    },
    requestAnimationFrame: (callback) => { frames.set(1, callback); return 1; },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const previousGlobals = new Map();
  for (const [name, value] of Object.entries(globals)) {
    previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  const record = (event) => mouseEvents.push({
    type: event.type, shift: Boolean(event.shiftKey), alt: Boolean(event.altKey),
    macForcesSelection: terminal.options.macOptionClickForcesSelection,
  });
  target.addEventListener('mousedown', record);
  document.addEventListener('mousemove', record);
  document.addEventListener('mouseup', record);
  container.querySelector = (selector) => selector === '.xterm' ? target : { clientHeight: 200 };
  const cancel = bindMobileScroll(container, terminal, (rows) => scrolls.push(rows), {
    isMobile: () => true, getViewportScale: () => 1, longPressMs: 5,
  });
  t.after(() => {
    cancel();
    for (const [name, previous] of previousGlobals) {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    }
  });
  const touch = (type, points = [{ clientX: 20, clientY: 30 }]) => container.dispatchEvent(touchEvent(type, points));
  return { touch, terminal, mouseEvents, cancel, scrolls, frames };
}

for (const platform of ['Linux armv8l', 'iPhone', 'MacIntel']) {
  for (const tracking of [false, true]) {
    test(`long press forces only local selection on ${platform}, tracking=${tracking}`, async (t) => {
      const gesture = selectionGesture(t, platform, tracking);
      gesture.touch('touchstart');
      await new Promise((resolve) => setTimeout(resolve, 15));
      gesture.touch('touchmove', [{ clientX: 60, clientY: 70 }]);
      gesture.touch('touchend', []);
      const mac = platform === 'MacIntel';
      assert.deepEqual(gesture.mouseEvents, [
        { type: 'mousedown', shift: tracking && !mac, alt: tracking && mac, macForcesSelection: tracking && mac },
        { type: 'mousemove', shift: false, alt: false, macForcesSelection: false },
        { type: 'mouseup', shift: false, alt: false, macForcesSelection: false },
      ]);
      assert.equal(gesture.terminal.options.macOptionClickForcesSelection, false, 'desktop option must be restored');
      assert.deepEqual(gesture.scrolls, []);
    });
  }
}

test('a second finger and cancellation release selection without leaving Alt held', async (t) => {
  const gesture = selectionGesture(t, 'MacIntel', true);
  gesture.touch('touchstart');
  await new Promise((resolve) => setTimeout(resolve, 15));
  gesture.touch('touchstart', [{ clientX: 20, clientY: 30 }, { clientX: 80, clientY: 30 }]);
  gesture.touch('touchcancel', []);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(gesture.mouseEvents.map(({ type, alt }) => ({ type, alt })), [
    { type: 'mousedown', alt: true }, { type: 'mouseup', alt: false },
  ]);
  assert.equal(gesture.terminal.options.macOptionClickForcesSelection, false);
});

test('long press preserves an already enabled Mac selection option', async (t) => {
  const gesture = selectionGesture(t, 'MacIntel', true);
  gesture.terminal.options.macOptionClickForcesSelection = true;
  gesture.touch('touchstart');
  await new Promise((resolve) => setTimeout(resolve, 15));
  gesture.touch('touchend', []);
  assert.equal(gesture.terminal.options.macOptionClickForcesSelection, true);
  assert.equal(gesture.mouseEvents.at(-1).alt, false);
});

test('ordinary swipes still scroll and cancellation discards a queued scroll', async (t) => {
  const gesture = selectionGesture(t, 'Linux armv8l', true);
  gesture.touch('touchstart');
  gesture.touch('touchmove', [{ clientX: 20, clientY: 70 }]);
  for (const callback of gesture.frames.values()) callback();
  gesture.frames.clear();
  assert.deepEqual(gesture.scrolls, [2]);
  gesture.touch('touchmove', [{ clientX: 20, clientY: 110 }]);
  gesture.cancel();
  assert.equal(gesture.frames.size, 0);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(gesture.mouseEvents, []);
});

test('fast vertical swipe glides with momentum after touchend and stops immediately on touchstart', async (t) => {
  let clock = 100;
  const frames = new Map();
  let nextFrame = 1;
  const scrolls = [];
  const container = new EventTarget();
  container.querySelector = () => ({ clientHeight: 200 });
  const terminal = {
    rows: 10, options: { fontSize: 16 },
    clearSelection() {}, getSelection: () => '', hasSelection: () => false,
  };
  const prevRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  const prevCaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame');
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (cb) => { const id = nextFrame++; frames.set(id, cb); return id; },
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    configurable: true,
    value: (id) => frames.delete(id),
  });
  const cancel = bindMobileScroll(container, terminal, (rows) => scrolls.push(rows), {
    isMobile: () => true, getViewportScale: () => 1, longPressMs: 50, now: () => clock,
  });
  t.after(() => {
    cancel();
    if (prevRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', prevRaf);
    else delete globalThis.requestAnimationFrame;
    if (prevCaf) Object.defineProperty(globalThis, 'cancelAnimationFrame', prevCaf);
    else delete globalThis.cancelAnimationFrame;
  });

  const stepFrame = (advanceMs) => {
    clock += advanceMs;
    const pending = [...frames.entries()];
    frames.clear();
    for (const [, cb] of pending) cb();
  };

  container.dispatchEvent(touchEvent('touchstart', [{ clientX: 20, clientY: 100 }]));
  clock += 16;
  container.dispatchEvent(touchEvent('touchmove', [{ clientX: 20, clientY: 140 }]));
  clock += 16;
  container.dispatchEvent(touchEvent('touchmove', [{ clientX: 20, clientY: 180 }]));
  container.dispatchEvent(touchEvent('touchend', []));
  assert.ok(scrolls.length >= 1, 'drag rows flush immediately on lift');
  const beforeInertia = scrolls.reduce((sum, n) => sum + n, 0);
  assert.ok(frames.size > 0, 'fast swipe schedules inertial animation');
  stepFrame(16);
  stepFrame(16);
  const afterTwoFrames = scrolls.reduce((sum, n) => sum + n, 0);
  assert.ok(afterTwoFrames > beforeInertia, 'momentum emits additional scroll rows');

  // Touching down again immediately cancels remaining inertia.
  container.dispatchEvent(touchEvent('touchstart', [{ clientX: 20, clientY: 180 }]));
  assert.equal(frames.size, 0, 'touchstart cancels active momentum immediately');
});

test('horizontal-dominant edge swipe yields to drawer gestures without scrolling or stopping propagation', async (t) => {
  const scrolls = [];
  const container = new EventTarget();
  container.querySelector = () => ({ clientHeight: 200 });
  const terminal = {
    rows: 10, options: { fontSize: 16 },
    clearSelection() {}, getSelection: () => '', hasSelection: () => false,
  };
  const cancel = bindMobileScroll(container, terminal, (rows) => scrolls.push(rows), {
    isMobile: () => true, getViewportScale: () => 1, longPressMs: 50,
  });
  t.after(cancel);

  let stopped = false;
  const moveEvent = (x, y) => {
    const ev = touchEvent('touchmove', [{ clientX: x, clientY: y }]);
    ev.stopPropagation = () => { stopped = true; };
    return ev;
  };
  container.dispatchEvent(touchEvent('touchstart', [{ clientX: 24, clientY: 200 }]));
  container.dispatchEvent(moveEvent(60, 206));
  container.dispatchEvent(moveEvent(180, 218));
  assert.deepEqual(scrolls, [], 'horizontal swipe must not scroll terminal');
  assert.equal(stopped, false, 'horizontal swipe must not stopPropagation and hijack drawer drag');
});
