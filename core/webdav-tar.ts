/**
 * Zero-dependency USTAR + PAX `.tar.gz` packer and safe extractor for WebDAV sync.
 *
 * - Supports full UTF-8 filenames and paths longer than 99 bytes via standard PAX (`'x'`) headers.
 * - Strictly rejects path traversal, drive-letter paths, symlinks, hardlinks, and oversized archives.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

export interface TarEntryInput {
  /** Forward-slash relative path inside the archive (e.g. `companion/config.json`). */
  relPath: string;
  bytes: Buffer;
  mtimeMs?: number;
}

export interface ExtractLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
}

const BLOCK = 512;
const MAX_OCTAL_11 = 0o77777777777;
const MAX_PAX_BYTES = 64 * 1024;
const MAX_GLOBAL_PAX_KEYS = 256;
export const MAX_ARCHIVE_FILES = 20_000;
export const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

/** Validates and normalizes an archive entry path; throws on any traversal or unsafe segment. */
export function sanitizeArchivePath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized) throw new Error('Archive entry has empty path');
  if (normalized.includes('\0')) throw new Error(`Archive path contains NUL byte: ${raw}`);
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Archive path must be relative: ${raw}`);
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new Error(`Unsafe archive path segment: ${raw}`);
    }
  }
  return parts.join('/');
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const clamped = Math.max(0, Math.floor(value));
  const str = clamped.toString(8).padStart(length - 1, '0');
  if (str.length > length - 1) {
    throw new Error(`Octal field overflow (${value} in ${length} bytes)`);
  }
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function makeTarHeader(opts: {
  nameAscii: string;
  size: number;
  mtimeSec: number;
  typeflag: string;
  mode?: number;
}): Buffer {
  const hdr = Buffer.alloc(BLOCK, 0);
  const nameBuf = Buffer.from(opts.nameAscii, 'utf8');
  nameBuf.copy(hdr, 0, 0, Math.min(100, nameBuf.length));
  writeOctal(hdr, 100, 8, opts.mode ?? (opts.typeflag === '5' ? 0o755 : 0o644));
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, opts.size);
  writeOctal(hdr, 136, 12, opts.mtimeSec);
  // Checksum field filled with spaces before computing sum
  hdr.fill(0x20, 148, 156);
  hdr.write(opts.typeflag, 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += hdr[i]!;
  const chk = sum.toString(8).padStart(6, '0');
  hdr.write(chk, 148, 6, 'ascii');
  hdr[154] = 0;
  hdr[155] = 0x20;
  return hdr;
}

function encodePaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body, 'utf8');
  let total = bodyLen + String(bodyLen).length;
  while (total !== bodyLen + String(total).length) {
    total = bodyLen + String(total).length;
  }
  return Buffer.from(`${total}${body}`, 'utf8');
}

function padBlock(len: number): Buffer {
  const rem = len % BLOCK;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rem, 0);
}

/** Packs entries into a standard `.tar.gz` buffer. */
export function packTarGz(entries: readonly TarEntryInput[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const relPath = sanitizeArchivePath(entry.relPath);
    const pathBytes = Buffer.from(relPath, 'utf8');
    const isAscii = pathBytes.every((b) => b >= 0x20 && b <= 0x7e);
    const rawMtimeSec = Math.floor((entry.mtimeMs ?? Date.now()) / 1000);
    const mtimeSec = Number.isFinite(rawMtimeSec) ? Math.max(0, Math.min(MAX_OCTAL_11, rawMtimeSec)) : 0;
    const needsPax = !isAscii || pathBytes.length > 99;

    if (needsPax) {
      const paxPayload = encodePaxRecord('path', relPath);
      const paxHeader = makeTarHeader({
        nameAscii: 'PaxHeaders/entry',
        size: paxPayload.length,
        mtimeSec,
        typeflag: 'x',
      });
      chunks.push(paxHeader, paxPayload, padBlock(paxPayload.length));
    }

    const fallbackName = isAscii && pathBytes.length <= 99
      ? relPath
      : relPath.replace(/[^\x20-\x7e]/g, '_').slice(0, 95) || 'file';
    const header = makeTarHeader({
      nameAscii: fallbackName,
      size: entry.bytes.length,
      mtimeSec,
      typeflag: '0',
    });
    chunks.push(header, entry.bytes, padBlock(entry.bytes.length));
  }
  // Standard tar trailer: two 512-byte zero blocks
  chunks.push(Buffer.alloc(BLOCK * 2, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 6 });
  // Normalize RFC 1952 OS byte (offset 9) to 0xff (unknown) so identical tar bytes hash identically across OSes
  if (gz.byteLength >= 10) gz[9] = 0xff;
  return gz;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < BLOCK; i++) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function verifyHeaderChecksum(buf: Buffer, offset: number): boolean {
  const storedRaw = buf.subarray(offset + 148, offset + 156).toString('ascii').replace(/\0.*$/, '').trim();
  if (!/^[0-7]+$/.test(storedRaw)) return false;
  const stored = parseInt(storedRaw, 8);
  if (!Number.isFinite(stored)) return false;
  let unsignedSum = 0;
  for (let i = 0; i < BLOCK; i++) {
    unsignedSum += (i >= 148 && i < 156) ? 0x20 : buf[offset + i]!;
  }
  return stored === unsignedSum;
}

function readCString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const raw = readCString(buf, start, len).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: "${raw}"`);
  }
  const val = parseInt(raw, 8);
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`Invalid tar octal field: "${raw}"`);
  }
  return val;
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp <= pos) break;
    const lenStr = buf.subarray(pos, sp).toString('ascii');
    if (!/^\d+$/.test(lenStr)) break;
    const len = Number(lenStr);
    if (!Number.isSafeInteger(len) || pos + len <= sp + 1 || pos + len > buf.length) break;
    const rec = buf.subarray(sp + 1, pos + len).toString('utf8').replace(/\n$/, '');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

/** Iterates regular files inside a `.tar.gz` buffer with strict safety checks. */
export function readTarGzEntries(
  archive: Buffer,
  limits: ExtractLimits = {},
): Array<{ relPath: string; bytes: Buffer }> {
  const maxFiles = limits.maxFiles ?? MAX_ARCHIVE_FILES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_ARCHIVE_UNCOMPRESSED_BYTES;
  const maxHeaders = maxFiles * 4;
  const tar = gunzipSync(archive, { maxOutputLength: maxTotalBytes + 64 * 1024 * 1024 });

  const entries: Array<{ relPath: string; bytes: Buffer }> = [];
  let offset = 0;
  let totalBytes = 0;
  let headerCount = 0;
  let pendingPax: Record<string, string> | null = null;
  const globalPax = Object.create(null) as Record<string, string>;

  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) break;
    headerCount += 1;
    if (headerCount > maxHeaders) {
      throw new Error(`Archive exceeds maximum header limit (${maxHeaders})`);
    }
    if (!verifyHeaderChecksum(tar, offset)) {
      throw new Error(`Corrupt tar header checksum at offset ${offset}`);
    }
    const nameField = readCString(tar, offset, 100);
    const prefixField = readCString(tar, offset + 345, 155);
    const typeflag = String.fromCharCode(tar[offset + 156]!);
    const headerSize = parseOctal(tar, offset + 124, 12);

    const dataStart = offset + BLOCK;
    const isPaxHeader = typeflag === 'x' || typeflag === 'g';
    if (isPaxHeader && headerSize > MAX_PAX_BYTES) {
      throw new Error(`PAX header exceeds maximum size (${MAX_PAX_BYTES} bytes)`);
    }
    const sizeStr = !isPaxHeader ? (pendingPax?.size ?? globalPax.size) : undefined;
    const size = sizeStr && /^\d+$/.test(sizeStr) ? Number(sizeStr) : headerSize;
    if (!Number.isSafeInteger(size) || size < 0 || dataStart + size > tar.length) {
      throw new Error(`Truncated tar entry at offset ${offset}`);
    }
    const data = tar.subarray(dataStart, dataStart + size);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    offset = dataStart + padded;

    if (typeflag === 'x') {
      pendingPax = parsePaxRecords(data);
      continue;
    }
    if (typeflag === 'g') {
      Object.assign(globalPax, parsePaxRecords(data));
      if (Object.keys(globalPax).length > MAX_GLOBAL_PAX_KEYS) {
        throw new Error(`Global PAX headers exceed maximum key limit (${MAX_GLOBAL_PAX_KEYS})`);
      }
      pendingPax = null;
      continue;
    }

    const rawPath = pendingPax?.path ?? globalPax.path ?? (prefixField ? `${prefixField}/${nameField}` : nameField);
    pendingPax = null;

    if (typeflag === '5') {
      // Validate directory path too so unsafe dirs never sneak past
      if (rawPath && rawPath !== '.' && rawPath !== './') sanitizeArchivePath(rawPath);
      continue;
    }
    if (typeflag !== '0' && typeflag !== '\0') {
      throw new Error(`Unsupported tar entry type "${typeflag}" for "${rawPath}"`);
    }

    const relPath = sanitizeArchivePath(rawPath);
    if (entries.length >= maxFiles) {
      throw new Error(`Archive exceeds maximum file limit (${maxFiles})`);
    }
    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error(`Archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`);
    }
    entries.push({ relPath, bytes: Buffer.from(data) });
  }
  return entries;
}

/** Extracts a `.tar.gz` archive safely into `targetDir`. */
export function extractTarGz(
  archive: Buffer,
  targetDir: string,
  limits: ExtractLimits = {},
): { files: number; bytes: number } {
  const rootAbs = resolve(targetDir);
  mkdirSync(rootAbs, { recursive: true });
  const entries = readTarGzEntries(archive, limits);
  let bytes = 0;
  for (const entry of entries) {
    const dest = resolve(rootAbs, entry.relPath);
    if (dest !== rootAbs && !dest.startsWith(`${rootAbs}${sep}`)) {
      throw new Error(`Archive entry escapes target directory: ${entry.relPath}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.bytes);
    bytes += entry.bytes.length;
  }
  return { files: entries.length, bytes };
}
