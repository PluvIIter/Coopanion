import { describe, expect, it } from 'vitest';
import { functionCall, functionResult, message, record, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import { isProactiveUserMessage, scrubStaleSessionMedia, trimSilentProactiveTail } from '../core/session-media-hygiene.ts';

function withBlob(rec: ContextRecord, handle: string): ContextRecord {
  return {
    ...rec,
    context: {
      ...rec.context,
      blobs: [{ handle, mime: 'image/jpeg', name: `${handle}.jpg`, fallbackText: `image ${handle}` }],
    },
  };
}

describe('core/session-media-hygiene', () => {
  it('detects proactive user message prefixes cleanly', () => {
    expect(isProactiveUserMessage(message('user', '[主动观察] Trigger: visual_spike'))).toBe(true);
    expect(isProactiveUserMessage(message('user', '[主动回看] check match'))).toBe(true);
    expect(isProactiveUserMessage(message('user', '[启动问候] morning'))).toBe(true);
    expect(isProactiveUserMessage(message('user', '[system] hello'))).toBe(false);
    expect(isProactiveUserMessage(message('assistant', '[主动观察] fake'))).toBe(false);
  });

  it('trims a silent proactive tail only when all 4 safety gates pass', () => {
    const sys = message('system', 'system prompt');
    const prior = message('user', 'earlier turn');
    const proactive = withBlob(message('user', '[主动观察] Trigger: heartbeat_game\n[blob log:a.jpg]'), 'log:a.jpg');
    const reasoning = record({ type: 'reasoning', id: 'rs_1', summary: [], content: [] });
    const endCall = functionCall('c1', 'end_turn', '{}');
    const endOut = functionResult('c1', '[turn ended]');

    // Happy path: trims strictly back to minIndex, preserving prefix byte identity
    const records = [sys, prior, proactive, reasoning, endCall, endOut];
    const trimmed = trimSilentProactiveTail(records, { minIndex: 2, spoke: false });
    expect(trimmed).not.toBeNull();
    expect(trimmed).toHaveLength(2);
    expect(trimmed![0]).toBe(sys);
    expect(trimmed![1]).toBe(prior);

    // Gate 1: spoke=true or invalid minIndex -> null
    expect(trimSilentProactiveTail(records, { minIndex: 2, spoke: true })).toBeNull();
    expect(trimSilentProactiveTail(records, { minIndex: 0, spoke: false })).toBeNull();
    expect(trimSilentProactiveTail(records, { minIndex: 99, spoke: false })).toBeNull();

    // Gate 2: non-proactive anchor or external event frame in tail -> null
    expect(trimSilentProactiveTail([sys, prior, message('user', 'user message'), endCall, endOut], { minIndex: 2, spoke: false })).toBeNull();
    const withExternal = {
      ...endOut,
      context: { frame: { events: [{ cursor: 1, ts: 't', type: 'desktop-pet.message', source: 'desktop-pet', start: 0, chars: 5 }] } },
    };
    expect(trimSilentProactiveTail([sys, prior, proactive, endCall, withExternal], { minIndex: 2, spoke: false })).toBeNull();

    // Gate 3: any non-end_turn tool call -> null
    const lookCall = functionCall('c2', 'look_screen', '{}');
    const lookOut = functionResult('c2', 'ok');
    expect(trimSilentProactiveTail([sys, prior, proactive, lookCall, lookOut, endCall, endOut], { minIndex: 2, spoke: false })).toBeNull();

    // Gate 4: assistant text message in tail -> null
    expect(trimSilentProactiveTail([sys, prior, proactive, message('assistant', 'hi'), endCall, endOut], { minIndex: 2, spoke: false })).toBeNull();
  });

  it('scrubs stale media blobs without mutating input and keeps the newest N media records', () => {
    const sys = message('system', 'sys');
    const m1 = withBlob(message('user', 'shot 1'), 'log:1');
    const m2 = withBlob(message('user', 'shot 2'), 'log:2');
    const m3 = withBlob(message('user', 'shot 3'), 'log:3');
    const m4 = withBlob(message('user', 'shot 4'), 'log:4');
    const input = [sys, m1, m2, m3, m4];

    const noOp = scrubStaleSessionMedia([sys, m3, m4], { keepLastMediaTurns: 2 });
    expect(noOp.scrubbedCount).toBe(0);

    const res = scrubStaleSessionMedia(input, { keepLastMediaTurns: 2 });
    expect(res.scrubbedCount).toBe(2);
    expect(res.records[1]!.context.blobs).toBeUndefined();
    expect(res.records[2]!.context.blobs).toBeUndefined();
    expect(res.records[3]!.context.blobs).toHaveLength(1);
    expect(res.records[4]!.context.blobs).toHaveLength(1);
    // Input must remain unmutated
    expect(m1.context.blobs).toHaveLength(1);
    expect(m2.context.blobs).toHaveLength(1);
  });
});
