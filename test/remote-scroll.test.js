import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  captureTranscriptAnchor,
  createTranscriptFollowController,
  restoreTranscriptAnchor,
  transcriptNearLatest,
  transcriptNeedsLatestButton,
} from '../public/remote-scroll.js';
import { applyAgentEvent } from '../public/agent-model.js';

const source = fs.readFileSync(new URL('../public/remote.js', import.meta.url), 'utf8');

function functionSource(name) {
  const start = source.search(new RegExp(`^function ${name}\\(`, 'm'));
  return start < 0 ? '' : source.slice(start, start + source.slice(start).search(/^}$/m) + 1);
}

test('remote transcript treats only the final 100px as the latest position', () => {
  assert.equal(transcriptNearLatest({ scrollHeight: 1_000, scrollTop: 801, clientHeight: 100 }), true);
  assert.equal(transcriptNearLatest({ scrollHeight: 1_000, scrollTop: 800, clientHeight: 100 }), false);
  assert.equal(transcriptNearLatest({ scrollHeight: 1_000, scrollTop: 900, clientHeight: 100 }), true);
});

test('the latest shortcut appears only for a scrolled-up conversation', () => {
  assert.equal(transcriptNeedsLatestButton({
    scrollHeight: 1_000, scrollTop: 300, clientHeight: 500,
  }, true), true);
  assert.equal(transcriptNeedsLatestButton({
    scrollHeight: 1_000, scrollTop: 500, clientHeight: 500,
  }, true), false);
  assert.equal(transcriptNeedsLatestButton({
    scrollHeight: 400, scrollTop: 0, clientHeight: 500,
  }, true), false);
  assert.equal(transcriptNeedsLatestButton({
    scrollHeight: 1_000, scrollTop: 300, clientHeight: 500,
  }, false), false);
});

test('the scroll shortcut batches visibility checks and moves focus to the latest transcript', () => {
  const transcript = {
    scrollHeight: 1_000,
    scrollTop: 200,
    clientHeight: 500,
    focused: false,
    focus(options) {
      this.focused = options?.preventScroll === true;
    },
  };
  const button = { hidden: true };
  const frames = [];
  const context = vm.createContext({
    state: { thread: { id: 'thread-1' } },
    transcriptScrollFrame: 0,
    transcriptNeedsLatestButton,
    requestAnimationFrame(callback) {
      frames.push(callback);
      return frames.length;
    },
    $(selector) {
      return selector === '#transcript' ? transcript : button;
    },
  });
  for (const name of [
    'syncTranscriptLatestButton', 'scheduleTranscriptLatestButtonSync', 'scrollTranscriptToLatest',
  ]) vm.runInContext(functionSource(name), context);

  context.scheduleTranscriptLatestButtonSync();
  context.scheduleTranscriptLatestButtonSync();
  assert.equal(frames.length, 1);
  frames.shift()();
  assert.equal(button.hidden, false);

  context.scrollTranscriptToLatest();
  assert.equal(transcript.scrollTop, 1_000);
  assert.equal(transcript.focused, true);
  assert.equal(button.hidden, true);
});

test('background turn and approval events do not force a reader away from history', () => {
  const renders = [];
  const state = { provider: 'codex', thread: { provider: 'codex', id: 'thread-1', turns: [] },
    approvals: new Map(), interactions: new Map() };
  const context = vm.createContext({ state, applyAgentEvent,
    messageTargetsCurrentThread: () => true, updateThreadActivity() {}, settleConfirmedDeliveries() {},
    scheduleThreadRender: force => renders.push(Boolean(force)),
  });
  vm.runInContext(functionSource('handleSocketMessage'), context);
  context.handleSocketMessage({ type: 'event', provider: 'codex', method: 'turn/started',
    params: { threadId: 'thread-1', turn: { id: 'new', status: 'inProgress', items: [] } } });
  context.handleSocketMessage({ type: 'approval', provider: 'codex', request: { id: 'approval', params: { threadId: 'thread-1' } } });
  context.handleSocketMessage({ type: 'interaction', provider: 'codex', request: { id: 'question', params: { threadId: 'thread-1' } } });
  assert.deepEqual(renders, [false, false, false], 'renderThread already follows automatically when near latest');
});

test('transcript anchor preserves exact viewport offset when turns are prepended or resized above the reader', () => {
  let turnTop = 120;
  const visibleNode = {
    isConnected: true,
    dataset: { turnId: 'turn-10' },
    getBoundingClientRect: () => ({ top: turnTop, bottom: turnTop + 300 }),
  };
  const offscreenAbove = {
    isConnected: true,
    dataset: { turnId: 'turn-9' },
    getBoundingClientRect: () => ({ top: -400, bottom: -50 }),
  };
  const transcript = {
    scrollTop: 400,
    scrollHeight: 1600,
    getBoundingClientRect: () => ({ top: 60 }),
  };
  const turnContainer = { children: [offscreenAbove, visibleNode] };

  const anchor = captureTranscriptAnchor(transcript, turnContainer);
  assert.equal(anchor.turnId, 'turn-10');
  assert.equal(anchor.top, 120);

  // Prepending 1500px of older turns pushes visibleNode down by 1500px
  turnTop = 1620;
  transcript.scrollHeight = 3100;
  assert.equal(restoreTranscriptAnchor(transcript, turnContainer, anchor), true);
  assert.equal(transcript.scrollTop, 1900, 'scrollTop shifts synchronously by exact anchor displacement');

  // Re-running after visibleNode is already back at top=120 is a no-op
  turnTop = 120;
  assert.equal(restoreTranscriptAnchor(transcript, turnContainer, anchor), false);
  assert.equal(transcript.scrollTop, 1900);
});

test('transcript follow controller prevents rubber-band snap-back when scrolling up near the bottom', () => {
  const follow = createTranscriptFollowController({ latestThreshold: 100, resumeThreshold: 16 });
  // Initially at bottom -> follows streaming updates
  assert.equal(follow.shouldFollow({ scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 }), true);

  // User starts scrolling up just 30px from bottom (still inside 100px threshold)
  follow.onUserScrollUp();
  assert.equal(follow.isPaused(), true);
  assert.equal(follow.shouldFollow({ scrollHeight: 2000, scrollTop: 1470, clientHeight: 500 }), false,
    'streaming must not snap the reader back to the bottom once they start scrolling up');

  // Programmatic anchor adjustments never unpause
  follow.onProgrammaticScroll({ scrollHeight: 3000, scrollTop: 2470, clientHeight: 500 });
  assert.equal(follow.isPaused(), true);

  // User scrolls back down all the way within 16px of bottom -> resumes auto-follow
  follow.onScroll({ scrollHeight: 3000, scrollTop: 2490, clientHeight: 500 });
  assert.equal(follow.isPaused(), false);
  assert.equal(follow.shouldFollow({ scrollHeight: 3000, scrollTop: 2490, clientHeight: 500 }), true);

  // Explicit scroll-up detected via scroll delta also pauses immediately
  follow.onScroll({ scrollHeight: 3000, scrollTop: 2450, clientHeight: 500 });
  assert.equal(follow.isPaused(), true);
  assert.equal(follow.shouldFollow({ scrollHeight: 3000, scrollTop: 2450, clientHeight: 500 }), false);

  // Clicking latest button or sending a message resumes auto-follow
  follow.onForceBottom();
  assert.equal(follow.isPaused(), false);

  // Shrinking bottom content (e.g. closing terminal-activity card) clamps scrollTop down
  // while remaining stays 0: must NOT falsely pause auto-follow!
  follow.onProgrammaticScroll({ scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 });
  follow.onScroll({ scrollHeight: 1800, scrollTop: 1300, clientHeight: 500 });
  assert.equal(follow.isPaused(), false);
  assert.equal(follow.shouldFollow({ scrollHeight: 1800, scrollTop: 1300, clientHeight: 500 }), true);

  // Programmatic anchor shift followed by delayed async scroll event preserves paused state
  follow.onUserScrollUp();
  follow.onProgrammaticScroll({ scrollHeight: 3500, scrollTop: 1900, clientHeight: 500 });
  follow.onScroll({ scrollHeight: 3500, scrollTop: 1900, clientHeight: 500 });
  assert.equal(follow.isPaused(), true);
});
