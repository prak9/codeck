export const SIDEBAR_HIDDEN_STORAGE_KEY = 'codeck-sidebar-hidden';

export function loadSidebarHidden(storage) {
  try {
    return storage?.getItem(SIDEBAR_HIDDEN_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveSidebarHidden(storage, hidden) {
  const next = Boolean(hidden);
  try {
    if (next) storage?.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, '1');
    else storage?.removeItem(SIDEBAR_HIDDEN_STORAGE_KEY);
  } catch {
    // Browser privacy modes can deny localStorage writes. Keep the toggle working for this page.
  }
  return next;
}

export function applySidebarHidden(root, hidden) {
  const next = Boolean(hidden);
  if (root?.dataset) {
    if (next) root.dataset.sidebar = 'hidden';
    else delete root.dataset.sidebar;
  }
  return next;
}

export function syncSidebarToggleButton(button, { expanded, mobile = false } = {}) {
  if (!button) return;
  const isExpanded = Boolean(expanded);
  const label = mobile
    ? (isExpanded ? '关闭会话列表' : '打开会话列表')
    : (isExpanded ? '隐藏左边栏' : '显示左边栏');
  button.setAttribute('aria-expanded', String(isExpanded));
  button.setAttribute('aria-label', label);
  button.title = label;
}

export function isSidebarToggleShortcut(event) {
  if (!event || event.isComposing || event.defaultPrevented) return false;
  const keyB = event.code === 'KeyB' || String(event.key || '').toLowerCase() === 'b';
  return keyB && Boolean(event.metaKey) && !event.ctrlKey && !event.altKey && !event.shiftKey;
}
