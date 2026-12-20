/**
 * Applies a staged WebDAV restore (`<homeDir>.restore-pending.json`) safely inside the Electron main
 * process BEFORE `CoreHost` spawns Core, ensuring zero file locks and zero in-memory overwrites.
 *
 * Preserves:
 * - `<homeDir>/models` (large local ASR weights)
 * - `<homeDir>/companion/webdav-sync` (local WebDAV endpoint configuration)
 * - Local `COMPANION_WEBDAV_PASSWORD` (and all local `.env*` secrets when `included.apiKeys === false`)
 * - Local `figures/` or chat history when excluded from the backup
 * - Up to 2 local rollback copies (`home.pre-restore-<timestamp>`) beside `homeDir`
 */
const { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve } = require('node:path');

const MARKER_SUFFIX = '.restore-pending.json';
const STAGED_NAME_RE = /^home\.pending-restore-[A-Za-z0-9._-]+$/;
const PRE_RESTORE_PREFIX = 'home.pre-restore-';
const MAX_ROLLBACK_COPIES = 2;

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

function renameWithRetry(src, dst, attempts = 8, baseDelayMs = 150) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || i === attempts - 1) throw err;
      sleepSync(baseDelayMs * (i + 1));
    }
  }
  throw lastErr;
}

function readEnvValue(file, key) {
  if (!existsSync(file)) return null;
  try {
    const content = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const m = new RegExp(`^[ \\t\\uFEFF]*${key}[ \\t]*=[ \\t]*([^\\r\\n]+)`, 'm').exec(content);
    const val = m ? m[1].trim() : '';
    return val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

function chmodSecret(file) {
  try { chmodSync(file, 0o600); } catch { /* ignore on non-POSIX */ }
}

function isEnvFileName(name) {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.');
}

function upsertEnvKey(file, key, value) {
  if (!value) return;
  let lines = [];
  if (existsSync(file)) {
    try { lines = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/); } catch { lines = []; }
  }
  const re = new RegExp(`^[ \\t\\uFEFF]*${key}[ \\t]*=`);
  let found = false;
  const out = [];
  for (const line of lines) {
    if (re.test(line)) {
      if (!found) {
        out.push(`${key}=${value}`);
        found = true;
      }
      continue;
    }
    if (line.length > 0) out.push(line);
  }
  if (!found) out.push(`${key}=${value}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${out.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSecret(file);
}

function removeEnvKey(file, key) {
  if (!existsSync(file)) return;
  let lines = [];
  try { lines = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/); } catch { return; }
  const re = new RegExp(`^[ \\t\\uFEFF]*${key}[ \\t]*=`);
  if (!lines.some((line) => re.test(line))) return;
  const kept = lines.filter((line) => line.length > 0 && !re.test(line));
  if (kept.length === 0) {
    try { rmSync(file, { force: true }); } catch { /* ignore */ }
    return;
  }
  writeFileSync(file, `${kept.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSecret(file);
}

function isContainedWithin(rootReal, targetReal) {
  const lhs = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const rhs = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
  const rel = relative(lhs, rhs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasUnsafePathSegment(rootDir, relPosix) {
  if (isSymlinkPath(rootDir)) return true;
  let rootReal = null;
  try {
    if (existsSync(rootDir)) rootReal = realpathSync(rootDir);
  } catch {
    return true;
  }
  const parts = relPosix.split('/');
  let cur = rootDir;
  for (const part of parts) {
    cur = join(cur, part);
    if (isSymlinkPath(cur)) return true;
    if (rootReal && existsSync(cur)) {
      try {
        if (!isContainedWithin(rootReal, realpathSync(cur))) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

function copyIfMissing(homeDir, stagedDir, relPosix) {
  if (hasUnsafePathSegment(homeDir, relPosix) || hasUnsafePathSegment(stagedDir, relPosix)) return;
  const src = join(homeDir, ...relPosix.split('/'));
  const dst = join(stagedDir, ...relPosix.split('/'));
  if (!existsSync(src) || existsSync(dst)) return;
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
}

const DEFAULT_PRESERVE_PATHS = ['models', 'companion/webdav-sync'];
const DEFAULT_PRESERVE_ENV_KEYS = [{ file: 'companion/.env.companion', key: 'COMPANION_WEBDAV_PASSWORD' }];

function isSymlinkPath(filePath) {
  try { return lstatSync(filePath).isSymbolicLink(); } catch { return false; }
}

function normalizeRelativePosix(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) return null;
  const cleaned = trimmed.replace(/\\/g, '/').replace(/\/+$/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return parts.join('/');
}

function resolvePreservePaths(marker) {
  const list = Array.isArray(marker?.preservePaths) ? marker.preservePaths : DEFAULT_PRESERVE_PATHS;
  const out = [];
  for (const raw of list) {
    const rel = normalizeRelativePosix(raw);
    if (rel && !out.includes(rel)) out.push(rel);
  }
  return out;
}

function resolvePreserveEnvKeys(marker) {
  const list = Array.isArray(marker?.preserveEnvKeys) ? marker.preserveEnvKeys : DEFAULT_PRESERVE_ENV_KEYS;
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rel = normalizeRelativePosix(item.file);
    const key = typeof item.key === 'string' && /^[A-Z0-9_]+$/i.test(item.key.trim()) ? item.key.trim() : null;
    if (rel && key) out.push({ file: rel, key });
  }
  return out;
}

function removeStagedEnvFiles(stagedDir, skipPrefixes) {
  const walk = (absDir, relPrefix) => {
    let dirents;
    try { dirents = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const relPosix = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const lowerRel = relPosix.toLowerCase();
      const absChild = join(absDir, d.name);
      if (d.isDirectory()) {
        if (skipPrefixes.has(lowerRel) || lowerRel === 'companion/workspace/.git') continue;
        walk(absChild, relPosix);
      } else if (d.isFile() && isEnvFileName(d.name)) {
        try { rmSync(absChild, { force: true }); } catch { /* ignore */ }
      }
    }
  };
  walk(stagedDir, '');
}

function copyLocalEnvFiles(homeDir, stagedDir, skipPrefixes) {
  removeStagedEnvFiles(stagedDir, skipPrefixes);
  const walk = (absDir, relPrefix) => {
    let dirents;
    try { dirents = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const relPosix = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const lowerRel = relPosix.toLowerCase();
      const absChild = join(absDir, d.name);
      if (d.isDirectory()) {
        if (skipPrefixes.has(lowerRel) || lowerRel === 'companion/workspace/.git') continue;
        walk(absChild, relPosix);
      } else if (d.isFile() && isEnvFileName(d.name)) {
        if (hasUnsafePathSegment(homeDir, relPosix) || hasUnsafePathSegment(stagedDir, relPosix)) continue;
        const dst = join(stagedDir, ...relPosix.split('/'));
        if (lowerRel.startsWith('companion/') || existsSync(dirname(dst))) {
          mkdirSync(dirname(dst), { recursive: true });
          writeFileSync(dst, readFileSync(absChild), { mode: 0o600 });
          chmodSecret(dst);
        }
      }
    }
  };
  walk(homeDir, '');
}

function preserveLocalFilesIntoStaged(homeDir, stagedDir, marker) {
  const included = marker.included || {};
  const preservePaths = resolvePreservePaths(marker);
  const preserveEnvKeys = resolvePreserveEnvKeys(marker);
  const skipPrefixes = new Set(['models', ...preservePaths.map((p) => p.toLowerCase())]);

  // Preserve marker-declared local directories/files verbatim across restore (e.g. plugin config/state)
  for (const rel of preservePaths) {
    if (rel.toLowerCase() === 'models') continue;
    if (hasUnsafePathSegment(homeDir, rel) || hasUnsafePathSegment(stagedDir, rel)) continue;
    const localTarget = join(homeDir, ...rel.split('/'));
    const stagedTarget = join(stagedDir, ...rel.split('/'));
    if (existsSync(localTarget)) {
      rmSync(stagedTarget, { recursive: true, force: true });
      mkdirSync(dirname(stagedTarget), { recursive: true });
      cpSync(localTarget, stagedTarget, { recursive: true });
    }
  }

  // If backup excluded API keys, keep all local .env* files (companion/.env, .env.companion, providers/*/.env, etc.)
  if (included?.apiKeys !== true) {
    copyLocalEnvFiles(homeDir, stagedDir, skipPrefixes);
  }

  // Always preserve marker-declared device-local env keys (never adopt them from a remote archive)
  for (const rule of preserveEnvKeys) {
    if (hasUnsafePathSegment(homeDir, rule.file) || hasUnsafePathSegment(stagedDir, rule.file)) continue;
    const localEnv = join(homeDir, ...rule.file.split('/'));
    const stagedEnv = join(stagedDir, ...rule.file.split('/'));
    const localVal = readEnvValue(localEnv, rule.key);
    if (localVal) {
      upsertEnvKey(stagedEnv, rule.key, localVal);
    } else {
      removeEnvKey(stagedEnv, rule.key);
    }
  }

  // Preserve excluded optional categories from local home if omitted from backup
  if (included?.figures === false) {
    copyIfMissing(homeDir, stagedDir, 'companion/data/figures');
  }
  if (included?.chatHistory === false) {
    copyIfMissing(homeDir, stagedDir, 'companion/data/session-main.jsonl');
    copyIfMissing(homeDir, stagedDir, 'companion/data/usage.jsonl');
    copyIfMissing(homeDir, stagedDir, 'companion/data/runs');
    copyIfMissing(homeDir, stagedDir, 'companion/data/media');
  }
}

function pruneOldRollbacks(parentDir) {
  try {
    const dirs = readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith(PRE_RESTORE_PREFIX))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const old of dirs.slice(MAX_ROLLBACK_COPIES)) {
      try { rmSync(join(parentDir, old), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * Checks for `<homeDir>.restore-pending.json` and atomically swaps the staged directory into `homeDir`.
 * Returns `{ applied: boolean, rollbackDir?: string, error?: string }`.
 */
function applyPendingHomeRestore(homeDir, warn = () => {}) {
  if (!homeDir || typeof homeDir !== 'string') return { applied: false };
  const homeAbs = resolve(homeDir);
  const markerFile = `${homeAbs}${MARKER_SUFFIX}`;
  if (!existsSync(markerFile)) return { applied: false };

  const parentDir = dirname(homeAbs);
  let marker;
  try {
    marker = JSON.parse(readFileSync(markerFile, 'utf8'));
  } catch (err) {
    warn(`webdav-sync: unreadable restore marker, skipping: ${err?.message ?? err}`);
    try { rmSync(markerFile, { force: true }); } catch { /* ignore */ }
    return { applied: false, error: 'unreadable marker' };
  }

  const stagedName = typeof marker?.stagedName === 'string' ? marker.stagedName : '';
  if (!STAGED_NAME_RE.test(stagedName)) {
    warn(`webdav-sync: invalid staged restore directory name "${stagedName}", skipping`);
    try { rmSync(markerFile, { force: true }); } catch { /* ignore */ }
    return { applied: false, error: 'invalid staged name' };
  }
  const stagedDir = join(parentDir, stagedName);
  if (!existsSync(stagedDir) || isSymlinkPath(stagedDir)) {
    warn(`webdav-sync: staged restore directory missing or symlinked (${stagedName}), clearing marker`);
    try { rmSync(markerFile, { force: true }); } catch { /* ignore */ }
    return { applied: false, error: 'staged dir missing' };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rollbackDir = join(parentDir, `${PRE_RESTORE_PREFIX}${stamp}`);
  const localModels = join(homeAbs, 'models');
  const stagedModels = join(stagedDir, 'models');
  let movedModels = false;
  let movedHome = false;

  try {
    if (existsSync(homeAbs)) {
      preserveLocalFilesIntoStaged(homeAbs, stagedDir, marker);
      if (existsSync(localModels)) {
        if (existsSync(stagedModels)) rmSync(stagedModels, { recursive: true, force: true });
        renameWithRetry(localModels, stagedModels);
        movedModels = true;
      }
      renameWithRetry(homeAbs, rollbackDir);
      movedHome = true;
    }
    renameWithRetry(stagedDir, homeAbs);
    try { rmSync(markerFile, { force: true }); } catch { /* ignore */ }
    pruneOldRollbacks(parentDir);
    return { applied: true, rollbackDir: movedHome ? rollbackDir : undefined };
  } catch (err) {
    const msg = err?.message ?? String(err);
    warn(`webdav-sync: failed to swap staged restore into ${homeAbs}: ${msg}`);
    // Roll back to prior home directory cleanly before removing marker or staging directory
    let rollbackOk = true;
    try {
      if (movedHome && !existsSync(homeAbs) && existsSync(rollbackDir)) {
        renameWithRetry(rollbackDir, homeAbs);
      }
      if (movedModels && existsSync(stagedModels) && existsSync(homeAbs) && !existsSync(localModels)) {
        renameWithRetry(stagedModels, localModels);
      }
      if (movedHome && !existsSync(homeAbs)) rollbackOk = false;
      if (movedModels && !existsSync(localModels)) rollbackOk = false;
    } catch (rbErr) {
      rollbackOk = false;
      warn(`webdav-sync: rollback encountered error: ${rbErr?.message ?? rbErr}`);
    }
    if (rollbackOk) {
      try { rmSync(stagedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { rmSync(markerFile, { force: true }); } catch { /* ignore */ }
    }
    return { applied: false, error: msg };
  }
}

module.exports = { applyPendingHomeRestore };
