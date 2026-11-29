import { open, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

// AGY logs typed input before enqueueing it. A transcript turn can appear much later.
export async function agyInputCursor(file) {
  try {
    const { dev, ino, size } = await stat(file);
    return { file, dev, ino, size, since: Date.now() };
  } catch (error) {
    return error.code === 'ENOENT' ? { file, size: 0, since: Date.now() } : null;
  }
}

export async function observedAgyInput(cursor, threadId, text) {
  if (!cursor) return false;
  const limit = Buffer.byteLength(JSON.stringify(text)) + 64 * 1024;
  for (const wait of [0, 50, 150, 250]) {
    if (wait) await delay(wait);
    let handle;
    try {
      handle = await open(cursor.file, 'r');
      const { dev, ino, size } = await handle.stat();
      const length = size - cursor.size;
      if ((cursor.ino !== undefined && (dev !== cursor.dev || ino !== cursor.ino)) || length < 0 || length > limit) return false;
      if (!length) continue;
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, cursor.size);
      const lines = buf.toString('utf8', 0, bytesRead).split('\n');
      for (const line of lines.slice(0, -1)) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.conversationId === threadId && Number.isSafeInteger(row.timestamp)
          && row.timestamp >= cursor.since && row.display === text) return true;
      }
    } catch (error) {
      // The transcript still supplies confirmation when the optional history is unavailable.
      if (error.code !== 'ENOENT') return false;
    } finally { if (handle) await handle.close(); }
  }
  return false;
}
