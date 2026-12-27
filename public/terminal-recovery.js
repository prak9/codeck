// Recover transport/display failures, never a normal tmux detach or auth rejection.
export function bindTerminalRecovery(socket, reconnect, {
  page = document,
  window = globalThis.window,
  isOnline = () => globalThis.navigator?.onLine !== false,
  attempt = 0,
  maxAttempts = 6,
  baseDelayMs = 1_000,
  maxDelayMs = 30_000,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  let timer = null, eligible = false, stopped = false;
  let opened = socket?.readyState === 1;
  let exhausted = false;
  let currentAttempt = attempt;
  const delayMs = () => (currentAttempt <= 0
    ? baseDelayMs
    : Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(currentAttempt, 5))));
  const clear = () => {
    if (timer !== null) cancel(timer);
    timer = null;
  };
  const wake = () => {
    if (stopped || !eligible || page.hidden || !isOnline() || timer !== null) return;
    timer = schedule(() => {
      timer = null;
      if (stopped || !eligible || page.hidden || !isOnline()) return;
      eligible = false;
      reconnect({ opened, attempt: currentAttempt });
    }, delayMs());
  };
  const onOpen = () => { opened = true; };
  const onOnline = () => {
    if (exhausted && !stopped) {
      currentAttempt = 0;
      exhausted = false;
      eligible = true;
    }
    wake();
  };
  const recover = () => { eligible = true; wake(); };
  const close = event => {
    if (event.code === 1006 || event.code === 1001 || event.code === 4000
      || (event.code === 1011 && event.reason?.startsWith('终端显示同步超时'))) {
      if (!opened && (event.code === 1006 || event.code === 1001) && currentAttempt >= maxAttempts) {
        exhausted = true;
        eligible = false;
        clear();
        return;
      }
      recover();
    } else {
      exhausted = false;
      eligible = false;
      clear();
    }
  };
  socket.addEventListener('open', onOpen);
  socket.addEventListener('close', close);
  page.addEventListener('visibilitychange', wake);
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', onOnline);
  const stop = () => {
    stopped = true; clear();
    socket.removeEventListener('open', onOpen);
    socket.removeEventListener('close', close);
    page.removeEventListener('visibilitychange', wake);
    window.removeEventListener('pageshow', wake);
    window.removeEventListener('online', onOnline);
  };
  return { recover, stop };
}
