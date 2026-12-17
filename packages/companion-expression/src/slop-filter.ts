/**
 * Prompt-side deterministic AI-slop rewriter (`promptOnly`).
 *
 * Design ported from N.E.K.O.'s `slop_filter`:
 * - NEVER modifies persisted conversation history or what the user sees on screen.
 * - Inspects only the outgoing LLM request's assistant turns (`message` with role='assistant'
 *   and `function_call` to speaking tools like `pet_say`).
 * - Starting from the 2nd occurrence (`SLOP_REPEAT_THRESHOLD = 2`) of a stock AI cliché rule,
 *   deterministically replaces it with a natural varied alternative so the model stops imitating
 *   its own recurring clichés.
 */
import { createHash } from 'node:crypto';

export interface SlopRule {
  id: string;
  name: string;
  pattern: string;
  flags?: string;
  replacements: readonly string[];
}

export const SLOP_REPEAT_THRESHOLD = 2;

export const BUILTIN_SLOP_RULES: readonly SlopRule[] = [
  {
    id: 'ZH_001',
    name: 'heart pounding wildly',
    pattern: '(心脏|心跳|心)(?:不受控制地|疯狂地?|猛烈地?|剧烈地?)(?:砰砰|怦怦|咚咚)?(?:地)?跳(?:动|得飞快|个不停)?',
    replacements: ['$1漏跳了一拍', '$1一下子失了节奏', '$1在胸口撞了一下', '$1忽然发紧', '$1快得自己都听得见'],
  },
  {
    id: 'ZH_002',
    name: 'corner of mouth curling',
    pattern: '嘴角(?:微微|轻轻|缓缓)?(?:勾起|扬起|上扬|挑起|噙着|带着)(?:了)?一(?:抹|丝|缕|道)?(?:弧度|笑意|微笑|笑容|浅笑)',
    replacements: ['忍不住笑了笑', '嘴角翘了翘', '笑意藏不住了', '轻轻笑了一下', '脸上露出一点笑'],
  },
  {
    id: 'ZH_003',
    name: 'something flashing through eyes',
    pattern: '(眼底|眼中|眼里|眸中|眸底|目光中)(?:闪过|划过|掠过|浮现出?|涌起)(?:了)?一(?:丝|抹|缕|道|瞬|阵)([^，。、！？\\s]{1,6}?)(?=[，。、！？\\s]|$)',
    replacements: ['$1藏不住的$2', '$1一下子露出了$2', '$1透出一点$2', '$1带着$2'],
  },
  {
    id: 'ZH_004',
    name: 'breath catching',
    pattern: '呼吸(?:不由得|不由自主地|猛地|骤然)?(?:一窒|一滞|一顿|急促起来|微乱|乱了|变得急促|变得凌乱)',
    replacements: ['呼吸卡了一下', '气息乱了半拍', '一口气差点没接上', '吸气顿了一下'],
  },
  {
    id: 'ZH_005',
    name: 'ear roots reddening',
    pattern: '耳根(?:子)?(?:不由得|忍不住|瞬间|一下子|渐渐|微微)?(?:泛红|发红|发烫|发热|红了|烧了起来)',
    replacements: ['耳朵尖悄悄红了', '耳后有点发烫', '脸还没红耳朵先热了', '耳垂染上一点红'],
  },
  {
    id: 'ZH_006',
    name: 'warm current in chest',
    pattern: '心里(?:不由得|不禁|瞬间|顿时)?(?:涌起|泛起|流过|划过)(?:了)?一(?:股|阵|丝|缕)?暖(?:流|意)',
    replacements: ['心里一下子踏实了不少', '听着真让人高兴', '心里暖烘烘的', '觉得挺受用的'],
  },
  {
    id: 'ZH_007',
    name: 'customer service empathy opener',
    pattern: '(?:我完全理解你的(?:感受|心情|想法)|非常理解你现在的(?:心情|处境)|我能感受到你的(?:不易|压力|疲惫))[，。！!]*',
    replacements: ['听起来真挺折腾人的，', '这也难怪你会有这种感觉，', '换作是我也会这样想，', '嗯，我懂你的意思，'],
  },
  {
    id: 'ZH_008',
    name: 'assistant sign-off cliche',
    pattern: '(?:如果你(?:还?有)?任何(?:其他)?(?:问题|需要|想法)[，,]?(?:请)?随时告诉我|有任何需要随时叫我|祝你(?:一切顺利|今天愉快|工作顺利))[。！!~～]*',
    replacements: ['有事再叫我。', '先这样，需要帮忙吱一声。', '回头再聊。'],
  },
  {
    id: 'ZH_009',
    name: 'air freezing dramatic cliche',
    pattern: '空气(?:仿佛|好像|似乎)?(?:在一瞬间)?(?:凝固|静止|安静)(?:了)?(?:一般|似的)?',
    replacements: ['一下子安静了下来', '两边都没接话', '场面顿了两秒'],
  },
  {
    id: 'ZH_010',
    name: 'summary lecture transitions',
    pattern: '(?:总的来说|综上所述|需要注意的是|值得注意的是|换句话说)[，,:：]',
    replacements: ['说白了，', '简单讲，', '对了，', '顺带一提，'],
  },
  {
    id: 'EN_001',
    name: 'helpful assistant filler',
    pattern: '\\b(?:as an ai|i completely understand how you feel|feel free to let me know if you need anything else|let me know if you have any other questions)\\b[.!]*',
    flags: 'gi',
    replacements: ['I hear you.', 'Just ping me if you need anything.', 'Got it.'],
  },
];

interface CompiledRule {
  id: string;
  regex: RegExp;
  replacements: readonly string[];
}

function deterministicPick(ruleId: string, occurrence: number, matchText: string, pool: readonly string[]): string {
  const hash = createHash('sha256').update(`${ruleId}:${occurrence}:${matchText}`).digest();
  const idx = hash.readUInt32BE(0) % pool.length;
  return pool[idx]!;
}

/**
 * Rewrites repeated AI clichés across a sequence of assistant text strings.
 * Occurrence #1 of each rule is left untouched; occurrence #2+ is deterministically rewritten.
 */
export class SlopFilter {
  private readonly compiled: CompiledRule[];

  constructor(customRules: readonly SlopRule[] = [], includeBuiltins = true) {
    const all = [...(includeBuiltins ? BUILTIN_SLOP_RULES : []), ...customRules];
    this.compiled = [];
    for (const r of all) {
      if (!r.pattern || r.pattern.length > 240 || !r.replacements.length) continue;
      // Reject obvious nested quantifiers (basic ReDoS guard) and zero-length matching patterns
      if (/\([^)]*[+*][^)]*\)[+*]/.test(r.pattern)) continue;
      try {
        const flags = r.flags?.includes('g') ? r.flags : `${r.flags ?? ''}g`;
        const regex = new RegExp(r.pattern, flags);
        if (regex.test('')) continue;
        regex.lastIndex = 0;
        this.compiled.push({ id: r.id, regex, replacements: r.replacements });
      } catch { /* skip malformed custom regex */ }
    }
  }

  /**
   * Rewrites an ordered list of assistant utterances (oldest to newest), returning new strings
   * and the count of clichés rewritten. Does not mutate the input array.
   */
  rewriteSequence(texts: readonly string[], threshold = SLOP_REPEAT_THRESHOLD): { texts: string[]; rewrites: number } {
    const counts = new Map<string, number>();
    let rewrites = 0;

    const out = texts.map((orig) => {
      let current = orig;
      for (const rule of this.compiled) {
        rule.regex.lastIndex = 0;
        if (!rule.regex.test(current)) continue;
        rule.regex.lastIndex = 0;
        current = current.replace(rule.regex, (...args) => {
          const fullMatch = String(args[0] ?? '');
          const n = (counts.get(rule.id) ?? 0) + 1;
          counts.set(rule.id, n);
          if (n < threshold) return fullMatch;
          rewrites += 1;
          const template = deterministicPick(rule.id, n, fullMatch, rule.replacements);
          // Expand $1..$9 capture groups safely
          return template.replace(/\$(\d)/g, (_, d) => String(args[Number(d)] ?? ''));
        });
      }
      return current;
    });

    return { texts: out, rewrites };
  }
}
