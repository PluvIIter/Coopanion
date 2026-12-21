import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorldHost } from 'cortico/core/types.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInternalCompanionBus } from '../src/internal-bus.ts';
import { CLIPBOARD_SNAPSHOT_MAX_AGE_MS, OsSensorsWorld } from '../src/context/os-sensors-module.ts';
import {
  ClipboardWatcher,
  decodeClipboardUtf16,
  isIgnoredMediaSession,
  parseToastXml,
  readRecentNotifications,
  sanitizeClipboardText,
  scrubNotificationText,
} from '../src/sensors/win-sensors.ts';

describe('cortico-world-os-sensors', () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('scrubs OTP/passwords from Toast XML and secrets/length from clipboard', () => {
    expect(parseToastXml('<toast><visual><binding><text>Chat</text><text>Hello &amp; welcome</text></binding></visual></toast>')).toEqual({
      title: 'Chat',
      body: 'Hello & welcome',
    });
    expect(scrubNotificationText('Bank', 'Your verification code is 123456')).toBeNull();
    expect(scrubNotificationText('短信', '验证码 987654，请勿泄露')).toBeNull();
    expect(scrubNotificationText('Calendar', 'Meeting at 1400 on port 8080')).toEqual({ title: 'Calendar', body: 'Meeting at 1400 on port 8080' });
    expect(scrubNotificationText('Alert', 'Use code: 482910 now')).toEqual({ title: 'Alert', body: 'Use code: **** now' });

    expect(sanitizeClipboardText('sk-proj-1234567890abcdef1234567890')).toBeNull();
    expect(sanitizeClipboardText('password=mySecretPassword123')).toBeNull();
    const long = sanitizeClipboardText('a'.repeat(400))!;
    expect(long.length).toBe(301);
  });

  it('skips clipboard reads on sensitive foreground and privacy mode without leaking on exit or dropping on lock error', () => {
    let seq = 1;
    let text: string | null | undefined = 'ordinary note';
    const watcher = new ClipboardWatcher({
      getSequence: () => seq,
      readText: () => text,
    });
    expect(watcher.poll({ enabled: true, privacyMode: false, sensitiveForeground: false })?.text).toBe('ordinary note');
    // Transient lock failure (`undefined`) keeps latest and does not advance sequence
    seq = 2;
    text = undefined;
    expect(watcher.poll({ enabled: true, privacyMode: false, sensitiveForeground: false })?.text).toBe('ordinary note');
    text = 'retried copy';
    expect(watcher.poll({ enabled: true, privacyMode: false, sensitiveForeground: false })?.text).toBe('retried copy');
    // Sensitive window advances lastSequence without reading; returning to normal window must NOT read seq=3
    seq = 3;
    text = 'plain password copied in vault';
    expect(watcher.poll({ enabled: true, privacyMode: false, sensitiveForeground: true })?.text).toBe('retried copy');
    expect(watcher.poll({ enabled: true, privacyMode: false, sensitiveForeground: false })?.text).toBe('retried copy');
    // Privacy mode clears cache AND advances lastSequence so text copied during privacy is NOT read on exit
    seq = 4;
    text = 'secret copied during privacy';
    expect(watcher.poll({ enabled: true, privacyMode: true, sensitiveForeground: false })).toBeNull();
    expect(watcher.getLatest()).toBeNull();
    expect(watcher.poll({ enabled: true, privacyMode: false, sensitiveForeground: false })).toBeNull();
  });

  it('reads wpndatabase.db read-only via node:sqlite with blocklist & OTP filtering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-wpn-'));
    dirs.push(dir);
    const dbPath = join(dir, 'wpndatabase.db');
    const sqliteMod = await import('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void }; close(): void };
    };
    const db = new sqliteMod.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE NotificationHandler (RecordId INTEGER PRIMARY KEY, PrimaryId TEXT);
      CREATE TABLE Notification (Id INTEGER PRIMARY KEY, HandlerId INTEGER, Type TEXT, Payload TEXT, ArrivalTime INTEGER, ExpiryTime INTEGER);
    `);
    db.prepare('INSERT INTO NotificationHandler (RecordId, PrimaryId) VALUES (?, ?)').run(1, 'com.example.Chat');
    db.prepare('INSERT INTO NotificationHandler (RecordId, PrimaryId) VALUES (?, ?)').run(2, 'com.example.Blocked');
    const recentFt = (Date.now() + 11644473600000) * 10000;
    const ins = db.prepare('INSERT INTO Notification (Id, HandlerId, Type, Payload, ArrivalTime, ExpiryTime) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run(1, 1, 'toast', '<toast><visual><binding><text>Alice</text><text>Ping!</text></binding></visual></toast>', recentFt, 0);
    ins.run(2, 1, 'toast', '<toast><visual><binding><text>Auth</text><text>您的验证码是 554433</text></binding></visual></toast>', recentFt + 10000000, 0);
    ins.run(3, 2, 'toast', '<toast><visual><binding><text>Spam</text><text>Buy now</text></binding></visual></toast>', recentFt + 20000000, 0);
    db.close();

    const items = await readRecentNotifications({ dbPath, blocklist: ['blocked'], limit: 5 });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ appId: 'Chat', title: 'Alice', body: 'Ping!' });
  });

  it('registers blocks, kills helper on privacy/stop, omits desktop battery, and serves os_get_status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-world-'));
    dirs.push(dir);
    let privacy = false;
    const syncSpy = vi.fn();
    const stopSpy = vi.fn();
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: {
          sync: syncSpy,
          stop: stopSpy,
          resetForStart: () => {},
          clearCache: () => {},
          isRunning: () => !privacy,
          getLatest: () => ({
            media: { title: 'Track A', artist: 'Artist B', album: '', appId: 'music', status: 'Playing' },
            audio: { volumePct: 42, muted: false, deviceName: 'Speakers' },
          }),
        },
        clipboard: {
          poll: () => null,
          getLatest: () => null,
          clear: () => {},
        },
        readBattery: () => null,
        readNotifications: async () => [],
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);

    // Default config: media & hardware ON, notifications & clipboard OFF
    const snap = await bus.osSensors!.readAuthorizedSnapshot(Date.now());
    expect(snap.media?.text).toContain('Track A - Artist B');
    expect(snap.hardware?.text).toContain('音量 42%');
    expect(snap.notifications).toBeNull();
    expect(snap.clipboard).toBeNull();
    const tool = world.tools().find((t) => t.name === 'os_get_status')!;
    const out = await tool.handler({}, {} as never) as string;
    expect(out).toContain('Track A - Artist B');
    expect(out).toContain('音量 42%');
    expect(out).not.toContain('电量');

    // Privacy mode pauses helper and blocks tool/snapshot
    privacy = true;
    bus.emitGuardrailsChanged();
    expect(syncSpy.mock.calls.at(-1)?.[0]).toMatchObject({ privacyMode: true, media: false, audio: false });
    const privSnap = await bus.osSensors!.readAuthorizedSnapshot(Date.now());
    expect(privSnap.media).toBeNull();
    expect(privSnap.hardware).toBeNull();
    expect(await tool.handler({}, {} as never)).toContain('privacy mode');

    await world.stop();
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(bus.osSensors).toBeNull();
  });

  it('invalidates cached notifications immediately when notificationBlocklist changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-bl-'));
    dirs.push(dir);
    let rows = [{ id: 1, appId: 'SpamApp', title: 'Promo', body: 'Sale', arrivalMs: 1000 }];
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => false, getLatest: () => ({ media: null, audio: null }) },
        clipboard: { poll: () => null, getLatest: () => null, clear: () => {} },
        readBattery: () => null,
        readNotifications: async ({ blocklist }) => rows.filter((r) => !blocklist.some((b) => r.appId.toLowerCase().includes(b.toLowerCase()))),
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ notificationsEnabled: true });
    await world.pollOnce(Date.now() + 20_000);
    expect((await bus.osSensors!.readAuthorizedSnapshot(Date.now())).notifications).not.toBeNull();

    await world.saveConfig({ notificationBlocklist: ['spam'] });
    expect((await bus.osSensors!.readAuthorizedSnapshot(Date.now())).notifications).toBeNull();
    await world.stop();
  });

  it('advances clipboard sequence through OsSensorsWorld privacy transitions instead of resetting to -1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-priv-clip-'));
    dirs.push(dir);
    let privacy = false;
    let seq = 1;
    let text = 'before privacy';
    const watcher = new ClipboardWatcher({ getSequence: () => seq, readText: () => text });
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => false, getLatest: () => ({ media: null, audio: null }) },
        clipboard: watcher,
        readBattery: () => null,
        readNotifications: async () => [],
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ clipboardEnabled: true });
    expect((await bus.osSensors!.readAuthorizedSnapshot(Date.now())).clipboard?.text).toContain('before privacy');

    // Copy secret while privacy mode is ON, then turn privacy OFF without any intermediate poll.
    privacy = true;
    bus.emitGuardrailsChanged();
    seq = 2;
    text = 'bare-password-copied-during-privacy';
    privacy = false;
    bus.emitGuardrailsChanged();
    expect((await bus.osSensors!.readAuthorizedSnapshot(Date.now())).clipboard).toBeNull();
    await world.stop();
  });

  it.runIf(process.platform === 'win32')('decodes UTF-16LE buffers safely via GlobalLock without str16 pointer dereference', async () => {
    const koffi = (await import('koffi')).default;
    const kernel32 = koffi.load('kernel32.dll');
    const GlobalAlloc = kernel32.func('void * __stdcall GlobalAlloc(uint32 uFlags, size_t dwBytes)');
    const GlobalLock = kernel32.func('void * __stdcall GlobalLock(void *hMem)');
    const GlobalUnlock = kernel32.func('int __stdcall GlobalUnlock(void *hMem)');
    const GlobalFree = kernel32.func('void * __stdcall GlobalFree(void *hMem)');
    const GlobalSize = kernel32.func('size_t __stdcall GlobalSize(void *hMem)');
    const RtlMoveMemory = kernel32.func('void __stdcall RtlMoveMemory(void *dst, const void *src, size_t len)');

    const cases: Array<[string, string]> = [
      ['Hello 世界\0tail', 'Hello 世界'],
      ['\0', ''],
      ['ABCDE', 'ABCDE'],
    ];

    for (const [raw, expected] of cases) {
      const src = Buffer.from(raw, 'utf16le');
      const handle = GlobalAlloc(0x0042, src.length);
      expect(handle).toBeTruthy();
      let locked = false;
      try {
        const ptr = GlobalLock(handle);
        expect(ptr).toBeTruthy();
        locked = true;
        RtlMoveMemory(ptr, src, src.length);
        expect(decodeClipboardUtf16(koffi, ptr, Number(GlobalSize(handle)))).toBe(expected);
        expect(decodeClipboardUtf16(koffi, ptr, 0)).toBeNull();
        expect(decodeClipboardUtf16(koffi, ptr, 1)).toBeNull();
      } finally {
        if (locked) GlobalUnlock(handle);
        GlobalFree(handle);
      }
    }
    expect(decodeClipboardUtf16(koffi, null, 64)).toBeNull();
  });

  it('emits first media_changed after empty init and ignores notification dismissals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-ev-'));
    dirs.push(dir);
    let media: { title: string; artist: string; album: string; appId: string; status: 'Playing' | 'Paused' } | null = null;
    let notifs = [
      { id: 10, appId: 'Chat', title: 'A', body: 'first', arrivalMs: 1000 },
      { id: 11, appId: 'Chat', title: 'B', body: 'second', arrivalMs: 2000 },
    ];
    const emitted: Array<{ kind: string; summary: string }> = [];
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.onCompanionEvent((ev) => emitted.push({ kind: ev.kind, summary: ev.summary }));
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => true, getLatest: () => ({ media, audio: null }) },
        clipboard: { poll: () => null, getLatest: () => null, clear: () => {} },
        readBattery: () => null,
        readNotifications: async () => notifs,
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ mediaEnabled: true, notificationsEnabled: true });

    // Poll 1 establishes baseline without emitting
    await world.pollOnce(20_000);
    expect(emitted).toHaveLength(0);

    // First song starts playing -> must emit media_changed (no longer swallowed by empty lastMediaKey)
    media = { title: 'Song One', artist: 'Band', album: '', appId: 'music', status: 'Playing' };
    await world.pollOnce(22_000);
    expect(emitted.filter((e) => e.kind === 'media_changed')).toHaveLength(1);

    // Dismissing an older notification must NOT emit a false notification_arrived
    notifs = [notifs[0]!];
    await world.pollOnce(35_000);
    expect(emitted.filter((e) => e.kind === 'notification_arrived')).toHaveLength(0);

    // A genuinely new notification ID emits notification_arrived
    notifs = [{ id: 12, appId: 'Chat', title: 'C', body: 'new msg', arrivalMs: 35_000 }, notifs[0]!];
    await world.pollOnce(50_000);
    expect(emitted.filter((e) => e.kind === 'notification_arrived')).toHaveLength(1);
    await world.stop();
  });

  it('sets helperNeeded=false when media/hardware are disabled and skips readBattery when disabled or stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-gate-'));
    dirs.push(dir);
    let batteryCalls = 0;
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => false, getLatest: () => ({ media: null, audio: null }) },
        clipboard: { poll: () => null, getLatest: () => null, clear: () => {} },
        readBattery: () => { batteryCalls += 1; return { percent: 80, charging: true, onAc: true }; },
        readNotifications: async () => [],
      },
    });
    // Stopped -> never polls battery and helperNeeded is false
    expect(world.getDebugSnapshot().helperNeeded).toBe(false);
    expect(world.getDebugSnapshot().battery).toBeNull();
    expect(batteryCalls).toBe(0);

    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ enabled: true, mediaEnabled: false, hardwareEnabled: false });
    expect(world.getDebugSnapshot().helperNeeded).toBe(false);
    expect(world.getDebugSnapshot().battery).toBeNull();
    expect(batteryCalls).toBe(0);

    await world.saveConfig({ enabled: false, mediaEnabled: true, hardwareEnabled: true });
    expect(world.getDebugSnapshot().helperNeeded).toBe(false);
    expect(world.getDebugSnapshot().battery).toBeNull();
    expect(batteryCalls).toBe(0);

    await world.saveConfig({ enabled: true, hardwareEnabled: true });
    const enabledSnap = world.getDebugSnapshot();
    expect(enabledSnap.helperNeeded).toBe(true);
    expect(enabledSnap.battery?.percent).toBe(80);
    expect(batteryCalls).toBe(1);
    await world.stop();
  });

  it('ignores Coopanion TTS media session without resetting real music baseline', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-tts-ignore-'));
    dirs.push(dir);
    expect(isIgnoredMediaSession({ title: 'TTS Streaming Audio Player', artist: '', album: '', appId: 'chrome', status: 'Playing' })).toBe(true);
    expect(isIgnoredMediaSession({ title: 'tts streaming audio player', artist: '', album: '', appId: 'x', status: 'Paused' })).toBe(true);
    expect(isIgnoredMediaSession({ title: 'Some Audio', artist: '', album: '', appId: 'ai.pal.coopanion', status: 'Playing' })).toBe(true);
    expect(isIgnoredMediaSession({ title: 'Some Audio', artist: '', album: '', appId: 'ai.pal.coopanion.dev', status: 'Playing' })).toBe(true);
    expect(isIgnoredMediaSession({ title: 'Whirling-In-Rags', artist: 'Sea Power', album: '', appId: 'music.exe', status: 'Playing' })).toBe(false);

    let media: { title: string; artist: string; album: string; appId: string; status: string } | null = {
      title: 'Whirling-In-Rags',
      artist: 'Sea Power',
      album: '',
      appId: 'music.exe',
      status: 'Playing',
    };
    const emitted: Array<{ kind: string; summary: string }> = [];
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.onCompanionEvent((ev) => emitted.push({ kind: ev.kind, summary: ev.summary }));
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => true, getLatest: () => ({ media, audio: null }) },
        clipboard: { poll: () => null, getLatest: () => null, clear: () => {} },
        readBattery: () => null,
        readNotifications: async () => [],
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ mediaEnabled: true, hardwareEnabled: false, notificationsEnabled: false, clipboardEnabled: false });

    // First poll sees ignored TTS session -> initializes media baseline as empty
    media = { title: 'TTS Streaming Audio Player', artist: '', album: '', appId: 'ai.pal.coopanion.dev', status: 'Playing' };
    await world.pollOnce(8_000);
    expect(emitted).toHaveLength(0);

    // First real song after initial ignored TTS session MUST emit media_changed
    media = { title: 'Whirling-In-Rags', artist: 'Sea Power', album: '', appId: 'music.exe', status: 'Playing' };
    await world.pollOnce(10_000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ kind: 'media_changed', summary: 'Whirling-In-Rags - Sea Power' });
    emitted.length = 0;

    // Transient TTS playback session must be ignored everywhere
    media = { title: 'TTS Streaming Audio Player', artist: '', album: '', appId: 'ai.pal.coopanion.dev', status: 'Playing' };
    await world.pollOnce(12_000);
    expect(emitted).toHaveLength(0);
    expect((await bus.osSensors!.readAuthorizedSnapshot(12_000)).media).toBeNull();
    const tool = world.tools().find((t) => t.name === 'os_get_status')!;
    expect(await tool.handler({}, {} as never)).not.toContain('TTS Streaming Audio Player');

    // Original song returning must NOT emit a duplicate media_changed
    media = { title: 'Whirling-In-Rags', artist: 'Sea Power', album: '', appId: 'music.exe', status: 'Playing' };
    await world.pollOnce(14_000);
    expect(emitted).toHaveLength(0);

    // Different song emits media_changed normally
    media = { title: 'Track Two', artist: 'Sea Power', album: '', appId: 'music.exe', status: 'Playing' };
    await world.pollOnce(16_000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ kind: 'media_changed', summary: 'Track Two - Sea Power' });
    await world.stop();
  });

  it('expires clipboard from passive authorized snapshots after max age while keeping os_get_status available', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-clip-ttl-'));
    dirs.push(dir);
    let seq = 1;
    let text = 'https://example.com/share';
    const watcher = new ClipboardWatcher({ getSequence: () => seq, readText: () => text });
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => false, getLatest: () => ({ media: null, audio: null }) },
        clipboard: watcher,
        readBattery: () => null,
        readNotifications: async () => [],
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ clipboardEnabled: true, mediaEnabled: false, hardwareEnabled: false, notificationsEnabled: false });

    const t0 = 1_000_000;
    await world.pollOnce(t0);
    const freshSnap = await bus.osSensors!.readAuthorizedSnapshot(t0 + 10_000);
    expect(freshSnap.clipboard?.text).toContain('https://example.com/share');
    expect(freshSnap.clipboard?.fresh).toBe(true);

    const expiredAt = t0 + CLIPBOARD_SNAPSHOT_MAX_AGE_MS + 1_000;
    const expiredSnap = await bus.osSensors!.readAuthorizedSnapshot(expiredAt);
    expect(expiredSnap.clipboard).toBeNull();

    // Explicit os_get_status tool still reads the latest clipboard snippet on demand
    const tool = world.tools().find((t) => t.name === 'os_get_status')!;
    expect(await tool.handler({}, {} as never)).toContain('https://example.com/share');

    // Copying new text refreshes the TTL
    seq = 2;
    text = 'new-copied-link';
    await world.pollOnce(expiredAt + 2_000);
    const refreshedSnap = await bus.osSensors!.readAuthorizedSnapshot(expiredAt + 3_000);
    expect(refreshedSnap.clipboard?.text).toContain('new-copied-link');
    expect(refreshedSnap.clipboard?.fresh).toBe(true);
    await world.stop();
  });

  it('keeps clipboard timestamp immutable across sensitive round-trips and snapshot-before-poll reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-clip-imm-'));
    dirs.push(dir);
    let seq = 1;
    let text = 'https://example.com/early';
    let sensitive = false;
    const watcher = new ClipboardWatcher({ getSequence: () => seq, readText: () => text });
    const emitted: Array<{ kind: string; summary: string }> = [];
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => false,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: false, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    bus.desktopContext = {
      isSensitiveForeground: () => sensitive,
    } as never;
    bus.onCompanionEvent((ev) => emitted.push({ kind: ev.kind, summary: ev.summary }));
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: { sync: () => {}, stop: () => {}, resetForStart: () => {}, clearCache: () => {}, isRunning: () => false, getLatest: () => ({ media: null, audio: null }) },
        clipboard: watcher,
        readBattery: () => null,
        readNotifications: async () => [],
      },
    });
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    await world.saveConfig({ clipboardEnabled: true, mediaEnabled: false, hardwareEnabled: false, notificationsEnabled: false });

    // Initialize baseline empty, then capture via readAuthorizedSnapshot BEFORE pollOnce runs
    const t0 = 2_000_000;
    seq = 1;
    text = 'init-note';
    await world.pollOnce(t0 - 10_000);
    seq = 2;
    text = 'https://example.com/early';
    const earlySnap = await bus.osSensors!.readAuthorizedSnapshot(t0);
    expect(earlySnap.clipboard?.updatedAt).toBe(t0);

    // Subsequent pollOnce must NOT drift updatedAt from t0 to t0 + 1000
    await world.pollOnce(t0 + 1_000);
    const afterPollSnap = await bus.osSensors!.readAuthorizedSnapshot(t0 + 2_000);
    expect(afterPollSnap.clipboard?.updatedAt).toBe(t0);
    emitted.length = 0;

    // Wait past TTL, enter sensitive window (no copy), then exit sensitive window:
    // must NOT emit fake clipboard_updated or resurrect expired clipboard as fresh
    const expiredAt = t0 + CLIPBOARD_SNAPSHOT_MAX_AGE_MS + 5_000;
    sensitive = true;
    await world.pollOnce(expiredAt);
    sensitive = false;
    await world.pollOnce(expiredAt + 2_000);
    expect(emitted.filter((e) => e.kind === 'clipboard_updated')).toHaveLength(0);
    expect((await bus.osSensors!.readAuthorizedSnapshot(expiredAt + 3_000)).clipboard).toBeNull();
    await world.stop();
  });

  it('gates isMediaPlaying() on running state, privacy mode, config flags, and non-ignored Playing status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-os-media-'));
    dirs.push(dir);
    let privacy = false;
    let media: { title: string; artist: string; album: string; appId: string; status: string } | null = {
      title: 'Movie',
      artist: 'Channel',
      album: '',
      appId: 'potplayermini64.exe',
      status: 'Playing',
    };
    const bus = createInternalCompanionBus({
      guardrails: {
        isPrivacyMode: () => privacy,
        isQuietHours: () => false,
        getSnapshot: () => ({ privacyMode: privacy, quietHoursEnabled: false, quietStartHour: 0, quietEndHour: 0 }),
      },
    });
    const world = new OsSensorsWorld({
      deployDir: dir,
      bus,
      backends: {
        helper: {
          sync: () => {},
          stop: () => {},
          resetForStart: () => {},
          clearCache: () => {},
          isRunning: () => true,
          getLatest: () => ({ media, audio: null }),
        },
        clipboard: { poll: () => null, getLatest: () => null, clear: () => {} },
        readBattery: () => null,
        readNotifications: async () => [],
      },
    });
    expect(world.isMediaPlaying()).toBe(false);
    await world.start({ pushDeferred: () => {}, modelFacts: { accepts: () => true } } as unknown as WorldHost);
    expect(world.isMediaPlaying()).toBe(true);
    expect(bus.osSensors?.isMediaPlaying?.()).toBe(true);

    media = { ...media, status: 'Paused' };
    expect(world.isMediaPlaying()).toBe(false);

    media = { title: 'TTS Streaming Audio Player', artist: '', album: '', appId: 'ai.pal.coopanion', status: 'Playing' };
    expect(world.isMediaPlaying()).toBe(false);

    media = { title: 'Video', artist: '', album: '', appId: 'chrome.exe', status: 'Playing' };
    expect(world.isMediaPlaying()).toBe(true);

    privacy = true;
    expect(world.isMediaPlaying()).toBe(false);
    privacy = false;
    expect(world.isMediaPlaying()).toBe(true);

    await world.saveConfig({ mediaEnabled: false });
    expect(world.isMediaPlaying()).toBe(false);

    await world.stop();
    expect(world.isMediaPlaying()).toBe(false);
  });
});
