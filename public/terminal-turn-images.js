import { createRemoteImages, safeImageSource } from './remote-images.js?v=2';

export function bindTerminalTurnImages({ host, getSession, getToken, api }) {
  const strip = host.querySelector('.terminal-turn-image-strip');
  const retry = host.querySelector('button');
  let renderer, sessionKey, target, revision, knownTurnId, shownTurn, shownImages;
  let timer, pending, dirty, sawImage;
  let remainingChecks = 0;
  let outputTail = '';
  const imageMarker = 'Viewed image';

  function clear() {
    strip.replaceChildren();
    renderer?.prune();
    host.hidden = true;
    retry.hidden = true;
    shownTurn = knownTurnId = shownImages = undefined;
  }

  async function read() {
    timer = null;
    if (!target || pending || document.hidden) return;
    dirty = false;
    const controller = pending = new AbortController();
    const params = new URLSearchParams({ provider: 'codex', threadId: target, latest: '1' });
    if (knownTurnId) params.set('knownTurnId', knownTurnId);
    try {
      const result = await api('/api/agent-turn-images?' + params, { signal: controller.signal });
      if (pending !== controller) return;
      retry.hidden = true;
      if (result.unchanged) { host.hidden = !strip.childElementCount; return; }
      knownTurnId = result.settled ? result.turnId : null;
      // Auto-display only owner-authenticated local images, without contacting external hosts.
      const refs = result.images.filter(ref => safeImageSource(ref.url, location.origin)?.local);
      const signature = JSON.stringify([result.turnId, refs.map(ref => ref.url)]);
      if (shownImages !== signature) {
        if (shownTurn !== result.turnId) host.open = true;
        shownTurn = result.turnId;
        shownImages = signature;
        strip.replaceChildren();
        renderer?.prune();
        if (refs.length) {
          renderer ||= createRemoteImages({ root: strip, getToken });
          strip.append(...refs.map(ref => renderer.figure(ref)));
        }
      }
      host.hidden = !refs.length;
    } catch {
      if (pending !== controller) return;
      if (sawImage || strip.childElementCount) {
        clear();
        host.open = true;
        host.hidden = retry.hidden = false;
      }
    } finally {
      if (pending === controller) {
        pending = null;
        if (dirty) schedule();
        // The TUI can announce view_image before Codex persists the tool item.
        else if (remainingChecks && !strip.childElementCount) {
          remainingChecks--;
          schedule(1_200);
        }
      }
    }
  }
  function schedule(delay = 350) {
    dirty = true;
    if (!timer && !pending && !document.hidden) timer = setTimeout(read, delay);
  }
  function sync() {
    const session = getSession();
    const thread = session?.agent?.kind === 'codex' ? session.agent.id : null;
    const key = thread ? JSON.stringify([session.name, session.createdAt, thread]) : '';
    if (key !== sessionKey) {
      sessionKey = key;
      target = thread;
      clearTimeout(timer);
      pending?.abort();
      timer = pending = revision = null;
      dirty = sawImage = false;
      remainingChecks = 0;
      outputTail = '';
      clear();
    }
    if (!target) return;
    const busy = session.status === 'working';
    const next = busy ? 'working' : JSON.stringify([session.status, session.activityAt]);
    if (revision === next) return;
    revision = next;
    if (busy) {
      pending?.abort();
      pending = null;
      remainingChecks = 0;
      sawImage = false;
      clear();
    }
    schedule();
  }
  retry.addEventListener('click', () => schedule());
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { revision = null; sync(); }
  });
  function observeOutput(text) {
    if (!target) return;
    const joined = outputTail + text;
    outputTail = joined.slice(1 - imageMarker.length);
    if (!joined.includes(imageMarker)) return;
    sawImage = true;
    remainingChecks = 2;
    schedule();
  }
  return { sync, observeOutput };
}
