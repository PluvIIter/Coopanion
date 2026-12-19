/**
 * Zero-dependency WebDAV HTTP client over Node `fetch` (RFC 4918).
 * Compatible with OpenList (`/dav/...`), Nextcloud, Nutstore, and standard WebDAV servers.
 */

export interface WebdavCredentials {
  /** Base WebDAV endpoint URL (e.g. `https://host.example/dav`). */
  url: string;
  username: string;
  password: string;
  /** Optional relative subfolder under `url` (e.g. `Coopanion`). */
  remoteDir: string;
}

export interface RemoteBackupItem {
  filename: string;
  size: number;
  lastModified: string | null;
}

export interface WebdavTestResult {
  ok: boolean;
  status?: number;
  elapsedMs: number;
  error?: string;
}

export const STATE_BACKUP_PREFIX = 'coopanion-state-';
export const BACKUP_PREFIX = 'coopanion-backup-';
export const BACKUP_SUFFIX = '.tar.gz';
const SAFE_BACKUP_NAME_RE = /^coopanion-(?:state|backup)-[A-Za-z0-9._-]+\.tar\.gz$/;
const STATE_DEVICE_TAG_RE = /^coopanion-state-\d{8}T\d{6}Z-([0-9a-f]{6})-[0-9a-f]{4}\.tar\.gz$/i;
const SAFE_ASSET_REL_RE = /^assets\/(?:figures\/fig-[0-9a-f]{32}\.tar\.gz|media\/med-[0-9a-f]{32}\.bin)$/;
const SAFE_ASSET_BASENAME_RE = /^(?:fig-[0-9a-f]{32}\.tar\.gz|med-[0-9a-f]{32}\.bin)$/;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const MAX_PROPFIND_BYTES = 16 * 1024 * 1024;

export function isValidBackupFilename(name: string): boolean {
  return SAFE_BACKUP_NAME_RE.test(name) && !name.includes('..');
}

export function extractDeviceTagFromFilename(name: string): string | null {
  const m = STATE_DEVICE_TAG_RE.exec(name);
  return m ? m[1]!.toLowerCase() : null;
}

export function isValidAssetRelPath(relPath: string): boolean {
  return SAFE_ASSET_REL_RE.test(relPath);
}

export function validateWebdavUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('WebDAV URL is required');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid WebDAV URL');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    throw new Error('WebDAV URL must start with http:// or https://');
  }
  if (!parsed.hostname) {
    throw new Error('WebDAV URL is missing hostname');
  }
  if (parsed.username || parsed.password) {
    throw new Error('WebDAV URL must not include embedded credentials');
  }
  if (parsed.search || trimmed.includes('?')) {
    throw new Error('WebDAV URL must not include a query string');
  }
  if (parsed.hash || trimmed.includes('#')) {
    throw new Error('WebDAV URL must not include a URL fragment');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function sanitizeRemoteDir(raw: string): string {
  const parts = raw
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.');
  for (const part of parts) {
    if (part === '..' || part.includes('\0')) {
      throw new Error(`Unsafe remote directory segment: ${raw}`);
    }
  }
  return parts.join('/');
}

function authHeader(username: string, password: string): Record<string, string> {
  if (!username && !password) return {};
  const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  return { Authorization: `Basic ${token}` };
}

function encodeSegments(path: string): string {
  if (!path) return '';
  return path.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/');
}

function joinUrl(base: string, ...relParts: string[]): string {
  const cleanBase = base.replace(/\/+$/, '');
  const encoded = relParts.map(encodeSegments).filter(Boolean).join('/');
  return encoded ? `${cleanBase}/${encoded}` : cleanBase;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g, (full, named: string, dec?: string, hex?: string) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = dec !== undefined ? parseInt(dec, 10) : parseInt(hex!, 16);
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    switch (named) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: return full;
    }
  });
}

function toTimestampOrNegInf(iso: string | null): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

export function parsePropfindBackups(xml: string): RemoteBackupItem[] {
  const items = new Map<string, RemoteBackupItem>();
  const respRe = /<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let m: RegExpExecArray | null;
  while ((m = respRe.exec(xml)) !== null) {
    const block = m[1]!;
    if (/<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block)) continue;
    const hrefMatch = /<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/i.exec(block);
    if (!hrefMatch) continue;
    let href = decodeXmlEntities(hrefMatch[1]!.trim());
    // Strip origin if server returned an absolute URL
    try {
      if (/^https?:\/\//i.test(href)) href = new URL(href).pathname;
    } catch { /* keep raw href */ }
    if (href.endsWith('/')) continue;
    const lastSegRaw = href.slice(href.lastIndexOf('/') + 1);
    let filename = lastSegRaw;
    try {
      filename = decodeURIComponent(lastSegRaw);
    } catch { /* keep raw segment */ }
    if (!isValidBackupFilename(filename)) continue;

    const lenMatch = /<(?:[A-Za-z0-9_-]+:)?getcontentlength\b[^>]*>\s*(\d+)\s*<\/(?:[A-Za-z0-9_-]+:)?getcontentlength>/i.exec(block);
    const modMatch = /<(?:[A-Za-z0-9_-]+:)?getlastmodified\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?getlastmodified>/i.exec(block);
    const size = lenMatch ? Number(lenMatch[1]) : 0;
    let lastModified: string | null = null;
    if (modMatch) {
      const rawDate = decodeXmlEntities(modMatch[1]!.trim());
      const ms = Date.parse(rawDate);
      lastModified = Number.isFinite(ms) ? new Date(ms).toISOString() : rawDate;
    }
    items.set(filename, { filename, size: Number.isFinite(size) ? size : 0, lastModified });
  }
  return [...items.values()].sort((a, b) => {
    const ta = toTimestampOrNegInf(a.lastModified);
    const tb = toTimestampOrNegInf(b.lastModified);
    if (ta !== tb) return tb - ta;
    return b.filename.localeCompare(a.filename);
  });
}

function parsePropfindAssetNames(xml: string): Set<string> {
  const names = new Set<string>();
  const respRe = /<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?response>/gi;
  let m: RegExpExecArray | null;
  while ((m = respRe.exec(xml)) !== null) {
    const block = m[1]!;
    if (/<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block)) continue;
    const hrefMatch = /<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/i.exec(block);
    if (!hrefMatch) continue;
    let href = decodeXmlEntities(hrefMatch[1]!.trim());
    try {
      if (/^https?:\/\//i.test(href)) href = new URL(href).pathname;
    } catch { /* keep raw href */ }
    if (href.endsWith('/')) continue;
    const lastSegRaw = href.slice(href.lastIndexOf('/') + 1);
    let filename = lastSegRaw;
    try {
      filename = decodeURIComponent(lastSegRaw);
    } catch { /* keep raw segment */ }
    if (SAFE_ASSET_BASENAME_RE.test(filename)) names.add(filename);
  }
  return names;
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch { /* ignore */ }
}

async function readBoundedResponseBuffer(res: Response, label: string, maxBytes = MAX_DOWNLOAD_BYTES): Promise<Buffer> {
  if (res.status < 200 || res.status >= 300) {
    await discardBody(res);
    throw new Error(`GET ${label} failed: HTTP ${res.status} ${res.statusText || ''}`.trim());
  }
  const contentLen = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await discardBody(res);
    throw new Error(`Response ${label} exceeds maximum allowed size (${maxBytes} bytes)`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Response ${label} exceeds maximum allowed size (${maxBytes} bytes)`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response ${label} exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function withFetchTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fn: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`WebDAV request timed out (${timeoutMs} ms)`)), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    return await fn(res);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export class WebdavClient {
  private readonly baseUrl: string;
  private readonly remoteDir: string;
  private readonly headers: Record<string, string>;

  constructor(creds: WebdavCredentials) {
    this.baseUrl = validateWebdavUrl(creds.url);
    this.remoteDir = sanitizeRemoteDir(creds.remoteDir);
    this.headers = authHeader(creds.username, creds.password);
  }

  /** Tests WebDAV connectivity & credentials via `PROPFIND` (Depth: 0). */
  async testConnection(timeoutMs = 15_000, signal?: AbortSignal): Promise<WebdavTestResult> {
    const start = Date.now();
    try {
      const target = `${this.baseUrl}/`;
      return await withFetchTimeout(target, {
        method: 'PROPFIND',
        headers: { ...this.headers, Depth: '0' },
      }, timeoutMs, signal, async (res) => {
        const elapsedMs = Date.now() - start;
        await discardBody(res);
        if (res.status === 207 || res.status === 200 || res.status === 204) {
          return { ok: true, status: res.status, elapsedMs };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, status: res.status, elapsedMs, error: `HTTP ${res.status} (authentication failed)` };
        }
        return { ok: false, status: res.status, elapsedMs, error: `HTTP ${res.status} ${res.statusText || ''}`.trim() };
      });
    } catch (err) {
      return {
        ok: false,
        elapsedMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Ensures each segment of `remoteDir` (plus optional relative `subDir`) exists using `MKCOL`. */
  async ensureDirectory(timeoutMs = 15_000, signal?: AbortSignal, subDir = ''): Promise<void> {
    const cleanSub = subDir ? sanitizeRemoteDir(subDir) : '';
    const full = [this.remoteDir, cleanSub].filter(Boolean).join('/');
    if (!full) return;
    const segs = full.split('/').filter(Boolean);
    let prefix = '';
    for (const seg of segs) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const url = `${joinUrl(this.baseUrl, prefix)}/`;
      await withFetchTimeout(url, {
        method: 'MKCOL',
        headers: { ...this.headers },
      }, timeoutMs, signal, async (res) => {
        // 201 Created, 405 Method Not Allowed (already exists on standard WebDAV/OpenList), 200/204/301/302
        if (res.status === 201 || res.status === 200 || res.status === 204 || res.status === 405 || res.status === 301 || res.status === 302) {
          await discardBody(res);
          return;
        }
        const body = await res.text().catch(() => '');
        throw new Error(`MKCOL ${prefix} failed: HTTP ${res.status}${body ? ` — ${body.slice(0, 120)}` : ''}`);
      });
    }
  }

  /** Lists existing content-addressed asset filenames in `assets/figures` or `assets/media`. */
  async listAssetFilenames(
    subDir: 'assets/figures' | 'assets/media',
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<Set<string>> {
    const dirUrl = `${joinUrl(this.baseUrl, this.remoteDir, subDir)}/`;
    return withFetchTimeout(dirUrl, {
      method: 'PROPFIND',
      headers: {
        ...this.headers,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
    }, timeoutMs, signal, async (res) => {
      if (res.status === 404) {
        await discardBody(res);
        return new Set<string>();
      }
      if (res.status !== 207 && res.status !== 200) {
        await discardBody(res);
        throw new Error(`PROPFIND ${subDir} failed: HTTP ${res.status} ${res.statusText || ''}`.trim());
      }
      const xml = (await readBoundedResponseBuffer(res, `PROPFIND ${subDir}`, MAX_PROPFIND_BYTES)).toString('utf8');
      return parsePropfindAssetNames(xml);
    });
  }

  /** Uploads a content-addressed asset file via HTTP `PUT`. */
  async uploadAsset(relPath: string, data: Buffer, timeoutMs = 120_000, signal?: AbortSignal): Promise<void> {
    if (!isValidAssetRelPath(relPath)) {
      throw new Error(`Invalid asset path: ${relPath}`);
    }
    const url = joinUrl(this.baseUrl, this.remoteDir, relPath);
    const contentType = relPath.endsWith('.tar.gz') ? 'application/gzip' : 'application/octet-stream';
    await withFetchTimeout(url, {
      method: 'PUT',
      headers: {
        ...this.headers,
        'Content-Type': contentType,
        'Content-Length': String(data.byteLength),
      },
      body: new Uint8Array(data),
    }, timeoutMs, signal, async (res) => {
      if (res.status < 200 || res.status >= 300) {
        const body = await res.text().catch(() => '');
        throw new Error(`PUT ${relPath} failed: HTTP ${res.status}${body ? ` — ${body.slice(0, 120)}` : ''}`);
      }
      await discardBody(res);
    });
  }

  /** Downloads a content-addressed asset file via HTTP `GET` with hard byte ceiling. */
  async downloadAsset(relPath: string, timeoutMs = 120_000, signal?: AbortSignal): Promise<Buffer> {
    if (!isValidAssetRelPath(relPath)) {
      throw new Error(`Invalid asset path: ${relPath}`);
    }
    const url = joinUrl(this.baseUrl, this.remoteDir, relPath);
    return withFetchTimeout(url, {
      method: 'GET',
      headers: { ...this.headers },
    }, timeoutMs, signal, (res) => readBoundedResponseBuffer(res, relPath));
  }

  /** Lists remote Coopanion backup archives sorted newest-first. */
  async listBackups(timeoutMs = 20_000, signal?: AbortSignal): Promise<RemoteBackupItem[]> {
    const dirUrl = `${joinUrl(this.baseUrl, this.remoteDir)}/`;
    return withFetchTimeout(dirUrl, {
      method: 'PROPFIND',
      headers: {
        ...this.headers,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>',
    }, timeoutMs, signal, async (res) => {
      if (res.status === 404) {
        await discardBody(res);
        return [];
      }
      if (res.status !== 207 && res.status !== 200) {
        await discardBody(res);
        throw new Error(`PROPFIND failed: HTTP ${res.status} ${res.statusText || ''}`.trim());
      }
      const xml = (await readBoundedResponseBuffer(res, 'PROPFIND', MAX_PROPFIND_BYTES)).toString('utf8');
      return parsePropfindBackups(xml);
    });
  }

  /** Uploads a backup archive via HTTP `PUT`. */
  async uploadFile(filename: string, data: Buffer, timeoutMs = 120_000, signal?: AbortSignal): Promise<void> {
    if (!isValidBackupFilename(filename)) {
      throw new Error(`Invalid backup filename: ${filename}`);
    }
    const url = joinUrl(this.baseUrl, this.remoteDir, filename);
    await withFetchTimeout(url, {
      method: 'PUT',
      headers: {
        ...this.headers,
        'Content-Type': 'application/gzip',
        'Content-Length': String(data.byteLength),
      },
      body: new Uint8Array(data),
    }, timeoutMs, signal, async (res) => {
      if (res.status < 200 || res.status >= 300) {
        const body = await res.text().catch(() => '');
        throw new Error(`PUT ${filename} failed: HTTP ${res.status}${body ? ` — ${body.slice(0, 120)}` : ''}`);
      }
      await discardBody(res);
    });
  }

  /** Downloads a backup archive via HTTP `GET` with a hard byte ceiling and body read timeout. */
  async downloadFile(filename: string, timeoutMs = 120_000, signal?: AbortSignal): Promise<Buffer> {
    if (!isValidBackupFilename(filename)) {
      throw new Error(`Invalid backup filename: ${filename}`);
    }
    const url = joinUrl(this.baseUrl, this.remoteDir, filename);
    return withFetchTimeout(url, {
      method: 'GET',
      headers: { ...this.headers },
    }, timeoutMs, signal, (res) => readBoundedResponseBuffer(res, filename));
  }

  /** Deletes a remote backup archive via HTTP `DELETE`. */
  async deleteFile(filename: string, timeoutMs = 20_000, signal?: AbortSignal): Promise<void> {
    if (!isValidBackupFilename(filename)) {
      throw new Error(`Invalid backup filename: ${filename}`);
    }
    const url = joinUrl(this.baseUrl, this.remoteDir, filename);
    await withFetchTimeout(url, {
      method: 'DELETE',
      headers: { ...this.headers },
    }, timeoutMs, signal, async (res) => {
      if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
        await discardBody(res);
        return;
      }
      await discardBody(res);
      throw new Error(`DELETE ${filename} failed: HTTP ${res.status} ${res.statusText || ''}`.trim());
    });
  }
}
