export function isEditableElement(target) {
  if (!target) return false;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export function resolveQuickDecisionShortcut(event) {
  if (!event || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (isEditableElement(event.target)) return null;
  const key = String(event.key || '');
  if (key === 'j' || key === 'J' || key === 'ArrowDown') return 'next';
  if (key === 'k' || key === 'K' || key === 'ArrowUp') return 'prev';
  if (key === 't' || key === 'T') return 'accept';
  if (key === 's' || key === 'S') return 'skip';
  return null;
}

export function clampDecisionIndex(index, total) {
  if (!Number.isFinite(total) || total <= 0) return -1;
  if (!Number.isFinite(index) || index < 0) return 0;
  if (index >= total) return total - 1;
  return Math.floor(index);
}

export function nextDecisionIndex(currentIndex, total, direction = 'next') {
  if (!Number.isFinite(total) || total <= 0) return -1;
  const current = clampDecisionIndex(currentIndex, total);
  if (direction === 'prev') return (current - 1 + total) % total;
  return (current + 1) % total;
}

export function classifyDiffLines(unifiedDiff) {
  return String(unifiedDiff || '')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      if (line.startsWith('+++') || line.startsWith('---')) return { kind: 'meta', text: line };
      if (line.startsWith('@@')) return { kind: 'hunk', text: line };
      if (line.startsWith('+')) return { kind: 'add', text: line };
      if (line.startsWith('-')) return { kind: 'del', text: line };
      return { kind: 'ctx', text: line };
    });
}
