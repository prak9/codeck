const DEFAULT_LATEST_THRESHOLD = 100;
const DEFAULT_RESUME_THRESHOLD = 16;

function scrollMetric(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

export function transcriptNearLatest(metrics, threshold = DEFAULT_LATEST_THRESHOLD) {
  const remaining = Math.max(0,
    scrollMetric(metrics?.scrollHeight)
      - scrollMetric(metrics?.scrollTop)
      - scrollMetric(metrics?.clientHeight));
  return remaining < Math.max(0, scrollMetric(threshold));
}

export function transcriptNeedsLatestButton(metrics, hasThread) {
  const scrollHeight = scrollMetric(metrics?.scrollHeight);
  const clientHeight = scrollMetric(metrics?.clientHeight);
  return Boolean(hasThread && scrollHeight > clientHeight + 1 && !transcriptNearLatest(metrics));
}

// Capture the first turn intersecting the transcript viewport so any DOM mutation above
// the reader (paging earlier turns, progressive hydration, status banners) can compensate
// scrollTop synchronously before paint with zero visual jump.
export function captureTranscriptAnchor(transcript, turnContainer) {
  if (!transcript || !turnContainer?.children) return null;
  const viewportTop = transcript.getBoundingClientRect?.().top;
  if (!Number.isFinite(viewportTop)) return null;
  let visible = null;
  for (const node of turnContainer.children) {
    if (!node?.dataset?.turnId || typeof node.getBoundingClientRect !== 'function') continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > viewportTop) {
      visible = { turnId: node.dataset.turnId, node, top: rect.top };
      break;
    }
  }
  return {
    turnId: visible?.turnId || null,
    node: visible?.node || null,
    top: visible?.top ?? null,
    scrollHeight: scrollMetric(transcript.scrollHeight),
  };
}

export function restoreTranscriptAnchor(transcript, turnContainer, anchor) {
  if (!transcript || !anchor) return false;
  let retained = null;
  if (anchor.turnId && turnContainer?.children) {
    if (anchor.node?.isConnected && anchor.node.dataset?.turnId === anchor.turnId) {
      retained = anchor.node;
    } else {
      for (const node of turnContainer.children) {
        if (node?.dataset?.turnId === anchor.turnId) {
          retained = node;
          break;
        }
      }
    }
  }
  const delta = retained && Number.isFinite(anchor.top)
    ? retained.getBoundingClientRect().top - anchor.top
    : scrollMetric(transcript.scrollHeight) - anchor.scrollHeight;
  if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return false;
  transcript.scrollTop = Math.max(0, scrollMetric(transcript.scrollTop) + delta);
  return true;
}

// Prevent rubber-band snap-back when a reader begins scrolling up while output is still
// streaming near the bottom. Once upward scroll intent is observed, auto-follow stays
// paused until the reader explicitly returns to the bottom or triggers a forced scroll.
export function createTranscriptFollowController({
  latestThreshold = DEFAULT_LATEST_THRESHOLD,
  resumeThreshold = DEFAULT_RESUME_THRESHOLD,
} = {}) {
  let paused = false;
  let lastScrollTop = null;
  let lastScrollHeight = null;
  let expectedProgrammaticTop = null;

  return {
    isPaused: () => paused,
    onUserScrollUp() {
      paused = true;
      expectedProgrammaticTop = null;
    },
    onForceBottom() {
      paused = false;
      lastScrollTop = null;
      lastScrollHeight = null;
      expectedProgrammaticTop = null;
    },
    onProgrammaticScroll(metrics) {
      if (!metrics) return;
      const top = scrollMetric(metrics.scrollTop);
      lastScrollTop = top;
      lastScrollHeight = scrollMetric(metrics.scrollHeight);
      expectedProgrammaticTop = top;
    },
    onScroll(metrics) {
      const currentTop = scrollMetric(metrics?.scrollTop);
      const currentHeight = scrollMetric(metrics?.scrollHeight);
      if (expectedProgrammaticTop !== null && Math.abs(currentTop - expectedProgrammaticTop) <= 1.5) {
        expectedProgrammaticTop = null;
        lastScrollTop = currentTop;
        lastScrollHeight = currentHeight;
        return;
      }
      expectedProgrammaticTop = null;
      if (transcriptNearLatest(metrics, resumeThreshold)) {
        paused = false;
        lastScrollTop = currentTop;
        lastScrollHeight = currentHeight;
        return;
      }
      const heightShrank = lastScrollHeight !== null && currentHeight < lastScrollHeight
        ? lastScrollHeight - currentHeight
        : 0;
      const topDropped = lastScrollTop !== null ? lastScrollTop - currentTop : 0;
      // Only treat upward movement as user intent when it exceeds any layout-shrink clamp.
      if (topDropped > 2 && topDropped > heightShrank + 2) {
        paused = true;
      }
      lastScrollTop = currentTop;
      lastScrollHeight = currentHeight;
    },
    shouldFollow(metrics) {
      if (paused) return false;
      return transcriptNearLatest(metrics, latestThreshold);
    },
  };
}
