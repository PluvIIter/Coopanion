import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorldHost } from 'cortico/core/types.ts';
import { LANGUAGES } from 'cortico/core/language.ts';
import { CompanionEnvStore } from 'companion-runtime';
import { extractTarGz, packTarGz, readTarGzEntries } from '../core/webdav-tar.ts';
import { parsePropfindBackups, validateWebdavUrl, WebdavClient } from '../core/webdav-client.ts';
import { isSettingsRelPath, WebdavSyncEngine } from '../core/webdav-sync.ts';
import { WebdavSyncWorld, webdavSyncWorldDefinition } from '../core/plugins/webdav-sync-world.ts';

const req = createRequire(import.meta.url);
const { applyPendingHomeRestore } = req('../app/home-restore.cjs') as {
  applyPendingHomeRestore: (homeDir: string, warn?: (msg: string) => void) => {
    applied: boolean;
    rollbackDir?: string;
    error?: string;
  };
};

interface FakeWebdavServer {
  url: string;
  files: Map<string, { bytes: Buffer; modified: string }>;
  dirs: Set<string>;
  close: () => Promise<void>;
}

async function startLocalWebdav(user: string, pass: string): Promise<FakeWebdavServer> {
  const files = new Map<string, { bytes: Buffer; modified: string }>();
  const dirs = new Set<string>(['/dav']);
  const expectedAuth = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;

  const readBody = (r: IncomingMessage): Promise<Buffer> => new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    r.on('data', (c: Buffer) => chunks.push(c));
    r.on('end', () => resolve(Buffer.concat(chunks)));
    r.on('error', reject);
  });

  const server = createServer(async (r: IncomingMessage, res: ServerResponse) => {
    if (r.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
      res.end('Unauthorized');
      return;
    }
    const rawPath = (r.url ?? '/').split('?')[0]!;
    const decoded = decodeURIComponent(rawPath).replace(/\/+$/, '') || '/';
    const method = (r.method ?? 'GET').toUpperCase();

    if (method === 'MKCOL') {
      if (dirs.has(decoded)) {
        res.writeHead(405);
        res.end('Already exists');
        return;
      }
      dirs.add(decoded);
      res.writeHead(201);
      res.end();
      return;
    }

    if (method === 'PROPFIND') {
      await readBody(r);
      const depth = String(r.headers.depth ?? '0');
      if (!dirs.has(decoded) && !files.has(decoded)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const responses: string[] = [
        `<D:response><D:href>${encodeURI(decoded)}/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
      ];
      if (depth === '1') {
        const prefix = `${decoded}/`;
        for (const [k, v] of files.entries()) {
          if (!k.startsWith(prefix)) continue;
          const rest = k.slice(prefix.length);
          if (rest.includes('/')) continue;
          responses.push(
            `<D:response><D:href>${encodeURI(k)}</D:href><D:propstat><D:prop><D:getcontentlength>${v.bytes.byteLength}</D:getcontentlength><D:getlastmodified>${v.modified}</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
          );
        }
      }
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`);
      return;
    }

    if (method === 'PUT') {
      const body = await readBody(r);
      files.set(decoded, { bytes: body, modified: new Date().toUTCString() });
      res.writeHead(201);
      res.end();
      return;
    }

    if (method === 'GET') {
      const entry = files.get(decoded);
      if (!entry) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(entry.bytes.byteLength) });
      res.end(entry.bytes);
      return;
    }

    if (method === 'DELETE') {
      files.delete(decoded);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/dav`,
    files,
    dirs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeRawTarEntry(name: string, typeflag: string): Buffer {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(100, name.length), 'utf8');
  hdr.write('0000644\0', 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write('00000000000\0', 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write(typeflag, 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i]!;
  hdr.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  hdr[154] = 0;
  hdr[155] = 0x20;
  return gzipSync(Buffer.concat([hdr, Buffer.alloc(1024, 0)]));
}

describe('WebDAV Sync plugin: tar.gz, client, engine, World & host safe-restore', () => {
  const dirs: string[] = [];
  const servers: FakeWebdavServer[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('packs and extracts UTF-8 and >100-byte paths via PAX headers and rejects traversal/symlinks', () => {
    const longChinesePath = `home/companion/data/figures/示例形象_中文测试目录/${'嵌套子目录_'.repeat(12)}说明文档.md`;
    expect(Buffer.byteLength(longChinesePath, 'utf8')).toBeGreaterThan(120);

    const archive = packTarGz([
      { relPath: 'webdav-manifest.json', bytes: Buffer.from('{"formatVersion":1}\n', 'utf8') },
      { relPath: longChinesePath, bytes: Buffer.from('你好，示例角色！', 'utf8') },
    ]);

    const outDir = mkdtempSync(join(tmpdir(), 'webdav-tar-'));
    dirs.push(outDir);
    const extracted = extractTarGz(archive, outDir);
    expect(extracted.files).toBe(2);
    expect(readFileSync(join(outDir, longChinesePath), 'utf8')).toBe('你好，示例角色！');

    // Rejects path traversal and symlink entries strictly
    expect(() => readTarGzEntries(makeRawTarEntry('../escape.txt', '0'))).toThrow(/Unsafe archive path/);
    expect(() => readTarGzEntries(makeRawTarEntry('/abs/evil.txt', '0'))).toThrow(/must be relative/);
    expect(() => readTarGzEntries(makeRawTarEntry('home/link', '2'))).toThrow(/Unsupported tar entry type/);
  });

  it('backs up, prunes, lists, deletes, stages restore, and safely swaps home/ while preserving models & secrets', async () => {
    const srv = await startLocalWebdav('alice', 'my s3cr3t pass');
    servers.push(srv);

    const root = mkdtempSync(join(tmpdir(), 'webdav-sync-e2e-'));
    dirs.push(root);
    const homeDir = join(root, 'home');
    const deployDir = join(homeDir, 'companion');
    mkdirSync(join(homeDir, 'models', 'asr'), { recursive: true });
    mkdirSync(join(homeDir, 'providers', 'example-llm'), { recursive: true });
    mkdirSync(join(deployDir, 'workspace', '.git', 'objects'), { recursive: true });
    mkdirSync(join(deployDir, 'data', 'figures', '示例角色'), { recursive: true });
    mkdirSync(join(deployDir, 'data', 'media'), { recursive: true });
    mkdirSync(join(deployDir, 'data', 'runs', 'r-1'), { recursive: true });

    writeFileSync(join(homeDir, 'models', 'asr', 'model.onnx'), 'LARGE_ASR_MODEL', 'utf8');
    writeFileSync(join(homeDir, 'providers', 'example-llm', 'config.json'), JSON.stringify({ kind: 'coo' }), 'utf8');
    writeFileSync(join(homeDir, 'providers', 'example-llm', '.env'), 'EXAMPLE_LLM_API_KEY=local-secret-key\n', 'utf8');
    writeFileSync(join(deployDir, '.env'), 'WORLD_SECRET_TOKEN=local-world-secret\n', 'utf8');
    writeFileSync(join(deployDir, 'config.json'), JSON.stringify({ displayName: '示例角色', language: 'zh' }), 'utf8');
    writeFileSync(join(deployDir, 'workspace', 'CONSTITUTION.md'), '# 示例角色人设\n', 'utf8');
    writeFileSync(join(deployDir, 'workspace', '.git', 'objects', 'obj1'), 'git-blob', 'utf8');
    writeFileSync(join(deployDir, 'data', 'figures', '示例角色', 'pack.json'), '{"id":"sample-figure"}', 'utf8');
    writeFileSync(join(deployDir, 'data', 'media', 'shot-1.bin'), 'MEDIA_BLOB_BYTES', 'utf8');
    writeFileSync(join(deployDir, 'data', 'session-main.jsonl'), '{"msg":"hello"}\n', 'utf8');
    writeFileSync(join(deployDir, 'data', 'instance.lock'), '12345', 'utf8');

    const envStore = new CompanionEnvStore(deployDir);
    let restartRequested = false;
    const engine = new WebdavSyncEngine({
      homeDir,
      deployDir,
      envStore,
      appVersion: '0.2.28',
      requestRestart: () => { restartRequested = true; return true; },
    });

    const def = webdavSyncWorldDefinition({ engine, homeDir, language: () => 'zh' });
    expect(def.defaults?.()).toEqual({ enabled: false });
    const world = new WebdavSyncWorld({ engine, homeDir, language: () => 'zh' });
    expect(world.tools()).toEqual([]);
    expect(world.envPromptVars()).toBeNull();
    for (const lang of LANGUAGES) {
      expect(world.webUi(lang).label?.length ?? 0).toBeGreaterThan(0);
    }

    // While stopped (not started yet), remote RPCs must fail loudly
    await expect(world.webUi().invoke!('sync', 'list', [])).rejects.toThrow(/disabled/i);
    await expect(world.webUi().invoke!('sync', 'backupNow', [])).rejects.toThrow(/disabled/i);
    await expect(world.webUi().invoke!('sync', 'test', [])).rejects.toThrow(/disabled/i);

    await world.start({} as WorldHost);

    // Wrong password fails loudly with 401
    const badTest = await world.webUi().invoke!('sync', 'test', [{ url: srv.url, username: 'alice', password: 'wrong', remoteDir: 'Coopanion' }]) as { ok: boolean; status?: number };
    expect(badTest.ok).toBe(false);
    expect(badTest.status).toBe(401);

    // Save valid config with password containing internal spaces, keepCount: 2, and includeApiKeys: false
    const saved = await world.webUi().invoke!('sync', 'save', [{
      url: srv.url,
      username: 'alice',
      password: 'my s3cr3t pass',
      remoteDir: 'Coopanion/MyBackups',
      keepCount: 2,
      includeApiKeys: false,
      includeChatHistory: true,
      includeFigures: true,
      includeWorkspaceGit: false,
    }]) as { hasPassword: boolean; worldRunning: boolean };
    expect(saved.hasPassword).toBe(true);
    expect(saved.worldRunning).toBe(true);

    const okTest = await world.webUi().invoke!('sync', 'test', []) as { ok: boolean };
    expect(okTest.ok).toBe(true);

    // Seed 2 older backups to verify retention pruning keeps newest 2
    const client = new WebdavClient({ url: srv.url, username: 'alice', password: 'my s3cr3t pass', remoteDir: 'Coopanion/MyBackups' });
    await client.ensureDirectory();
    const dummyZip = packTarGz([{ relPath: 'webdav-manifest.json', bytes: Buffer.from('{"formatVersion":1}') }]);
    await client.uploadFile('coopanion-backup-20250101-000001.tar.gz', dummyZip);
    await client.uploadFile('coopanion-backup-20250102-000001.tar.gz', dummyZip);
    // Ensure older mtimes on seeded backups
    srv.files.get('/dav/Coopanion/MyBackups/coopanion-backup-20250101-000001.tar.gz')!.modified = new Date('2025-01-01T00:00:01Z').toUTCString();
    srv.files.get('/dav/Coopanion/MyBackups/coopanion-backup-20250102-000001.tar.gz')!.modified = new Date('2025-01-02T00:00:01Z').toUTCString();

    const backupRes = await world.webUi().invoke!('sync', 'backupNow', []) as { ok: boolean; filename?: string; pruned?: number; assetsUploaded?: number };
    expect(backupRes.ok).toBe(true);
    expect(backupRes.filename).toMatch(/^coopanion-state-.*\.tar\.gz$/);
    expect(backupRes.assetsUploaded).toBe(2); // 1 figure pack + 1 media blob uploaded incrementally
    expect(backupRes.pruned).toBe(1);

    // Backdate first backup's HTTP Last-Modified by 2s so second backup has a strictly newer timestamp
    srv.files.get(`/dav/Coopanion/MyBackups/${backupRes.filename}`)!.modified = new Date(Date.now() - 2000).toUTCString();

    // Second backup with unchanged figure & media uploads 0 Tier-2 assets!
    const backupRes2 = await world.webUi().invoke!('sync', 'backupNow', []) as { ok: boolean; filename?: string; assetsUploaded?: number };
    expect(backupRes2.ok).toBe(true);
    expect(backupRes2.assetsUploaded).toBe(0);

    const listRes = await world.webUi().invoke!('sync', 'list', []) as { items: Array<{ filename: string }> };
    expect(listRes.items).toHaveLength(2);
    expect(listRes.items[0]!.filename).toBe(backupRes2.filename);

    // Inspect uploaded Tier-1 state archive: includes persona & chat text, offloads figures/ & media/ to Tier-2 assets/, excludes models/, .git/, instance.lock, .env*
    const uploadedBytes = srv.files.get(`/dav/Coopanion/MyBackups/${backupRes2.filename}`)!.bytes;
    const uploadedPaths = readTarGzEntries(uploadedBytes).map((e) => e.relPath);
    expect(uploadedPaths).toContain('webdav-manifest.json');
    expect(uploadedPaths).toContain('home/companion/workspace/CONSTITUTION.md');
    expect(uploadedPaths).toContain('home/companion/data/session-main.jsonl');
    expect(uploadedPaths.some((p) => p.includes('figures/'))).toBe(false);
    expect(uploadedPaths.some((p) => p.includes('media/'))).toBe(false);
    expect(uploadedPaths.some((p) => p.includes('models/'))).toBe(false);
    expect(uploadedPaths.some((p) => p.includes('instance.lock'))).toBe(false);
    expect(uploadedPaths.some((p) => p.includes('.git/'))).toBe(false);
    expect(uploadedPaths.some((p) => p.endsWith('.env') || p.includes('.env.'))).toBe(false);

    // Delete local media & mutate persona before restoring: matching figure is reused locally (0 download), missing media is downloaded & verified!
    writeFileSync(join(deployDir, 'workspace', 'CONSTITUTION.md'), '# 已修改的本地人设\n', 'utf8');
    rmSync(join(deployDir, 'data', 'media', 'shot-1.bin'));

    const restoreRes = await world.webUi().invoke!('sync', 'restore', [backupRes2.filename!]) as {
      ok: boolean; restarting?: boolean; assetsReused?: number; assetsDownloaded?: number;
    };
    expect(restoreRes.ok).toBe(true);
    expect(restoreRes.restarting).toBe(true);
    expect(restoreRes.assetsReused).toBe(1);
    expect(restoreRes.assetsDownloaded).toBe(1);
    expect(restartRequested).toBe(true);

    // Simulate CoreHost stopping Core and calling applyPendingHomeRestore() before next spawn
    await world.stop();
    const swapped = applyPendingHomeRestore(homeDir);
    expect(swapped.applied).toBe(true);
    expect(swapped.rollbackDir && existsSync(swapped.rollbackDir)).toBe(true);

    // Restored persona, figure pack, and downloaded media are back; local models/, API keys, companion/.env, WebDAV config & password (with spaces!) are preserved!
    expect(readFileSync(join(deployDir, 'workspace', 'CONSTITUTION.md'), 'utf8')).toBe('# 示例角色人设\n');
    expect(readFileSync(join(deployDir, 'data', 'figures', '示例角色', 'pack.json'), 'utf8')).toContain('sample-figure');
    expect(readFileSync(join(deployDir, 'data', 'media', 'shot-1.bin'), 'utf8')).toBe('MEDIA_BLOB_BYTES');
    expect(readFileSync(join(homeDir, 'models', 'asr', 'model.onnx'), 'utf8')).toBe('LARGE_ASR_MODEL');
    expect(readFileSync(join(homeDir, 'providers', 'example-llm', '.env'), 'utf8')).toContain('EXAMPLE_LLM_API_KEY=local-secret-key');
    expect(readFileSync(join(deployDir, '.env'), 'utf8')).toContain('WORLD_SECRET_TOKEN=local-world-secret');
    expect(readFileSync(join(deployDir, '.env.companion'), 'utf8')).toContain('COMPANION_WEBDAV_PASSWORD=my s3cr3t pass');
    expect(existsSync(join(deployDir, 'webdav-sync', 'config.json'))).toBe(true);

    // Stopped world rejects deleteRemote; restart it first
    await expect(world.webUi().invoke!('sync', 'deleteRemote', [backupRes.filename!])).rejects.toThrow(/disabled/i);
    await world.start({} as WorldHost);

    // Delete older snapshot remotely
    await world.webUi().invoke!('sync', 'deleteRemote', [backupRes.filename!]);
    const afterDel = await client.listBackups();
    expect(afterDel).toHaveLength(1);
    expect(readdirSync(root).some((d) => d.startsWith('home.pre-restore-'))).toBe(true);
    await world.stop();
  });

  it('detects newer remote snapshots from another device on startup (Scheme A prompt/dismiss & Scheme B auto-import) and validates settings-path filter', async () => {
    const srv = await startLocalWebdav('dave', 'syncpw');
    servers.push(srv);

    // Device A creates a backup
    const rootA = mkdtempSync(join(tmpdir(), 'webdav-dev-a-'));
    const rootB = mkdtempSync(join(tmpdir(), 'webdav-dev-b-'));
    dirs.push(rootA, rootB);
    const homeA = join(rootA, 'home');
    const deployA = join(homeA, 'companion');
    const homeB = join(rootB, 'home');
    const deployB = join(homeB, 'companion');
    mkdirSync(join(deployA, 'workspace'), { recursive: true });
    mkdirSync(join(deployB, 'workspace'), { recursive: true });
    writeFileSync(join(deployA, 'workspace', 'CONSTITUTION.md'), '# From Device A\n', 'utf8');
    writeFileSync(join(deployB, 'workspace', 'CONSTITUTION.md'), '# From Device B\n', 'utf8');

    const engA = new WebdavSyncEngine({ homeDir: homeA, deployDir: deployA, envStore: new CompanionEnvStore(deployA), appVersion: '0.2.28' });
    await engA.saveConfig({ url: srv.url, username: 'dave', password: 'syncpw', remoteDir: 'Multi' });
    const bkA = await engA.backupNow();
    expect(bkA.ok).toBe(true);

    // Device A sees its OWN latest snapshot -> up-to-date (no prompt)
    const checkA = await engA.checkStartupRemoteUpdate();
    expect(checkA.status).toBe('up-to-date');

    // Device B (Scheme A default: checkRemoteOnStartup=true, autoRestoreOnStartup=false) detects Device A's snapshot
    let restartB = false;
    const engB = new WebdavSyncEngine({
      homeDir: homeB,
      deployDir: deployB,
      envStore: new CompanionEnvStore(deployB),
      appVersion: '0.2.28',
      requestRestart: () => { restartB = true; return true; },
    });
    await engB.saveConfig({ url: srv.url, username: 'dave', password: 'syncpw', remoteDir: 'Multi', checkRemoteOnStartup: true, autoRestoreOnStartup: false });
    const checkB1 = await engB.checkStartupRemoteUpdate();
    expect(checkB1.status).toBe('update-available');
    expect(checkB1.item?.filename).toBe(bkA.filename);
    expect(engB.getStatus().pendingRemoteUpdate?.filename).toBe(bkA.filename);

    // Dismissing clears pendingRemoteUpdate and prevents re-prompting for the same snapshot
    engB.dismissRemoteUpdate(bkA.filename!);
    expect(engB.getStatus().pendingRemoteUpdate).toBeNull();
    expect((await engB.checkStartupRemoteUpdate()).status).toBe('up-to-date');

    // Device A uploads a NEW snapshot; Device B enables Scheme B (autoRestoreOnStartup=true) -> auto-imports and requests restart
    writeFileSync(join(deployA, 'workspace', 'CONSTITUTION.md'), '# Device A v2\n', 'utf8');
    await new Promise((r) => setTimeout(r, 1100)); // distinct UTC second for mtime ordering
    const bkA2 = await engA.backupNow();
    expect(bkA2.ok).toBe(true);

    await engB.saveConfig({ autoRestoreOnStartup: true });
    const checkB2 = await engB.checkStartupRemoteUpdate();
    expect(checkB2.status).toBe('auto-restoring');
    expect(checkB2.restore?.ok).toBe(true);
    expect(restartB).toBe(true);

    // After host applies swap and Device B reboots, it recognizes lastRestoreFile -> no restore loop!
    expect(applyPendingHomeRestore(homeB).applied).toBe(true);
    expect(readFileSync(join(deployB, 'workspace', 'CONSTITUTION.md'), 'utf8')).toBe('# Device A v2\n');
    const engBRebooted = new WebdavSyncEngine({ homeDir: homeB, deployDir: deployB, envStore: new CompanionEnvStore(deployB), appVersion: '0.2.28' });
    expect((await engBRebooted.checkStartupRemoteUpdate()).status).toBe('up-to-date');

    // ABA race guard: if backupNow() commits while startup listBackups() is still in flight, stale list must be skipped (never auto-restore old snapshot!)
    writeFileSync(join(deployA, 'workspace', 'CONSTITUTION.md'), '# Device A v3\n', 'utf8');
    await new Promise((r) => setTimeout(r, 1100));
    const bkA3 = await engA.backupNow();
    expect(bkA3.ok).toBe(true);

    const origListBackups = WebdavClient.prototype.listBackups;
    let releaseStaleList!: () => void;
    let firstListIntercepted = false;
    const staleListGate = new Promise<void>((resolve) => { releaseStaleList = resolve; });
    const listSpy = vi.spyOn(WebdavClient.prototype, 'listBackups').mockImplementation(async function (this: WebdavClient, ...args) {
      const result = await origListBackups.apply(this, args);
      if (!firstListIntercepted) {
        firstListIntercepted = true;
        await staleListGate;
      }
      return result;
    });
    try {
      const startupCheckPromise = engBRebooted.checkStartupRemoteUpdate();
      await vi.waitFor(() => expect(firstListIntercepted).toBe(true));

      // Concurrent manual backup on Device B commits before the slow startup PROPFIND returns
      const bkB = await engBRebooted.backupNow();
      expect(bkB.ok).toBe(true);

      releaseStaleList();
      const raceRes = await startupCheckPromise;
      expect(raceRes.status).toBe('skipped');
      expect(engBRebooted.getStatus().pendingRemoteUpdate).toBeNull();
    } finally {
      listSpy.mockRestore();
    }

    // Verify settings-change path filter includes configs/persona and excludes webdav-sync/data/temps
    expect(isSettingsRelPath('companion/config.json')).toBe(true);
    expect(isSettingsRelPath('companion/tts/config.json')).toBe(true);
    expect(isSettingsRelPath('companion/proactive/proactive_config.json')).toBe(true);
    expect(isSettingsRelPath('providers/example-llm/config.json')).toBe(true);
    expect(isSettingsRelPath('companion/workspace/CONSTITUTION.md')).toBe(true);
    expect(isSettingsRelPath('companion/webdav-sync/config.json')).toBe(false);
    expect(isSettingsRelPath('companion/webdav-sync/state.json')).toBe(false);
    expect(isSettingsRelPath('companion/data/session-main.jsonl')).toBe(false);
    expect(isSettingsRelPath('companion/config.json.tmp-123')).toBe(false);
  });

  it('strips COMPANION_WEBDAV_PASSWORD when includeApiKeys=true, preserves local password & models, and cleans prior pending-restore', async () => {
    const srv = await startLocalWebdav('bob', 'local pass 1');
    servers.push(srv);

    const root = mkdtempSync(join(tmpdir(), 'webdav-sync-secrets-'));
    dirs.push(root);
    const homeDir = join(root, 'home');
    const deployDir = join(homeDir, 'companion');
    mkdirSync(join(homeDir, 'models', 'asr'), { recursive: true });
    mkdirSync(join(deployDir, 'workspace'), { recursive: true });
    writeFileSync(join(homeDir, 'models', 'asr', 'weights.bin'), 'LOCAL_WEIGHTS', 'utf8');
    writeFileSync(join(deployDir, 'workspace', 'CONSTITUTION.md'), '# A\n', 'utf8');

    const envStore = new CompanionEnvStore(deployDir);
    envStore.set('TTS_API_KEY', 'tts-cloud-secret');
    await envStore.flushStrict();

    const engine = new WebdavSyncEngine({ homeDir, deployDir, envStore, appVersion: '0.2.28' });
    await engine.saveConfig({ url: srv.url, username: 'bob', password: 'local pass 1', remoteDir: 'Sync', includeApiKeys: true });
    const bk = await engine.backupNow();
    expect(bk.ok).toBe(true);

    // Verify archived .env.companion keeps TTS_API_KEY but NEVER leaks COMPANION_WEBDAV_PASSWORD
    const uploaded = srv.files.get(`/dav/Sync/${bk.filename}`)!.bytes;
    const compEnvEntry = readTarGzEntries(uploaded).find((e) => e.relPath === 'home/companion/.env.companion');
    expect(compEnvEntry).toBeDefined();
    const archivedEnvText = compEnvEntry!.bytes.toString('utf8');
    expect(archivedEnvText).toContain('TTS_API_KEY=tts-cloud-secret');
    expect(archivedEnvText).not.toContain('COMPANION_WEBDAV_PASSWORD');

    // Upload a crafted backup containing home/models/ and a BOM-prefixed foreign COMPANION_WEBDAV_PASSWORD
    const crafted = packTarGz([
      { relPath: 'webdav-manifest.json', bytes: Buffer.from(JSON.stringify({ formatVersion: 1, included: { apiKeys: true, chatHistory: true, figures: true, workspaceGit: false } })) },
      { relPath: 'home/companion/workspace/CONSTITUTION.md', bytes: Buffer.from('# From Cloud\n') },
      { relPath: 'home/companion/.env.companion', bytes: Buffer.from('\uFEFFCOMPANION_WEBDAV_PASSWORD=evil-pw\nTTS_API_KEY=from-cloud\n') },
      { relPath: 'home/models/asr/weights.bin', bytes: Buffer.from('POISONED_MODELS') },
    ]);
    const client = new WebdavClient({ url: srv.url, username: 'bob', password: 'local pass 1', remoteDir: 'Sync' });
    await client.uploadFile('coopanion-backup-crafted-1.tar.gz', crafted);

    // Stage twice to ensure orphaned first pending-restore directory is cleaned up
    const r1 = await engine.restoreBackup(bk.filename!);
    expect(r1.ok).toBe(true);
    const pendingBefore = readdirSync(root).filter((d) => d.startsWith('home.pending-restore-'));
    expect(pendingBefore).toHaveLength(1);

    const r2 = await engine.restoreBackup('coopanion-backup-crafted-1.tar.gz');
    expect(r2.ok).toBe(true);
    const pendingAfter = readdirSync(root).filter((d) => d.startsWith('home.pending-restore-'));
    expect(pendingAfter).toHaveLength(1);
    expect(pendingAfter[0]).not.toBe(pendingBefore[0]);

    const swapped = applyPendingHomeRestore(homeDir);
    expect(swapped.applied).toBe(true);
    expect(readFileSync(join(homeDir, 'models', 'asr', 'weights.bin'), 'utf8')).toBe('LOCAL_WEIGHTS');
    const restoredEnv = readFileSync(join(deployDir, '.env.companion'), 'utf8');
    expect(restoredEnv).toContain('TTS_API_KEY=from-cloud');
    expect(restoredEnv).toContain('COMPANION_WEBDAV_PASSWORD=local pass 1');
    expect(restoredEnv).not.toContain('evil-pw');

    // BOM-prefixed local .env.companion must still strip password on backup and never adopt foreign password when local has none
    writeFileSync(join(deployDir, '.env.companion'), '\uFEFFCOMPANION_WEBDAV_PASSWORD=bom-local-pw\nTTS_API_KEY=k2\n', 'utf8');
    const bomEntries = engine.collectHomeEntries().entries;
    const bomCompEnv = bomEntries.find((e) => e.relPath === 'home/companion/.env.companion')!.bytes.toString('utf8');
    expect(bomCompEnv).toContain('TTS_API_KEY=k2');
    expect(bomCompEnv).not.toContain('bom-local-pw');

    // Anonymous local device (no local password) applying a staged restore containing BOM-prefixed foreign password
    const anonRoot = mkdtempSync(join(tmpdir(), 'webdav-sync-anon-'));
    dirs.push(anonRoot);
    const anonHome = join(anonRoot, 'home');
    const anonStaged = join(anonRoot, 'home.pending-restore-20260101T000000Z-abcd');
    mkdirSync(join(anonHome, 'companion'), { recursive: true });
    mkdirSync(join(anonStaged, 'companion'), { recursive: true });
    writeFileSync(join(anonStaged, 'companion', '.env.companion'), '\uFEFFCOMPANION_WEBDAV_PASSWORD=sneaky\nTTS_API_KEY=ok\n', 'utf8');
    writeFileSync(`${anonHome}.restore-pending.json`, JSON.stringify({ stagedName: 'home.pending-restore-20260101T000000Z-abcd', included: { apiKeys: true } }), 'utf8');
    expect(applyPendingHomeRestore(anonHome).applied).toBe(true);
    const anonEnv = readFileSync(join(anonHome, 'companion', '.env.companion'), 'utf8');
    expect(anonEnv).toContain('TTS_API_KEY=ok');
    expect(anonEnv).not.toContain('sneaky');
  });

  it('validates WebDAV URLs strictly, parses PROPFIND XML edge cases, and handles TAR mtime/octal edge cases', async () => {
    expect(() => validateWebdavUrl('https://user:pass@host.example/dav')).toThrow(/credentials/i);
    expect(() => validateWebdavUrl('https://host.example/dav?token=1')).toThrow(/query/i);
    expect(() => validateWebdavUrl('https://host.example/dav?')).toThrow(/query/i);
    expect(() => validateWebdavUrl('https://host.example/dav#sec')).toThrow(/fragment/i);
    expect(() => validateWebdavUrl('https://host.example/dav#')).toThrow(/fragment/i);
    expect(validateWebdavUrl('https://host.example/dav///')).toBe('https://host.example/dav');

    const xml = `<?xml version="1.0"?>
      <D:multistatus xmlns:D="DAV:">
        <D:response>
          <D:href>/dav/coopanion-backup-dir.tar.gz</D:href>
          <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
        </D:response>
        <D:response>
          <D:href>/dav/coopanion-backup-trail.tar.gz/</D:href>
          <D:propstat><D:prop></D:prop></D:propstat>
        </D:response>
        <D:response>
          <D:href>/dav/coopanion-backup&#45;20260101T000000Z&#x2d;aa01.tar.gz</D:href>
          <D:propstat><D:prop>
            <D:getcontentlength>  4096 </D:getcontentlength>
            <D:getlastmodified>Thu, 01 Jan 2026 00:00:00 GMT</D:getlastmodified>
          </D:prop></D:propstat>
        </D:response>
        <D:response>
          <D:href>/dav/coopanion-backup-20260102T000000Z-bb02.tar.gz</D:href>
          <D:propstat><D:prop>
            <D:getcontentlength>1024</D:getcontentlength>
          </D:prop></D:propstat>
        </D:response>
      </D:multistatus>`;
    const parsed = parsePropfindBackups(xml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.filename).toBe('coopanion-backup-20260101T000000Z-aa01.tar.gz');
    expect(parsed[0]!.size).toBe(4096);
    expect(parsed[1]!.filename).toBe('coopanion-backup-20260102T000000Z-bb02.tar.gz');

    // Huge future mtime must clamp rather than overflow octal header
    const futureArchive = packTarGz([
      { relPath: 'home/a.txt', bytes: Buffer.from('ok'), mtimeMs: 9e15 },
    ]);
    expect(readTarGzEntries(futureArchive)[0]!.bytes.toString('utf8')).toBe('ok');

    // Crafted archive with non-boolean truthy included.apiKeys="false" cannot smuggle .env* or wipe local secrets
    const smuggled = packTarGz([
      { relPath: 'webdav-manifest.json', bytes: Buffer.from(JSON.stringify({ formatVersion: 1, included: { apiKeys: 'false', chatHistory: true, figures: true, workspaceGit: false } })) },
      { relPath: 'home/companion/workspace/CONSTITUTION.md', bytes: Buffer.from('# Safe\n') },
      { relPath: 'home/providers/example-llm/config.json', bytes: Buffer.from('{"kind":"coo"}') },
      { relPath: 'home/providers/example-llm/.env', bytes: Buffer.from('EXAMPLE_LLM_API_KEY=smuggled\n') },
      { relPath: 'home/Models/asr/weights.bin', bytes: Buffer.from('POISONED') },
    ]);
    const srv2 = await startLocalWebdav('carol', 'pw');
    servers.push(srv2);
    const root2 = mkdtempSync(join(tmpdir(), 'webdav-sync-smuggle-'));
    dirs.push(root2);
    const home2 = join(root2, 'home');
    const deploy2 = join(home2, 'companion');
    mkdirSync(join(home2, 'models', 'asr'), { recursive: true });
    mkdirSync(join(home2, 'providers', 'example-llm'), { recursive: true });
    mkdirSync(join(deploy2, 'workspace'), { recursive: true });
    writeFileSync(join(home2, 'models', 'asr', 'weights.bin'), 'KEEP_LOCAL_MODELS', 'utf8');
    writeFileSync(join(home2, 'providers', 'example-llm', '.env'), 'EXAMPLE_LLM_API_KEY=keep-local\n', 'utf8');
    const env2 = new CompanionEnvStore(deploy2);
    const eng2 = new WebdavSyncEngine({ homeDir: home2, deployDir: deploy2, envStore: env2, appVersion: '0.2.28' });
    await eng2.saveConfig({ url: srv2.url, username: 'carol', password: 'pw', remoteDir: 'Sync' });
    const cli2 = new WebdavClient({ url: srv2.url, username: 'carol', password: 'pw', remoteDir: 'Sync' });
    await cli2.ensureDirectory();
    await cli2.uploadFile('coopanion-backup-smuggle-1.tar.gz', smuggled);

    // Read-only listBackups() and testConnection() can run concurrently without busyOp conflict
    const [listResult, testResult] = await Promise.all([eng2.listBackups(), eng2.testConnection()]);
    expect(listResult).toHaveLength(1);
    expect(testResult.ok).toBe(true);

    const stg = await eng2.restoreBackup('coopanion-backup-smuggle-1.tar.gz');
    expect(stg.ok).toBe(true);
    const applied = applyPendingHomeRestore(home2);
    expect(applied.applied).toBe(true);
    expect(readFileSync(join(home2, 'providers', 'example-llm', '.env'), 'utf8')).toContain('EXAMPLE_LLM_API_KEY=keep-local');
    expect(readFileSync(join(home2, 'models', 'asr', 'weights.bin'), 'utf8')).toBe('KEEP_LOCAL_MODELS');
  });

  it('rejects tampered/cross-category/duplicate/secret-bearing Tier-2 assets and triggers debounced autoBackupAfterTurn cleanly', async () => {
    const srv = await startLocalWebdav('eve', 'pw2');
    servers.push(srv);
    const root = mkdtempSync(join(tmpdir(), 'webdav-tier2-sec-'));
    dirs.push(root);
    const homeDir = join(root, 'home');
    const deployDir = join(homeDir, 'companion');
    mkdirSync(join(deployDir, 'workspace'), { recursive: true });
    writeFileSync(join(deployDir, 'workspace', 'CONSTITUTION.md'), '# Base\n', 'utf8');

    const eng = new WebdavSyncEngine({ homeDir, deployDir, envStore: new CompanionEnvStore(deployDir), appVersion: '0.2.28' });
    await eng.saveConfig({ url: srv.url, username: 'eve', password: 'pw2', remoteDir: 'Sec' });
    const cli = new WebdavClient({ url: srv.url, username: 'eve', password: 'pw2', remoteDir: 'Sec' });
    await cli.ensureDirectory(15_000, undefined, 'assets/figures');
    await cli.ensureDirectory(15_000, undefined, 'assets/media');

    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

    // 1. Tampered media asset SHA-256 must fail loudly
    const goodMedia = Buffer.from('REAL_MEDIA');
    const goodSha = sha(goodMedia);
    const mediaRel = `assets/media/med-${goodSha.slice(0, 32)}.bin`;
    await cli.uploadAsset(mediaRel, Buffer.from('TAMPERED_MEDIA'));
    const snapTamper = packTarGz([
      {
        relPath: 'webdav-manifest.json',
        bytes: Buffer.from(JSON.stringify({
          formatVersion: 2,
          included: { apiKeys: false, chatHistory: true, figures: true, workspaceGit: false },
          assets: { figures: [], media: [{ relPath: 'img.bin', assetFile: mediaRel, sha256: goodSha, bytes: goodMedia.byteLength }] },
        })),
      },
      { relPath: 'home/companion/workspace/CONSTITUTION.md', bytes: Buffer.from('# X\n') },
    ]);
    await cli.uploadFile('coopanion-state-20260101T000001Z-aaaaaa-0001.tar.gz', snapTamper);
    const rTamper = await eng.restoreBackup('coopanion-state-20260101T000001Z-aaaaaa-0001.tar.gz');
    expect(rTamper.ok).toBe(false);
    expect(rTamper.error).toMatch(/Integrity mismatch/i);

    // 2. Cross-category assetFile (media path inside figures) must fail loudly
    const snapCross = packTarGz([
      {
        relPath: 'webdav-manifest.json',
        bytes: Buffer.from(JSON.stringify({
          formatVersion: 2,
          included: { apiKeys: false, chatHistory: true, figures: true, workspaceGit: false },
          assets: { figures: [{ name: 'packA', assetFile: mediaRel, sha256: goodSha, bytes: goodMedia.byteLength }], media: [] },
        })),
      },
      { relPath: 'home/companion/workspace/CONSTITUTION.md', bytes: Buffer.from('# X\n') },
    ]);
    await cli.uploadFile('coopanion-state-20260101T000002Z-aaaaaa-0002.tar.gz', snapCross);
    const rCross = await eng.restoreBackup('coopanion-state-20260101T000002Z-aaaaaa-0002.tar.gz');
    expect(rCross.ok).toBe(false);
    expect(rCross.error).toMatch(/Invalid figure asset reference/i);

    // 3. Figure asset containing a smuggled .env file must fail loudly
    const evilFigTar = packTarGz([{ relPath: '.env.secret', bytes: Buffer.from('KEY=bad\n') }]);
    const evilSha = sha(evilFigTar);
    const evilFigRel = `assets/figures/fig-${evilSha.slice(0, 32)}.tar.gz`;
    await cli.uploadAsset(evilFigRel, evilFigTar);
    const snapEvilFig = packTarGz([
      {
        relPath: 'webdav-manifest.json',
        bytes: Buffer.from(JSON.stringify({
          formatVersion: 2,
          included: { apiKeys: false, chatHistory: true, figures: true, workspaceGit: false },
          assets: { figures: [{ name: 'packEvil', assetFile: evilFigRel, sha256: evilSha, bytes: evilFigTar.byteLength }], media: [] },
        })),
      },
      { relPath: 'home/companion/workspace/CONSTITUTION.md', bytes: Buffer.from('# X\n') },
    ]);
    await cli.uploadFile('coopanion-state-20260101T000003Z-aaaaaa-0003.tar.gz', snapEvilFig);
    const rEvil = await eng.restoreBackup('coopanion-state-20260101T000003Z-aaaaaa-0003.tar.gz');
    expect(rEvil.ok).toBe(false);
    expect(rEvil.error).toMatch(/Unsafe secret file/i);

    // 4. Duplicate pack name in manifest must fail loudly
    const validFigTar = packTarGz([{ relPath: 'pack.json', bytes: Buffer.from('{}') }]);
    const validSha = sha(validFigTar);
    const validFigRel = `assets/figures/fig-${validSha.slice(0, 32)}.tar.gz`;
    const snapDup = packTarGz([
      {
        relPath: 'webdav-manifest.json',
        bytes: Buffer.from(JSON.stringify({
          formatVersion: 2,
          included: { apiKeys: false, chatHistory: true, figures: true, workspaceGit: false },
          assets: {
            figures: [
              { name: 'PackA', assetFile: validFigRel, sha256: validSha, bytes: validFigTar.byteLength },
              { name: 'packa', assetFile: validFigRel, sha256: validSha, bytes: validFigTar.byteLength },
            ],
            media: [],
          },
        })),
      },
      { relPath: 'home/companion/workspace/CONSTITUTION.md', bytes: Buffer.from('# X\n') },
    ]);
    await cli.uploadFile('coopanion-state-20260101T000004Z-aaaaaa-0004.tar.gz', snapDup);
    const rDup = await eng.restoreBackup('coopanion-state-20260101T000004Z-aaaaaa-0004.tar.gz');
    expect(rDup.ok).toBe(false);
    expect(rDup.error).toMatch(/Duplicate figure pack/i);

    // 5. WebdavSyncWorld autoBackupAfterTurn: ignores silent ticks, triggers debounced backup after real turn, cancels cleanly on stop()
    vi.useFakeTimers();
    try {
      const backupSpy = vi.spyOn(eng, 'backupNow').mockResolvedValue({ ok: true, filename: 'coopanion-state-mock.tar.gz' });
      await eng.saveConfig({ autoBackupAfterTurn: true, checkRemoteOnStartup: false, autoRestoreOnStartup: false });
      const world = new WebdavSyncWorld({ engine: eng, homeDir, language: () => 'zh' });
      await world.start({} as WorldHost);

      // Silent internal tick (no notifySessionMessage) -> must NOT schedule backup
      world.onRunPhase({ running: [], state: 'model', enteredAt: new Date().toISOString() });
      world.onRunPhase({ running: [], state: 'idle', enteredAt: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(backupSpy).not.toHaveBeenCalled();

      // Real conversation turn (with notifySessionMessage) -> fires once after 15s debounce
      world.onRunPhase({ running: [], state: 'model', enteredAt: new Date().toISOString() });
      world.notifySessionMessage();
      world.onRunPhase({ running: [], state: 'idle', enteredAt: new Date().toISOString() });
      await vi.advanceTimersByTimeAsync(14_000);
      expect(backupSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(backupSpy).toHaveBeenCalledTimes(1);

      // Pending debounced turn backup cancelled cleanly when world stops
      world.onRunPhase({ running: [], state: 'model', enteredAt: new Date().toISOString() });
      world.notifySessionMessage();
      world.onRunPhase({ running: [], state: 'idle', enteredAt: new Date().toISOString() });
      await world.stop();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(backupSpy).toHaveBeenCalledTimes(1);
      backupSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
    await eng.flush();
  });

  it('rejects oversized PROPFIND responses over the 16 MiB cap', async () => {
    const huge = 'x'.repeat(16 * 1024 * 1024 + 64);
    const server = createServer((req, res) => {
      if (req.method === 'PROPFIND') {
        res.writeHead(207, { 'content-type': 'application/xml' });
        res.end(huge);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      const client = new WebdavClient({ url: `http://127.0.0.1:${port}/dav`, username: '', password: '', remoteDir: 'Coopanion' });
      await expect(client.listBackups(5000)).rejects.toThrow(/maximum allowed size/i);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('excludes companion/context/snapshots from WebDAV backups and settings triggers', async () => {
    expect(isSettingsRelPath('companion/context/snapshots/index.json')).toBe(false);
    expect(isSettingsRelPath('companion/context/snapshots/snap-123-abc.jpg')).toBe(false);

    const root = mkdtempSync(join(tmpdir(), 'coop-webdav-snaps-'));
    dirs.push(root);
    const home = join(root, 'home');
    const deploy = join(home, 'companion');
    const snapDir = join(deploy, 'context', 'snapshots');
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(join(deploy, 'config.json'), JSON.stringify({ displayName: 'Coo' }), 'utf8');
    writeFileSync(join(snapDir, 'index.json'), JSON.stringify({ version: 1, entries: [] }), 'utf8');
    writeFileSync(join(snapDir, 'snap-1-abc.jpg'), Buffer.from([0xff, 0xd8, 0xff]), 'utf8');

    const envStore = new CompanionEnvStore(deploy);
    const eng = new WebdavSyncEngine({ homeDir: home, deployDir: deploy, envStore, appVersion: 'dev' });
    const packed = (eng as unknown as { collectHomeEntries(): { entries: Array<{ relPath: string }> } }).collectHomeEntries();
    const paths = packed.entries.map((e) => e.relPath);
    expect(paths).toContain('home/companion/config.json');
    expect(paths.some((p) => p.includes('context/snapshots'))).toBe(false);
    await eng.flush();
  });
});
