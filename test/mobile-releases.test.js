import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  compareVersions,
  createMobileReleaseService,
  mountMobileApiRoutes,
  mountMobilePublicRoutes,
} from '../src/mobile-releases.js';

test('compareVersions compares semver cleanly', () => {
  assert.equal(compareVersions('1.2.0', '1.1.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
  assert.equal(compareVersions('v2.0', '1.9.9'), 1);
});

test('mobile release service merges GitHub and local releases and serves AltStore source, plist, install page, and owner API', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mobile-rel-'));
  const service = createMobileReleaseService({
    directory: root,
    githubRepo: 'prak9/codeck',
    fetchImpl: async (url) => {
      if (String(url).includes('altstore-source.json')) return { ok: false, status: 404 };
      return {
        ok: true,
        json: async () => ([
          {
            tag_name: 'ios-v1.1.0',
            name: 'Codeck iOS 1.1.0',
            body: 'Build: 12\nSHA256: ' + 'a'.repeat(64) + '\n- Added Unified Inbox',
            published_at: '2026-12-17T02:00:00Z',
            html_url: 'https://github.com/prak9/codeck/releases/tag/ios-v1.1.0',
            assets: [
              { name: 'Codeck.ipa', size: 4_200_000, browser_download_url: 'https://github.com/prak9/codeck/releases/download/ios-v1.1.0/Codeck.ipa' },
              { name: 'altstore-source.json', size: 1200, browser_download_url: 'https://github.com/prak9/codeck/releases/download/ios-v1.1.0/altstore-source.json' },
            ],
          },
        ]),
      };
    },
  });

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountMobilePublicRoutes(app, service);
  mountMobileApiRoutes(app, service, { ownerOnly });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  // Owner API rejects share token
  assert.equal((await fetch(`${base}/api/mobile/release`, { headers: { Authorization: 'Bearer share' } })).status, 403);

  // Owner API returns GitHub release + SideStore URLs
  const relRes = await fetch(`${base}/api/mobile/release`, { headers: { Authorization: 'Bearer owner' } });
  assert.equal(relRes.status, 200);
  const rel = await relRes.json();
  assert.equal(rel.version, '1.1.0');
  assert.equal(rel.build, 12);
  assert.equal(rel.sha256, 'a'.repeat(64));
  assert.match(rel.sidestoreAddUrl, /^sidestore:\/\/source\?url=/);
  assert.equal(rel.altstoreSourceUrl, 'https://github.com/prak9/codeck/releases/latest/download/altstore-source.json');

  // Public AltStore/SideStore source JSON is valid and contains required v1+v2 fields
  const srcRes = await fetch(`${base}/ios/source.json`);
  assert.equal(srcRes.status, 200);
  const src = await srcRes.json();
  assert.equal(src.identifier, 'com.codeck.ios.source');
  assert.equal(src.sourceURL, `${base}/ios/source.json`);
  assert.equal(src.apps[0].bundleIdentifier, 'com.codeck.ios');
  assert.equal(src.apps[0].version, '1.1.0');
  assert.equal(src.apps[0].size, 4_200_000);
  assert.ok(Array.isArray(src.apps[0].screenshotURLs));
  assert.ok(src.apps[0].appPermissions?.privacy);
  assert.equal(src.apps[0].versions[0].version, '1.1.0');
  assert.equal(src.apps[0].versions[0].size, 4_200_000);

  // Public OTA manifest plist
  const plistRes = await fetch(`${base}/ios/manifest.plist`);
  assert.equal(plistRes.status, 200);
  const plist = await plistRes.text();
  assert.match(plist, /<string>com\.codeck\.ios<\/string>/);
  assert.match(plist, /Codeck\.ipa/);

  // Public install page renders SideStore CTA
  const installHtml = await (await fetch(`${base}/ios/install`)).text();
  assert.match(installHtml, /添加到 SideStore/);
  assert.match(installHtml, /v1\.1\.0/);

  // Local release overrides older remote release when newer
  await fs.writeFile(path.join(root, 'Codeck-1.2.0.ipa'), 'fake-ipa-bytes');
  const postRes = await fetch(`${base}/api/mobile/release`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '1.2.0', build: 20, fileName: 'Codeck-1.2.0.ipa', changelog: 'Local hotfix' }),
  });
  assert.equal(postRes.status, 201);
  const after = await (await fetch(`${base}/api/mobile/release`, { headers: { Authorization: 'Bearer owner' } })).json();
  assert.equal(after.version, '1.2.0');
  assert.equal(after.build, 20);
  assert.match(after.downloadUrl, /\/ios\/releases\/Codeck-1\.2\.0\.ipa$/);

  // Local IPA downloads safely, traversal rejected
  assert.equal((await fetch(`${base}/ios/releases/Codeck-1.2.0.ipa`)).status, 200);
  assert.equal((await fetch(`${base}/ios/releases/..%2Fsecret.ipa`)).status, 404);
});

test('mobile release service prefers un-rate-limited static altstore-source.json release asset over api.github.com', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mobile-asset-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = createMobileReleaseService({
    directory: root,
    githubRepo: 'prak9/codeck',
    fetchImpl: async (url) => {
      if (String(url).includes('releases/latest/download/altstore-source.json')) {
        return {
          ok: true,
          json: async () => ({
            apps: [{
              bundleIdentifier: 'com.codeck.ios',
              versions: [{
                version: '1.0.0',
                buildVersion: '2',
                date: '2026-12-17T02:27:12Z',
                localizedDescription: 'Initial release',
                downloadURL: 'https://github.com/prak9/codeck/releases/download/ios-v1.0.0/Codeck.ipa',
                size: 933321,
                minOSVersion: '17.0',
                sha256: 'b'.repeat(64),
              }],
            }],
          }),
        };
      }
      return { ok: false, status: 403 };
    },
  });
  const latest = await service.latestRelease({ origin: 'https://example.com:4310', force: true });
  assert.equal(latest.version, '1.0.0');
  assert.equal(latest.build, 2);
  assert.equal(latest.size, 933321);
  assert.equal(latest.sha256, 'b'.repeat(64));
  assert.equal(latest.source, 'github');
});

test('mobile public routes harden forwarded headers, disable public cache & unauth refresh, validate URLs, and block IPA symlink escapes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mobile-hardening-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'codeck-mobile-outside-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  // Symlinked IPA outside rootDir must be rejected by resolveLocalIpaPath
  const outsideIpa = path.join(outside, 'secret.ipa');
  await fs.writeFile(outsideIpa, 'not-public');
  await fs.symlink(outsideIpa, path.join(root, 'Escape-1.0.0.ipa'));

  let githubCalls = 0;
  const service = createMobileReleaseService({
    directory: root,
    githubRepo: 'prak9/codeck',
    fetchImpl: async () => {
      githubCalls += 1;
      return {
        ok: true,
        json: async () => ({
          apps: [{
            bundleIdentifier: 'com.codeck.mobile',
            versions: [
              { version: '2.0.0', buildVersion: 2, downloadURL: 'javascript:alert(1)' },
              { version: '1.5.0', buildVersion: 1, downloadURL: 'https://github.com/prak9/codeck/releases/download/v1.5.0/Codeck.ipa' },
            ],
          }],
        }),
      };
    },
  });

  assert.equal(await service.resolveLocalIpaPath('Escape-1.0.0.ipa'), null, 'symlink outside rootDir must be blocked');
  await assert.rejects(
    service.saveLocalRelease({ version: '1.0.0', downloadUrl: 'https://example.com/a.ipa', altstoreSourceUrl: 'javascript:evil()' }),
    /HTTPS URL/,
  );

  const app = express();
  app.use(express.json());
  const ownerOnly = (req, res, next) => (req.headers.authorization === 'Bearer owner' ? next() : res.status(403).json({ error: 'forbidden' }));
  mountMobilePublicRoutes(app, service);
  mountMobileApiRoutes(app, service, { ownerOnly });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Spoofed javascript: proto and malicious host with slashes must be sanitized even from loopback
  const installRes = await fetch(`${base}/ios/install?refresh=1`, {
    headers: { 'x-forwarded-proto': 'javascript', 'x-forwarded-host': 'evil.example//attack' },
  });
  const installHtml = await installRes.text();
  assert.doesNotMatch(installHtml, /javascript:/i);
  assert.doesNotMatch(installHtml, /evil\.example/i);

  // 2. /ios/source.json uses Cache-Control: no-store, strips non-https versions, and ignores unauth ?refresh=1
  const srcRes1 = await fetch(`${base}/ios/source.json?refresh=1`, {
    headers: { 'x-forwarded-proto': 'javascript', 'x-forwarded-host': 'bad/host' },
  });
  assert.equal(srcRes1.headers.get('cache-control'), 'no-store');
  const srcJson = await srcRes1.json();
  assert.doesNotMatch(srcJson.sourceURL, /javascript:|bad\/host/i);
  assert.equal(srcJson.apps[0].versions.length, 1);
  assert.equal(srcJson.apps[0].versions[0].version, '1.5.0');
  const callsAfterFirst = githubCalls;
  await fetch(`${base}/ios/source.json?refresh=1`);
  assert.equal(githubCalls, callsAfterFirst, 'unauthenticated ?refresh=1 must not bypass GitHub release cache');

  // 3. POST /api/mobile/release returns Cache-Control: private, no-store
  const postRes = await fetch(`${base}/api/mobile/release`, {
    method: 'POST',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify({ version: '1.6.0', downloadUrl: 'https://example.com/Codeck-1.6.0.ipa' }),
  });
  assert.equal(postRes.status, 201);
  assert.equal(postRes.headers.get('cache-control'), 'private, no-store');

  // 4. Non-loopback peers MUST have even syntactically valid x-forwarded-host/proto ignored
  const remoteApp = express();
  remoteApp.use((req, _res, next) => {
    Object.defineProperty(req, 'socket', { value: { remoteAddress: '203.0.113.9' }, configurable: true });
    next();
  });
  mountMobilePublicRoutes(remoteApp, service);
  const remoteServer = remoteApp.listen(0, '127.0.0.1');
  await once(remoteServer, 'listening');
  t.after(() => new Promise(resolve => remoteServer.close(resolve)));
  const remotePort = remoteServer.address().port;
  const nonLoopRes = await fetch(`http://127.0.0.1:${remotePort}/ios/source.json`, {
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'attacker.example:8443' },
  });
  const nonLoopJson = await nonLoopRes.json();
  assert.doesNotMatch(nonLoopJson.sourceURL, /attacker\.example/i);
  assert.match(nonLoopJson.sourceURL, new RegExp(`^http://127\\.0\\.0\\.1:${remotePort}/ios/source\\.json$`));
});
