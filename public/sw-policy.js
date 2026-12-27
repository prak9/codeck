/**
 * Pure request-classification policy shared with public/sw.js and unit tests.
 * Strictly forbids caching any /api, /pages, /blackboards, /uploads, or non-GET traffic.
 */

export const SW_CACHE_NAME = 'codeck-static-v1';

const BLOCKED_PREFIXES = [
  '/api/',
  '/pages/',
  '/blackboards/',
  '/collectors/',
  '/uploads/',
  '/ios/',
  '/ws',
  '/agent',
];

const STATIC_EXACT_PATHS = new Set([
  '/app-icon.png',
  '/manifest.webmanifest',
]);

const VERSIONED_EXT_RE = /\.(?:js|mjs|css|woff2?|png|svg)$/i;

export function classifySwRequest({ method = 'GET', pathname = '/', search = '', mode = '' } = {}) {
  if (String(method || 'GET').toUpperCase() !== 'GET') return 'bypass';
  const cleanPath = String(pathname || '/');
  if (cleanPath === '/sw.js') return 'bypass';
  for (const prefix of BLOCKED_PREFIXES) {
    if (cleanPath.startsWith(prefix)) return 'bypass';
  }
  if (mode === 'navigate') {
    if (cleanPath === '/' || cleanPath === '/index.html' || cleanPath === '/remote' || cleanPath === '/remote.html') {
      return 'network-first-page';
    }
    return 'bypass';
  }
  if (STATIC_EXACT_PATHS.has(cleanPath)) return 'cache-first-static';
  if (cleanPath.startsWith('/fonts/')) return 'cache-first-static';
  if (cleanPath.startsWith('/vendor/') && VERSIONED_EXT_RE.test(cleanPath)) return 'cache-first-static';
  if (VERSIONED_EXT_RE.test(cleanPath) && /(?:^\?|&)v=[^&]+/.test(String(search || ''))) {
    return 'cache-first-static';
  }
  return 'bypass';
}

export function isCacheableStaticResponse({ status = 0, type = '', contentType = '' } = {}) {
  if (status !== 200) return false;
  if (type && type !== 'basic') return false;
  if (String(contentType || '').toLowerCase().includes('text/html')) return false;
  return true;
}

export function sanitizeOfflineActionUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    const allowed = new Set(['https:', 'http:', 'shortcuts:', 'alivpn:', 'shadowrocket:', 'wireguard:']);
    return allowed.has(parsed.protocol.toLowerCase()) ? parsed.href : '';
  } catch {
    return '';
  }
}
