import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_IOS_BUNDLE_ID = 'com.codeck.ios';
export const DEFAULT_IOS_GITHUB_REPO = 'prak9/codeck';
const GITHUB_CACHE_TTL_MS = 5 * 60_000;
const SAFE_IPA_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.ipa$/u;

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function compareVersions(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

function parseVersionFromTag(tag) {
  const match = String(tag || '').match(/(?:ios-)?v?(\d+\.\d+(?:\.\d+)?)/i);
  return match ? match[1] : null;
}

function parseBuildFromBody(body, fallback = 1) {
  const match = String(body || '').match(/build[:\s#-]+(\d+)/i);
  return match ? Number.parseInt(match[1], 10) : fallback;
}

function parseSha256FromBody(body) {
  const match = String(body || '').match(/sha256[:\s`]+([a-f0-9]{64})/i);
  return match ? match[1].toLowerCase() : null;
}

const SAFE_HOST_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/u;

function isLoopbackAddress(address) {
  return address === '127.0.0.1'
    || address === '::1'
    || address.startsWith('::ffff:127.');
}

function requestOrigin(req) {
  const remote = String(req?.socket?.remoteAddress || '').trim();
  const trustForwarded = isLoopbackAddress(remote);
  const rawProto = String(
    (trustForwarded ? req.headers['x-forwarded-proto'] : null) || req.protocol || 'https',
  ).split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
  const forwardedHost = trustForwarded
    ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
    : '';
  const directHost = String(req.headers.host || '').split(',')[0].trim();
  const host = (forwardedHost && SAFE_HOST_RE.test(forwardedHost))
    ? forwardedHost
    : (directHost && SAFE_HOST_RE.test(directHost))
      ? directHost
      : '127.0.0.1:4310';
  return `${proto}://${host}`;
}

export function buildOtaManifestPlist({ ipaUrl, bundleId = DEFAULT_IOS_BUNDLE_ID, version = '1.0.0', title = 'Codeck' }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key>
          <string>software-package</string>
          <key>url</key>
          <string>${escapeXml(ipaUrl)}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>
        <string>${escapeXml(bundleId)}</string>
        <key>bundle-version</key>
        <string>${escapeXml(version)}</string>
        <key>kind</key>
        <string>software</string>
        <key>title</key>
        <string>${escapeXml(title)}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;
}

export function buildAltStoreSource({ origin, bundleId = DEFAULT_IOS_BUNDLE_ID, releases = [], githubRepo = DEFAULT_IOS_GITHUB_REPO }) {
  const iconURL = `${origin}/app-icon.png`;
  const sourceURL = `${origin}/ios/source.json`;
  const versions = releases
    .filter(item => item?.version && item?.downloadUrl)
    .map(item => ({
      version: item.version,
      buildVersion: String(item.build || 1),
      date: item.publishedAt || new Date().toISOString(),
      localizedDescription: item.changelog || `Codeck iOS ${item.version}`,
      downloadURL: item.downloadUrl,
      size: Number(item.size) || 0,
      minOSVersion: item.minOSVersion || '17.0',
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
    }));
  const latest = versions[0] || null;

  return {
    name: 'Codeck iOS',
    identifier: `${bundleId}.source`,
    sourceURL,
    subtitle: 'Server Agent Desktop for iOS',
    description: 'Native SwiftUI client for Codeck — Unified Inbox, Remote Agent Chat, Approvals, and Workstation.',
    iconURL,
    tintColor: '#FF6B35',
    website: `https://github.com/${githubRepo}`,
    userinfo: {},
    apps: [
      {
        name: 'Codeck',
        bundleIdentifier: bundleId,
        appID: bundleId,
        developerName: 'Codeck',
        subtitle: '远程管理你的 Agent 会话与收件箱',
        localizedDescription: 'Codeck 原生 SwiftUI iOS 客户端：随时在手机上查看统一收件箱（Inbox）、一键批准派工、与 Codex / Claude Code / Qoder / AGY 对话、处理审批与查看发布页面。',
        iconURL,
        tintColor: '#FF6B35',
        category: 'developer',
        screenshotURLs: [],
        ...(latest ? {
          version: latest.version,
          versionDate: latest.date,
          versionDescription: latest.localizedDescription,
          downloadURL: latest.downloadURL,
          size: latest.size,
        } : {}),
        appPermissions: {
          entitlements: [],
          privacy: {
            NSFaceIDUsageDescription: '使用面容 ID 保护你的 Codeck 服务器访问令牌与会话。',
            NSLocalNetworkUsageDescription: '连接到同一局域网或内网中的 Codeck 服务器。',
            NSMicrophoneUsageDescription: '用于语音输入，将口述内容转写为 Agent 对话指令。',
            NSPhotoLibraryUsageDescription: '用于选择截图或照片上传到 Codeck 会话。',
            NSSpeechRecognitionUsageDescription: '用于实时语音识别，将你的语音转为文字草稿。',
          },
        },
        versions,
      },
    ],
    news: [],
  };
}

export function renderMobileInstallPage({ origin, release, githubRepo = DEFAULT_IOS_GITHUB_REPO }) {
  const sourceUrl = release.altstoreSourceUrl || `${origin}/ios/source.json`;
  const sidestoreUrl = `sidestore://source?url=${encodeURIComponent(sourceUrl)}`;
  const altstoreUrl = `altstore://source?url=${encodeURIComponent(sourceUrl)}`;
  const hasDownload = Boolean(release.downloadUrl);
  const badge = release.version ? `v${release.version} (Build ${release.build || 1})` : '等待首次云端构建';
  const notes = release.changelog || '包含统一收件箱（Inbox）、Proposed Task 一键批准派工、原生对话模式、自签证书指纹信任与在线更新检查。';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Codeck iOS · 安装与在线升级</title>
<style>
  :root{color-scheme:dark;--bg:#151517;--card:#1e1e22;--line:#ffffff18;--ink:#f5f5f7;--muted:#9b9ba1;--accent:#ff6b35;}
  *{box-sizing:border-box}
  body{margin:0;padding:24px 16px max(32px,env(safe-area-inset-bottom));background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif}
  main{max-width:560px;margin:0 auto;display:grid;gap:16px}
  .hero{display:flex;align-items:center;gap:14px}
  .icon{width:58px;height:58px;border-radius:14px;background:var(--accent);display:grid;place-items:center;color:#fff;font:800 22px ui-monospace,Menlo,monospace;box-shadow:0 10px 26px #ff6b3536;flex:none}
  h1{margin:0;font-size:22px;letter-spacing:-.02em}
  .sub{margin:2px 0 0;color:var(--muted);font-size:13px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;display:grid;gap:12px}
  .pill{display:inline-flex;align-items:center;width:fit-content;padding:3px 10px;border-radius:999px;background:#ff6b351a;border:1px solid #ff6b3544;color:#ff946d;font-size:12px;font-weight:600}
  .btn{display:flex;align-items:center;justify-content:center;min-height:48px;padding:0 16px;border-radius:12px;border:1px solid var(--line);background:#ffffff0d;color:var(--ink);text-decoration:none;font-weight:600;font-size:15px;cursor:pointer}
  .btn.primary{background:var(--accent);border-color:transparent;color:#fff}
  .btn.disabled{opacity:.45;pointer-events:none}
  .meta{color:var(--muted);font-size:13px;margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
  code{display:block;padding:10px 12px;border-radius:10px;background:#0e0e10;border:1px solid var(--line);font:12px/1.5 ui-monospace,Menlo,monospace;word-break:break-all;color:#d8d8dc}
  ol{margin:0;padding-left:20px;display:grid;gap:8px;color:#d6d6da;font-size:14px}
</style>
</head>
<body>
<main>
  <header class="hero">
    <div class="icon">C/</div>
    <div>
      <h1>Codeck for iOS</h1>
      <p class="sub">原生 SwiftUI 客户端 · 支持在线升级</p>
    </div>
  </header>

  <section class="card">
    <span class="pill">${escapeHtml(badge)}</span>
    <p class="meta">${escapeHtml(notes)}</p>
    <a class="btn primary" href="${escapeHtml(sidestoreUrl)}">添加到 SideStore（推荐 · 在线升级）</a>
    <a class="btn" href="${escapeHtml(altstoreUrl)}">添加到 AltStore 更新源</a>
    <a class="btn${hasDownload ? '' : ' disabled'}" href="${escapeHtml(release.downloadUrl || '#')}">直接下载 .ipa（TrollStore / 自签工具）</a>
  </section>

  <section class="card">
    <strong>在线更新源地址（SideStore / AltStore）</strong>
    <code>${escapeHtml(sourceUrl)}</code>
    <p class="meta">GitHub 仓库：${escapeHtml(githubRepo)}${release.sha256 ? `\nSHA-256：${escapeHtml(release.sha256)}` : ''}</p>
  </section>

  <section class="card">
    <strong>无 Mac 安装与在线升级步骤</strong>
    <ol>
      <li>在 iPhone 安装 <b>SideStore</b>（免费 Apple ID，首次可用 Windows/Linux 电脑配对一次，之后全程 iPhone 本地 Wi-Fi 自动续签）。</li>
      <li>点击上方「添加到 SideStore」，安装 <b>Codeck</b>（单 Target，仅占 1 个 App ID）。</li>
      <li>打开 Codeck，填入你的服务器 HTTPS 地址与访问令牌；若使用自签证书，核对指纹后点一次「信任此证书」。</li>
      <li>后续每次发布新版本，Codeck 内「设置 → 在线升级」会提示更新，在 SideStore 点 <b>Update</b> 即可一键在线升级。</li>
    </ol>
  </section>
</main>
</body>
</html>`;
}

export function createMobileReleaseService({
  directory,
  githubRepo = process.env.CODECK_IOS_GITHUB_REPO || DEFAULT_IOS_GITHUB_REPO,
  bundleId = process.env.CODECK_IOS_BUNDLE_ID || DEFAULT_IOS_BUNDLE_ID,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const rootDir = path.resolve(directory);
  const manifestFile = path.join(rootDir, 'releases.json');
  let githubCache = { fetchedAt: 0, releases: [] };

  async function readLocalReleases() {
    try {
      const raw = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
      return Array.isArray(raw?.releases) ? raw.releases : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function saveLocalRelease(entry) {
    if (!entry || typeof entry !== 'object') throw Object.assign(new Error('发布参数无效'), { status: 400 });
    const version = String(entry.version || '').trim().replace(/^v/i, '');
    if (!/^\d+\.\d+(?:\.\d+)?$/u.test(version)) throw Object.assign(new Error('版本号需为 x.y.z 格式'), { status: 400 });
    const build = Number.isSafeInteger(Number(entry.build)) && Number(entry.build) > 0 ? Number(entry.build) : 1;
    const fileName = entry.fileName ? String(entry.fileName).trim() : null;
    if (fileName && !SAFE_IPA_RE.test(fileName)) throw Object.assign(new Error('IPA 文件名格式无效'), { status: 400 });
    const downloadUrl = entry.downloadUrl ? String(entry.downloadUrl).trim() : null;
    if (downloadUrl && !/^https:\/\/\S+$/u.test(downloadUrl)) throw Object.assign(new Error('下载地址必须是有效的 HTTPS URL'), { status: 400 });
    const altstoreSourceUrl = entry.altstoreSourceUrl ? String(entry.altstoreSourceUrl).trim() : null;
    if (altstoreSourceUrl && !/^https:\/\/\S+$/u.test(altstoreSourceUrl)) throw Object.assign(new Error('AltStore 源地址必须是有效的 HTTPS URL'), { status: 400 });
    if (!fileName && !downloadUrl) throw Object.assign(new Error('请提供 fileName 或 downloadUrl'), { status: 400 });

    const record = {
      version,
      build,
      minOSVersion: String(entry.minOSVersion || '17.0').trim(),
      changelog: String(entry.changelog || '').trim().slice(0, 4000),
      fileName,
      downloadUrl,
      altstoreSourceUrl,
      size: Number.isFinite(Number(entry.size)) ? Math.max(0, Math.floor(Number(entry.size))) : 0,
      sha256: entry.sha256 && /^[a-f0-9]{64}$/i.test(String(entry.sha256)) ? String(entry.sha256).toLowerCase() : null,
      publishedAt: entry.publishedAt || new Date(now()).toISOString(),
      source: 'local',
    };

    const existing = await readLocalReleases();
    const filtered = existing.filter(item => !(item.version === record.version && Number(item.build || 1) === record.build));
    const next = [record, ...filtered].slice(0, 20);
    await fs.mkdir(rootDir, { recursive: true, mode: 0o700 });
    const temp = `${manifestFile}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify({ releases: next }, null, 2), { mode: 0o600, encoding: 'utf8' });
      await fs.rename(temp, manifestFile);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {});
    }
    return record;
  }

  function parseSourceAssetReleases(data, fallbackSourceUrl, currentNow) {
    const apps = Array.isArray(data?.apps) ? data.apps : [];
    const appEntry = apps.find(a => a?.bundleIdentifier === bundleId) || apps[0];
    const versions = Array.isArray(appEntry?.versions) ? appEntry.versions : [];
    const parsed = [];
    for (const item of versions) {
      if (!item?.version || !item?.downloadURL) continue;
      const downloadUrl = String(item.downloadURL).trim();
      if (!/^https:\/\/\S+$/u.test(downloadUrl)) continue;
      const version = String(item.version).replace(/^v/i, '').trim();
      if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) continue;
      const build = Number.isFinite(Number(item.buildVersion)) ? Math.max(1, Math.floor(Number(item.buildVersion))) : 1;
      parsed.push({
        version,
        build,
        minOSVersion: String(item.minOSVersion || '17.0').trim(),
        changelog: String(item.localizedDescription || `Codeck iOS ${version}`).trim().slice(0, 4000),
        downloadUrl,
        altstoreSourceUrl: fallbackSourceUrl,
        size: Number(item.size) || 0,
        sha256: item.sha256 && /^[a-f0-9]{64}$/i.test(String(item.sha256)) ? String(item.sha256).toLowerCase() : null,
        publishedAt: item.date || new Date(currentNow).toISOString(),
        source: 'github',
      });
    }
    return parsed;
  }

  async function fetchGithubReleases({ force = false } = {}) {
    if (!githubRepo || !fetchImpl) return [];
    const currentNow = now();
    if (!force && githubCache.fetchedAt > 0 && currentNow - githubCache.fetchedAt < GITHUB_CACHE_TTL_MS) {
      return githubCache.releases;
    }
    const sourceAssetUrl = `https://github.com/${githubRepo}/releases/latest/download/altstore-source.json`;
    try {
      const assetRes = await fetchImpl(sourceAssetUrl, {
        headers: { Accept: 'application/json', 'User-Agent': 'codeck-server' },
        signal: AbortSignal.timeout(8_000),
      });
      if (assetRes.ok) {
        const assetJson = await assetRes.json();
        const parsedFromAsset = parseSourceAssetReleases(assetJson, sourceAssetUrl, currentNow);
        if (parsedFromAsset.length > 0) {
          githubCache = { fetchedAt: currentNow, releases: parsedFromAsset };
          return parsedFromAsset;
        }
      }
    } catch {
      // Fall through to GitHub Releases API when static source asset is unavailable.
    }
    try {
      const res = await fetchImpl(`https://api.github.com/repos/${githubRepo}/releases?per_page=10`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'codeck-server' },
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) return githubCache.releases;
      const list = await res.json();
      if (!Array.isArray(list)) return githubCache.releases;
      const parsed = [];
      for (const rel of list) {
        if (rel.draft) continue;
        const version = parseVersionFromTag(rel.tag_name);
        if (!version) continue;
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const ipa = assets.find(a => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.ipa'));
        if (!ipa?.browser_download_url) continue;
        parsed.push({
          version,
          build: parseBuildFromBody(rel.body, 1),
          minOSVersion: '17.0',
          changelog: String(rel.body || rel.name || '').trim().slice(0, 4000),
          downloadUrl: ipa.browser_download_url,
          altstoreSourceUrl: sourceAssetUrl,
          size: Number(ipa.size) || 0,
          sha256: parseSha256FromBody(rel.body),
          publishedAt: rel.published_at || rel.created_at || new Date(currentNow).toISOString(),
          tagName: rel.tag_name,
          releaseUrl: rel.html_url || null,
          source: 'github',
        });
      }
      githubCache = { fetchedAt: currentNow, releases: parsed };
      return parsed;
    } catch {
      return githubCache.releases;
    }
  }

  async function listReleases({ origin, force = false } = {}) {
    const [local, remote] = await Promise.all([readLocalReleases(), fetchGithubReleases({ force })]);
    const normalizedLocal = local.map(item => ({
      ...item,
      downloadUrl: item.downloadUrl || (item.fileName ? `${origin}/ios/releases/${encodeURIComponent(item.fileName)}` : null),
      altstoreSourceUrl: item.altstoreSourceUrl || `${origin}/ios/source.json`,
    }));
    const merged = [...normalizedLocal, ...remote];
    const seen = new Set();
    const deduped = [];
    for (const item of merged) {
      const key = `${item.version}#${item.build || 1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    return deduped.sort((a, b) => compareVersions(b.version, a.version) || ((b.build || 1) - (a.build || 1)));
  }

  async function latestRelease({ origin, force = false } = {}) {
    const releases = await listReleases({ origin, force });
    const latest = releases[0] || {
      version: null,
      build: 0,
      minOSVersion: '17.0',
      changelog: '',
      downloadUrl: null,
      altstoreSourceUrl: `https://github.com/${githubRepo}/releases/latest/download/altstore-source.json`,
      size: 0,
      sha256: null,
      publishedAt: null,
      source: 'none',
    };
    const altstoreSourceUrl = latest.altstoreSourceUrl || `${origin}/ios/source.json`;
    return {
      bundleId,
      githubRepo,
      ...latest,
      selfHostedSourceUrl: `${origin}/ios/source.json`,
      installPageUrl: `${origin}/ios/install`,
      altstoreSourceUrl,
      sidestoreAddUrl: `sidestore://source?url=${encodeURIComponent(altstoreSourceUrl)}`,
      altstoreAddUrl: `altstore://source?url=${encodeURIComponent(altstoreSourceUrl)}`,
      releases,
    };
  }

  async function resolveLocalIpaPath(fileName) {
    if (!SAFE_IPA_RE.test(fileName || '')) return null;
    try {
      const realRoot = await fs.realpath(rootDir);
      const target = path.resolve(realRoot, fileName);
      if (!target.startsWith(`${realRoot}${path.sep}`)) return null;
      const resolved = await fs.realpath(target);
      if (!resolved.startsWith(`${realRoot}${path.sep}`)) return null;
      const stat = await fs.stat(resolved);
      return stat.isFile() ? resolved : null;
    } catch {
      return null;
    }
  }

  return {
    bundleId,
    githubRepo,
    saveLocalRelease,
    listReleases,
    latestRelease,
    resolveLocalIpaPath,
  };
}

export function mountMobilePublicRoutes(app, service) {
  app.get('/ios/install', async (req, res, next) => {
    try {
      const origin = requestOrigin(req);
      const release = await service.latestRelease({ origin });
      res.set('Cache-Control', 'no-store');
      res.type('html').send(renderMobileInstallPage({ origin, release, githubRepo: service.githubRepo }));
    } catch (error) { next(error); }
  });

  app.get('/ios/source.json', async (req, res, next) => {
    try {
      const origin = requestOrigin(req);
      const releases = await service.listReleases({ origin });
      res.set('Cache-Control', 'no-store');
      res.json(buildAltStoreSource({ origin, bundleId: service.bundleId, releases, githubRepo: service.githubRepo }));
    } catch (error) { next(error); }
  });

  app.get('/ios/manifest.plist', async (req, res, next) => {
    try {
      const origin = requestOrigin(req);
      const latest = await service.latestRelease({ origin });
      if (!latest.downloadUrl) return res.status(404).type('text/plain').send('No iOS release available yet');
      res.set('Cache-Control', 'no-store');
      res.type('application/xml').send(buildOtaManifestPlist({
        ipaUrl: latest.downloadUrl,
        bundleId: service.bundleId,
        version: latest.version || '1.0.0',
      }));
    } catch (error) { next(error); }
  });

  app.get('/ios/releases/:file', async (req, res, next) => {
    try {
      const filePath = await service.resolveLocalIpaPath(req.params.file);
      if (!filePath) return res.status(404).json({ error: 'IPA 文件不存在' });
      res.download(filePath, req.params.file);
    } catch (error) { next(error); }
  });
}

export function mountMobileApiRoutes(app, service, { ownerOnly }) {
  app.get('/api/mobile/release', ownerOnly, async (req, res, next) => {
    try {
      const origin = requestOrigin(req);
      const data = await service.latestRelease({ origin, force: req.query.refresh === '1' });
      res.set('Cache-Control', 'private, no-store');
      res.json(data);
    } catch (error) { next(error); }
  });

  app.post('/api/mobile/release', ownerOnly, async (req, res, next) => {
    try {
      res.set('Cache-Control', 'private, no-store');
      const saved = await service.saveLocalRelease(req.body || {});
      res.status(201).json(saved);
    } catch (error) {
      if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: error.message });
      next(error);
    }
  });
}
