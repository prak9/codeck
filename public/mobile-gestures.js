/**
 * Native-feel mobile touch gesture helpers for Codeck Remote:
 *   1. Left-edge right-swipe to pull open sidebar drawer (with 1:1 finger tracking + velocity snap)
 *   2. Left-swipe inside open drawer / scrim to close smoothly
 *   3. Left-edge right-swipe on open Workstation panel (Inbox / Pages / Bot) to pop back
 *   4. Down-swipe on mobile dialog.sheet header (or scrolled-top body) to dismiss bottom sheets
 */

export const EDGE_SWIPE_ZONE_PX = 28;

export function isHorizontalSwipeIntent(dx, dy, { minDelta = 10 } = {}) {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  return absX >= minDelta && absX > absY * 1.25;
}

export function isVerticalSwipeDownIntent(dx, dy, { minDelta = 10 } = {}) {
  const absX = Math.abs(dx);
  return dy >= minDelta && dy > absX * 1.35;
}

export function computeDrawerDragOffset({ mode, dx, width }) {
  const safeWidth = Math.max(1, Number(width) || 300);
  if (mode === 'open') {
    const clampedDx = Math.max(0, Math.min(safeWidth, dx));
    return {
      translateX: clampedDx - safeWidth,
      progress: clampedDx / safeWidth,
    };
  }
  const clampedDx = Math.min(0, Math.max(-safeWidth, dx));
  return {
    translateX: clampedDx,
    progress: 1 + clampedDx / safeWidth,
  };
}

export function shouldCompleteSwipe({
  distance,
  velocityPxPerMs,
  dimension,
  distanceRatio = 0.28,
  velocityThreshold = 0.42,
}) {
  const dist = Math.max(0, Number(distance) || 0);
  const dim = Math.max(1, Number(dimension) || 300);
  const vel = Number(velocityPxPerMs) || 0;
  if (dist >= dim * distanceRatio) return true;
  if (dist >= 24 && vel >= velocityThreshold) return true;
  return false;
}

export function isInteractiveHorizontalScroller(target) {
  let node = target;
  while (node && node.nodeType === 1) {
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (node.classList?.contains?.('reply-table-scroll')
      || node.classList?.contains?.('ws-inbox-table-scroll')
      || node.classList?.contains?.('attachment-tray')) {
      return true;
    }
    if (tag === 'PRE' && node.scrollWidth > node.clientWidth + 4) return true;
    node = node.parentElement;
  }
  return false;
}

export function bindMobileDrawerGestures({
  drawer,
  scrim,
  isMobile,
  isOpen,
  onOpen,
  onClose,
  getActivePanel = () => null,
  onPanelBack = () => {},
  edgeZonePx = EDGE_SWIPE_ZONE_PX,
}) {
  if (!drawer || !scrim || typeof document === 'undefined') return () => {};

  let track = null;

  function clearInlineStyles() {
    drawer.classList.remove('dragging');
    scrim.classList.remove('dragging');
    drawer.style.transform = '';
    scrim.style.opacity = '';
    if (track?.panel) {
      track.panel.classList.remove('dragging');
      track.panel.style.transform = '';
      track.panel.style.boxShadow = '';
    }
  }

  function onTouchStart(event) {
    if (!isMobile() || event.touches.length !== 1) return;
    if (document.querySelector('dialog[open]')) return;
    const touch = event.touches[0];
    const open = isOpen();
    const target = event.target;

    if (open) {
      if (!drawer.contains(target) && target !== scrim) return;
      if (isInteractiveHorizontalScroller(target)) return;
      track = {
        mode: 'close',
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastTime: performance.now(),
        velocity: 0,
        active: false,
        width: drawer.getBoundingClientRect().width || 300,
        panel: null,
      };
      return;
    }

    if (touch.clientX > edgeZonePx) return;
    const panel = getActivePanel();
    if (panel) {
      track = {
        mode: 'panel-back',
        startX: touch.clientX,
        startY: touch.clientY,
        lastX: touch.clientX,
        lastTime: performance.now(),
        velocity: 0,
        active: false,
        width: panel.getBoundingClientRect().width || window.innerWidth || 360,
        panel,
      };
      return;
    }

    track = {
      mode: 'open',
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastTime: performance.now(),
      velocity: 0,
      active: false,
      width: drawer.getBoundingClientRect().width || 300,
      panel: null,
    };
  }

  function onTouchMove(event) {
    if (!track || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dx = touch.clientX - track.startX;
    const dy = touch.clientY - track.startY;
    const now = performance.now();
    const dt = Math.max(1, now - track.lastTime);
    track.velocity = (touch.clientX - track.lastX) / dt;
    track.lastX = touch.clientX;
    track.lastTime = now;

    if (!track.active) {
      if (Math.abs(dy) >= 12 && Math.abs(dy) >= Math.abs(dx)) {
        track = null;
        return;
      }
      if (!isHorizontalSwipeIntent(dx, dy, { minDelta: 10 })) return;
      if (track.mode === 'open' && dx <= 0) { track = null; return; }
      if (track.mode === 'panel-back' && dx <= 0) { track = null; return; }
      if (track.mode === 'close' && dx >= 0) { track = null; return; }
      track.active = true;
      if (track.mode === 'panel-back' && track.panel) {
        track.panel.classList.add('dragging');
      } else {
        drawer.classList.add('dragging');
        scrim.classList.add('dragging');
      }
    }

    if (event.cancelable) event.preventDefault();

    if (track.mode === 'panel-back' && track.panel) {
      const clamped = Math.max(0, Math.min(track.width, dx));
      track.panel.style.transform = `translate3d(${clamped}px, 0, 0)`;
      track.panel.style.boxShadow = clamped > 0 ? '-14px 0 36px rgba(0, 0, 0, 0.36)' : '';
      return;
    }

    const { translateX, progress } = computeDrawerDragOffset({
      mode: track.mode,
      dx,
      width: track.width,
    });
    drawer.style.transform = `translate3d(${translateX}px, 0, 0)`;
    scrim.style.opacity = String(Math.max(0, Math.min(1, progress)));
  }

  function finish() {
    if (!track) return;
    const current = track;
    if (!current.active) {
      track = null;
      return;
    }
    const dx = current.lastX - current.startX;
    clearInlineStyles();
    track = null;

    if (current.mode === 'open') {
      if (shouldCompleteSwipe({ distance: dx, velocityPxPerMs: current.velocity, dimension: current.width })) {
        onOpen();
      } else {
        onClose();
      }
    } else if (current.mode === 'close') {
      if (shouldCompleteSwipe({ distance: -dx, velocityPxPerMs: -current.velocity, dimension: current.width })) {
        onClose();
      } else {
        onOpen();
      }
    } else if (current.mode === 'panel-back') {
      if (shouldCompleteSwipe({ distance: dx, velocityPxPerMs: current.velocity, dimension: current.width, distanceRatio: 0.25 })) {
        onPanelBack();
      }
    }
  }

  function cancel() {
    if (!track) return;
    if (track.active) clearInlineStyles();
    track = null;
  }

  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchmove', onTouchMove, { passive: false });
  document.addEventListener('touchend', finish, { passive: true });
  document.addEventListener('touchcancel', cancel, { passive: true });

  return () => {
    document.removeEventListener('touchstart', onTouchStart);
    document.removeEventListener('touchmove', onTouchMove);
    document.removeEventListener('touchend', finish);
    document.removeEventListener('touchcancel', cancel);
  };
}

export function bindBottomSheetGestures({ isMobile, nonDismissibleIds = ['tokenDialog'] } = {}) {
  if (typeof document === 'undefined') return () => {};
  const blocked = new Set(nonDismissibleIds);
  let drag = null;

  function resetSheet(sheet) {
    if (!sheet) return;
    sheet.classList.remove('dragging');
    sheet.style.transform = '';
    sheet.style.opacity = '';
  }

  function onTouchStart(event) {
    if (!isMobile() || event.touches.length !== 1) return;
    const sheet = event.target?.closest?.('dialog.sheet[open]');
    if (!sheet || blocked.has(sheet.id)) return;
    const inHeader = Boolean(event.target?.closest?.('.sheet-head'));
    if (!inHeader) {
      for (let node = event.target; node && node !== document; node = node.parentElement) {
        if (node.scrollTop > 2) return;
        if (node === sheet) break;
      }
    }
    if (event.target?.closest?.('input, textarea, select')) return;

    const touch = event.touches[0];
    drag = {
      sheet,
      startX: touch.clientX,
      startY: touch.clientY,
      lastY: touch.clientY,
      lastTime: performance.now(),
      velocity: 0,
      active: false,
      height: sheet.getBoundingClientRect().height || 360,
    };
  }

  function onTouchMove(event) {
    if (!drag || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const dx = touch.clientX - drag.startX;
    const dy = touch.clientY - drag.startY;
    const now = performance.now();
    const dt = Math.max(1, now - drag.lastTime);
    drag.velocity = (touch.clientY - drag.lastY) / dt;
    drag.lastY = touch.clientY;
    drag.lastTime = now;

    if (!drag.active) {
      if (dy < -8 || Math.abs(dx) > Math.abs(dy)) {
        drag = null;
        return;
      }
      if (!isVerticalSwipeDownIntent(dx, dy, { minDelta: 12 })) return;
      drag.active = true;
      drag.sheet.classList.add('dragging');
    }

    if (event.cancelable) event.preventDefault();
    const clamped = Math.max(0, dy);
    drag.sheet.style.transform = `translate3d(0, ${clamped}px, 0)`;
    drag.sheet.style.opacity = String(Math.max(0.55, 1 - clamped / (drag.height * 1.6)));
  }

  function finish() {
    if (!drag) return;
    const current = drag;
    drag = null;
    if (!current.active) return;

    const dy = current.lastY - current.startY;
    resetSheet(current.sheet);
    if (shouldCompleteSwipe({ distance: dy, velocityPxPerMs: current.velocity, dimension: Math.min(current.height, 340), distanceRatio: 0.28 })) {
      const cancelEvent = new Event('cancel', { cancelable: true });
      if (current.sheet.dispatchEvent(cancelEvent)) {
        current.sheet.close('cancel');
      }
    }
  }

  function cancel() {
    if (!drag) return;
    const current = drag;
    drag = null;
    if (current.active) resetSheet(current.sheet);
  }

  document.addEventListener('touchstart', onTouchStart, { passive: true });
  document.addEventListener('touchmove', onTouchMove, { passive: false });
  document.addEventListener('touchend', finish, { passive: true });
  document.addEventListener('touchcancel', cancel, { passive: true });

  return () => {
    document.removeEventListener('touchstart', onTouchStart);
    document.removeEventListener('touchmove', onTouchMove);
    document.removeEventListener('touchend', finish);
    document.removeEventListener('touchcancel', cancel);
  };
}
