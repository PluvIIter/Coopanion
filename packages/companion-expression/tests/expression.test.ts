import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuxiliaryModelClient, ModelPoolStore } from 'companion-runtime';
import {
  BUILTIN_SLOP_RULES,
  ExpressionGuard,
  hasReDoSRisk,
  mineHabitualCandidates,
  SlopFilter,
  UserDirectivesStore,
  validateCustomSlopRule,
  verifyBehaviorEvidence,
} from '../src/index.ts';

describe('companion-expression anti-slop & persona protection', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function makeDir() {
    const d = mkdtempSync(join(tmpdir(), 'companion-expr-'));
    dirs.push(d);
    return d;
  }

  it('rewrites repeated AI cliches deterministically starting from 2nd occurrence without mutating input', async () => {
    const filter = new SlopFilter();
    expect(BUILTIN_SLOP_RULES.length).toBeGreaterThanOrEqual(60);
    expect(filter.activeRuleCount).toBeGreaterThanOrEqual(60);
    const original = [
      '她嘴角微微勾起一抹弧度，说今天真开心。',
      '听到这话，她嘴角轻轻勾起一丝笑意。',
      '我完全理解你的感受，如果你有任何其他问题，请随时告诉我。',
      '我完全理解你的心情，如果你有任何需要随时告诉我。',
    ];
    const snapshot = [...original];
    const res = filter.rewriteSequence(original);
    // Input array untouched
    expect(original).toEqual(snapshot);
    // First occurrence untouched; second occurrence rewritten
    expect(res.texts[0]).toBe(original[0]);
    expect(res.texts[1]).not.toContain('嘴角轻轻勾起一丝笑意');
    expect(res.texts[3]).not.toContain('我完全理解你的心情');
    expect(res.rewrites).toBeGreaterThanOrEqual(3);
    // Deterministic across runs
    expect(filter.rewriteSequence(original).texts).toEqual(res.texts);

    // Default expression config leaves SlopFilter off as an opt-in fallback for cliché-prone models
    const defaultGuard = new ExpressionGuard(makeDir());
    expect(defaultGuard.getConfig().slopFilterEnabled).toBe(false);
    expect(defaultGuard.rewriteAssistantHistory(original).rewrites).toBe(0);
    defaultGuard.updateConfig({ slopFilterEnabled: true });
    expect(defaultGuard.rewriteAssistantHistory(original).rewrites).toBeGreaterThanOrEqual(3);
    await defaultGuard.flush();
  });

  it('mines habitual phrases across >= 3 distinct sessions and respects user overrides', async () => {
    const dir = makeDir();
    const turns = [
      { ts: '2026-12-10T10:00:00Z', text: '没关系慢慢来嘛，今天也辛苦了' },
      { ts: '2026-12-11T10:00:00Z', text: '没关系慢慢来嘛，先喝口水' },
      { ts: '2026-12-12T10:00:00Z', text: '没关系慢慢来嘛，别着急' },
    ];
    const mined = mineHabitualCandidates(turns, 3);
    expect(mined.some((m) => m.phrase.includes('没关系慢慢来嘛'))).toBe(true);

    const guard = new ExpressionGuard(dir);
    await guard.habitual.recompute(turns, '# 我是谁\n我是简洁的朋友', null);
    expect(guard.habitual.getAvoidList().some((p) => p.includes('没关系慢慢来嘛'))).toBe(true);

    // User allows a phrase explicitly -> removed from avoid list
    const phrase = guard.habitual.getAvoidList()[0]!;
    guard.habitual.setOverride(phrase, 'allow');
    expect(guard.habitual.getAvoidList()).not.toContain(phrase);
  });

  it('extracts user directives, enforces zero-leak hard gate, and runs weekly behavior review', async () => {
    const dir = makeDir();
    const tierStore = new ModelPoolStore(dir);
    tierStore.upsertProfile({ id: 'expr-chat', capability: 'chat', baseUrl: 'https://mock.test/v1', model: 'm', apiKey: 'k' });
    tierStore.bindSlot('expression.analysis', 'expr-chat');

    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      const sys = body.messages?.[0]?.content ?? '';
      let reply = '{}';
      if (sys.includes('沟通禁令')) {
        reply = JSON.stringify({ hasDirective: true, rule: '不要再提加班和 KPI', keywords: ['加班', 'KPI'] });
      } else if (sys.includes('去 AI 味质检员')) {
        reply = JSON.stringify({
          reminders: [
            { text: '回复太长像写工作报告，收回到一两句口语', evidenceQuotes: ['我们需要注意', '综上所述', '总结如下'] },
            { text: '编造的不存在习惯（应被代码侧过滤）', evidenceQuotes: ['完全没出现过的词'] },
          ],
        });
      }
      return new Response(JSON.stringify({
        model: 'm',
        choices: [{ message: { content: reply } }],
        usage: { prompt_tokens: 20, completion_tokens: 20 },
      }), { status: 200 });
    }) as typeof fetch;

    const client = new AuxiliaryModelClient({ store: tierStore, fetchImpl: fakeFetch });
    const guard = new ExpressionGuard(dir);

    const extracted = await guard.observeUserMessage('以后别再提加班和 KPI 了，烦死了', client);
    expect(extracted?.rule).toContain('加班');

    // Hard gate blocks drafts containing forbidden words and returns only { blocked, hitCount }
    const blocked = guard.checkProactiveDirectives('晚上还在加班吗？');
    expect(blocked).toEqual({ blocked: true, hitCount: 1 });
    expect(guard.checkProactiveDirectives('晚上吃了什么好吃的？')).toEqual({ blocked: false, hitCount: 0 });

    // Weekly behavior review
    await guard.runPeriodicReview(
      [
        { ts: '2026-12-10T10:00:00Z', text: '第一点我们需要注意...' },
        { ts: '2026-12-11T10:00:00Z', text: '第二点综上所述...' },
        { ts: '2026-12-12T10:00:00Z', text: '第三点总结如下...' },
      ],
      '# 我是谁\n我说话简短自然',
      client,
    );
    const prefix = guard.renderPrefixBlock();
    expect(prefix).toContain('不要再提加班');
    expect(prefix).toContain('一两句口语');
    // Code-side evidence verification MUST reject fabricated quotes!
    expect(prefix).not.toContain('编造的不存在习惯');

    // Mixed English habitual phrase mining & custom slop rule toggle/add/remove
    const enMined = mineHabitualCandidates([
      { ts: '2026-12-10T10:00:00Z', text: 'Sounds really awesome to me!' },
      { ts: '2026-12-11T10:00:00Z', text: 'Sounds really awesome today!' },
      { ts: '2026-12-12T10:00:00Z', text: 'Sounds really awesome again!' },
    ], 3);
    expect(enMined.some((m) => m.phrase.includes('sounds really'))).toBe(true);

    const addedRule = guard.addCustomSlopRule({
      name: 'test custom cliche',
      pattern: '务必记得喝热水',
      replacements: ['记得补点水'],
    });
    expect(guard.getSnapshot().slopStats.customTotal).toBe(1);
    guard.toggleSlopRule(addedRule.id, false);
    expect(guard.getSnapshot().slopRules.find((r) => r.id === addedRule.id)?.enabled).toBe(false);
    expect(guard.removeCustomSlopRule(addedRule.id)).toBe(true);
    await guard.flush();
  });

  it('handles multi-digit capture groups ($10) in EN_007/EN_017, prevents custom group leaks, matches case-insensitively, blocks ReDoS, and mines 3-char CJK phrases', () => {
    const filter = new SlopFilter([], true);
    // P0 #6: EN_007 has 10 capture groups ($10); occurrence #2 MUST NOT turn $10 into `$1 + "0"`!
    const lipRes = filter.rewriteSequence([
      'He bit his lower lip softly.',
      'He bit his lower lip again.',
    ]);
    expect(lipRes.rewrites).toBe(1);
    expect(lipRes.texts[1]).not.toMatch(/0\s+lower\s+lip/i);
    expect(lipRes.texts[1]).not.toContain('hishe0');

    // EN_018 capitalized occurrence matches via `i` flag
    const predRes = filter.rewriteSequence([
      'Like a predator eyeing its prey, he waited.',
      'Like a predator stalking its prey, he moved.',
    ]);
    expect(predRes.rewrites).toBe(1);
    expect(predRes.texts[1]).not.toMatch(/predator/i);

    // Custom rule with 0 capture groups referencing $1/$2 MUST NOT inject match offset or whole utterance
    const customFilter = new SlopFilter([{
      id: 'c_leak',
      name: 'leak test',
      pattern: 'FOOBAR',
      flags: 'g',
      replacements: ['CLEAN-$1-$2'],
    }], false);
    const leakRes = customFilter.rewriteSequence(['prefix FOOBAR', 'second FOOBAR suffix']);
    expect(leakRes.texts[1]).toBe('second CLEAN-- suffix');

    // ReDoS structural guard rejects nested parens, bounded quantifiers, and quantified alternations
    expect(hasReDoSRisk('((a)+)+')).toBe(true);
    expect(hasReDoSRisk('(a+){5}')).toBe(true);
    expect(hasReDoSRisk('(a|aa)+')).toBe(true);
    expect(validateCustomSlopRule({ id: 'x', name: 'bad', pattern: '((a)+)+', replacements: ['ok'] }).ok).toBe(false);

    // 3-character Chinese habitual phrases are mined cleanly (both punctuated and unpunctuated 4–8 char clauses)
    const zh3 = mineHabitualCandidates([
      { ts: '2026-12-10T10:00:00Z', text: '说实话我觉得不错' },
      { ts: '2026-12-11T10:00:00Z', text: '说实话今天有点困' },
      { ts: '2026-12-12T10:00:00Z', text: '说实话这样挺好的' },
    ], 3);
    expect(zh3.some((m) => m.phrase === '说实话')).toBe(true);

    // Sticky `y` regex flag is rejected by custom rule validator
    expect(validateCustomSlopRule({ id: 'y_bad', name: 'sticky', pattern: 'foo', flags: 'gy', replacements: ['bar'] }).ok).toBe(false);
  });

  it('does not advance habitual updatedAt when LLM verdict classification fails (preserves retry)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'companion-expr-r3-'));
    dirs.push(dir);
    const tierStore = new ModelPoolStore(dir);
    tierStore.upsertProfile({ id: 'expr-fail', capability: 'chat', baseUrl: 'https://fail.mock/v1', model: 'm', apiKey: 'k' });
    tierStore.bindSlot('expression.analysis', 'expr-fail');
    const failingClient = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => new Response('upstream 500', { status: 500 })) as unknown as typeof fetch,
    });
    const guard = new ExpressionGuard(join(dir, 'expr'));
    const messages = [
      { ts: '2026-12-10T10:00:00Z', text: '说实话我觉得不错' },
      { ts: '2026-12-11T10:00:00Z', text: '说实话今天有点困' },
      { ts: '2026-12-12T10:00:00Z', text: '说实话这样挺好的' },
    ];
    await guard.habitual.recompute(messages, '', failingClient);
    // LLM failed, so updatedAt must remain null so periodic scheduler retries after 6h instead of waiting 7d
    expect(guard.habitual.getLastUpdatedAt()).toBeNull();
    await guard.flush();
    await tierStore.flush();
  });

  it('catches expanded ReDoS patterns, keeps EN_031/ZH_006/ZH_021/ZH_033 semantically intact, enforces word-boundary directives, guards readError, and rejects 2-char evidence fillers', async () => {
    // 1. ReDoS catches optional inside quantified group, adjacent overlapping quantifiers, and named/lookaround backrefs
    expect(hasReDoSRisk('(a?){30}')).toBe(true);
    expect(hasReDoSRisk('.*.*')).toBe(true);
    expect(hasReDoSRisk('\\w+\\w+')).toBe(true);
    expect(hasReDoSRisk('\\d+\\w+')).toBe(true);
    expect(hasReDoSRisk('[a-z]+[a-z]+')).toBe(true);
    expect(hasReDoSRisk('(?<x>a)\\k<x>+')).toBe(true);
    expect(hasReDoSRisk('(?=(a+))\\1')).toBe(true);
    expect(hasReDoSRisk('\\d+\\D+')).toBe(false);
    expect(hasReDoSRisk('\\s+\\S+')).toBe(false);
    expect(hasReDoSRisk('\\w+\\W+')).toBe(false);
    expect(hasReDoSRisk('你好\\s+世界')).toBe(false);
    expect(hasReDoSRisk('\\bfoo\\s+\\w+\\b')).toBe(false);

    // 2. Built-in slop rules never mangle "As an AI, I can't..." or negated/warning Chinese sentences
    const filter = new SlopFilter([], true);
    const aiRes = filter.rewriteSequence([
      "As an AI, I can't open local files.",
      "As an AI, I can't open local files.",
    ]);
    expect(aiRes.rewrites).toBe(1);
    expect(aiRes.texts[1]).not.toContain('ping me');
    expect(aiRes.texts[1]).not.toContain('.,');

    const zhNeg = filter.rewriteSequence([
      '千万不要下意识地答应，也别忍不住开口。',
      '千万不要下意识地答应，也别忍不住开口。',
    ]);
    expect(zhNeg.rewrites).toBe(0);
    expect(zhNeg.texts[1]).toBe(zhNeg.texts[0]);

    const zhWarn = filter.rewriteSequence([
      '需要注意的是，千万不要删除系统文件。',
      '需要注意的是，千万不要删除系统文件。',
    ]);
    expect(zhWarn.rewrites).toBe(1);
    expect(zhWarn.texts[1]).not.toMatch(/^(?:对了|说白了)/);

    // 3. Directives disallow 1-char CJK keywords, enforce ASCII word boundaries, and include matched rule/keyword
    const dir = makeDir();
    const dirsStore = new UserDirectivesStore(dir);
    const added = dirsStore.addManual('别提ex和加班', ['班', 'ex', '加班']);
    expect(added.keywords).toEqual(['ex', '加班']);
    expect(dirsStore.checkHardGate('See you next time with an example text.').blocked).toBe(false);
    const hitEx = dirsStore.checkHardGate('Did your ex call today?');
    expect(hitEx.blocked).toBe(true);
    expect(hitEx.matches).toHaveLength(1);
    expect(hitEx.matches[0]).toMatchObject({ rule: '别提ex和加班', keyword: 'ex' });
    await dirsStore.flush();

    // 4. Startup readError blocks overwriting user_directives.json / habitual_phrases.json / behavior_notes.json
    const { mkdirSync, statSync } = await import('node:fs');
    const blockedDir = join(dir, 'blocked');
    mkdirSync(join(blockedDir, 'user_directives.json'), { recursive: true });
    mkdirSync(join(blockedDir, 'habitual_phrases.json'), { recursive: true });
    mkdirSync(join(blockedDir, 'behavior_notes.json'), { recursive: true });
    const blockedGuard = new ExpressionGuard(blockedDir);
    expect(blockedGuard.directives.isLoadBlocked()).toBe(true);
    expect(blockedGuard.habitual.isLoadBlocked()).toBe(true);
    expect(blockedGuard.behavior.isLoadBlocked()).toBe(true);
    blockedGuard.directives.addManual('test rule', ['test']);
    await blockedGuard.flush();
    expect(statSync(join(blockedDir, 'user_directives.json')).isDirectory()).toBe(true);

    // 5. verifyBehaviorEvidence requires >= 4-char quotes (rejects 2-char fillers like "好的")
    expect(verifyBehaviorEvidence(['好的，知道了', '好的，没问题', '好的，马上'], ['好的'])).toBe(0);
    expect(verifyBehaviorEvidence(['综上所述我建议...', '综上所述请检查...'], ['综上所述'])).toBe(2);

    // 6. HabitualPhraseStore treats empty `{ verdicts: {} }` as failure (does not advance updatedAt)
    const tierStore = new ModelPoolStore(dir);
    tierStore.upsertProfile({ id: 'expr-empty', capability: 'chat', baseUrl: 'https://empty.mock/v1', model: 'm', apiKey: 'k' });
    tierStore.bindSlot('expression.analysis', 'expr-empty');
    const emptyClient = new AuxiliaryModelClient({
      store: tierStore,
      fetchImpl: (async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ verdicts: {} }) } }],
      }), { status: 200 })) as typeof fetch,
    });
    const habGuard = new ExpressionGuard(join(dir, 'hab-empty'));
    await habGuard.habitual.recompute([
      { ts: '2026-12-10T10:00:00Z', text: '说实话我觉得不错' },
      { ts: '2026-12-11T10:00:00Z', text: '说实话今天有点困' },
      { ts: '2026-12-12T10:00:00Z', text: '说实话这样挺好的' },
    ], '', emptyClient);
    expect(habGuard.habitual.getLastUpdatedAt()).toBeNull();
    await habGuard.flush();
    await tierStore.flush();
  });
});
