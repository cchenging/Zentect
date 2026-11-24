/**
 * 🎞️ 解说风格档案（纯函数）：把用户直选的内容体裁 + 既有节奏/钩子参数
 * 派生为一组可执行的写作策略，供步骤3 的 prompt 与 lint 共用。
 *
 * 设计边界：
 * - 只输出「结构与策略」，不写死任何片名、人名、剧情；四体裁只是标签，
 *   背后是 fiction/factual × serialized/standalone × character/concept 三轴的组合。
 * - 节奏、情绪、钩子强度仍由 PipelineParams 决定，本模块不重复发明参数。
 * - 任何无法识别的取值一律回退 series（短剧/剧集为当前主场景），不静默猜测其它体裁。
 */
import type { ContentKind } from '../../../shared/types/entities/editor';

/** 结尾策略：下一集钩子 / 未解问题 / 知识结论 / 主题余韵 */
export type EndingStrategy = 'next_episode' | 'open_question' | 'takeaway' | 'resonance';
/** 叙事结构：三幕 / 单集弧 / 问题-机制-结论 / 观察-背景-回望 */
export type StructureKind = 'three_act' | 'episode_arc' | 'question_answer' | 'chronological';

export interface NarrationProfileInput {
  /** 用户直选体裁（可能来自旧工程而缺失/非法） */
  contentKind?: string;
  /** 叙事节奏：short_fast / mixed / slow_soothing */
  rhythmMode?: string;
  /** 钩子强度 0~1（当前仅用于诊断，结构由体裁决定） */
  hookIntensity?: number;
  /** 角色数量：影响本名预算（群像剧需要更多本名消歧） */
  roleCount?: number;
  /** 单句字数上限（调用方已按节奏算好时可直接覆盖） */
  maxSentenceChars?: number;
}

export interface NarrationProfile {
  contentKind: ContentKind;
  /** 单句字数软上限 */
  maxSentenceChars: number;
  /** 长句目标下限（0 = 该节奏不要求长句交替） */
  longSentenceMin: number;
  /** 本名出现密度上限（次 / 100 字） */
  nameBudgetPer100: number;
  endingStrategy: EndingStrategy;
  structure: StructureKind;
  factPolicy: 'fiction' | 'factual';
  quotePolicy: 'dialogue' | 'interview' | 'none';
  pronounPolicy: 'lead_only' | 'free';
  /** 倒叙时是否要求时间锚点（恒为 true，真正是否触发由 lint 按源时间回跳判断） */
  requireTimeAnchor: boolean;
  language: 'zh';
}

const CONTENT_KIND_LABEL: Record<ContentKind, string> = {
  movie: '电影',
  series: '电视剧',
  science: '科普',
  documentary: '纪录片',
};

/** 把任意字符串归一为合法体裁；非法/缺失 → series */
export function resolveContentKind(raw?: string): ContentKind {
  const v = String(raw || '').trim();
  if (v === 'movie' || v === 'series' || v === 'science' || v === 'documentary') return v;
  return 'series';
}

/** 体裁中文名（日志/UI 共用） */
export function contentKindLabel(kind: ContentKind): string {
  return CONTENT_KIND_LABEL[kind];
}

/**
 * 派生风格档案。
 * @param input 体裁 + 节奏 + 角色数
 * @returns 可执行的写作策略
 */
export function buildNarrationProfile(input: NarrationProfileInput): NarrationProfile {
  const contentKind = resolveContentKind(input.contentKind);
  const rhythm = String(input.rhythmMode || 'mixed');
  const maxSentenceChars = input.maxSentenceChars
    ?? (rhythm === 'short_fast' ? 18 : rhythm === 'slow_soothing' ? 40 : 30);
  // 长短交替只在 mixed 有意义；short_fast 不要求长句，slow_soothing 本身以长句为主
  const longSentenceMin = rhythm === 'mixed'
    ? Math.max(18, Math.round(maxSentenceChars * 0.7))
    : rhythm === 'slow_soothing'
      ? Math.round(maxSentenceChars * 0.75)
      : 0;

  const roleCount = Math.max(0, Number(input.roleCount) || 0);
  const baseNameBudget = contentKind === 'science'
    ? 0.4
    : contentKind === 'documentary'
      ? 0.8
      : contentKind === 'movie'
        ? 1.0
        : 1.2;
  // 群像剧需要更多本名消歧，但密度仍受上限约束
  const nameBudgetPer100 = Number((baseNameBudget * (roleCount > 8 ? 1.5 : roleCount > 4 ? 1.3 : 1)).toFixed(2));

  const isFiction = contentKind === 'movie' || contentKind === 'series';
  return {
    contentKind,
    maxSentenceChars,
    longSentenceMin,
    nameBudgetPer100,
    endingStrategy: contentKind === 'series'
      ? 'next_episode'
      : contentKind === 'science'
        ? 'takeaway'
        : contentKind === 'documentary'
          ? 'resonance'
          : 'open_question',
    structure: contentKind === 'movie'
      ? 'three_act'
      : contentKind === 'series'
        ? 'episode_arc'
        : contentKind === 'science'
          ? 'question_answer'
          : 'chronological',
    factPolicy: isFiction ? 'fiction' : 'factual',
    quotePolicy: contentKind === 'documentary'
      ? 'interview'
      : contentKind === 'science'
        ? 'none'
        : 'dialogue',
    pronounPolicy: contentKind === 'science' ? 'free' : 'lead_only',
    requireTimeAnchor: true,
    language: 'zh',
  };
}

const STRUCTURE_TEXT: Record<StructureKind, string> = {
  three_act: '三幕式：建置（人物/处境/核心矛盾）→ 对抗（升级/反转/代价）→ 结局（回扣开篇，给出明确判断）。',
  episode_arc: '单集弧：钩子（本集最强冲突）→ 背景（怎么走到这一步）→ 升级（对抗与反制）→ 本集收口 → 下一集钩子。',
  question_answer: '问题-机制-结论：先抛出一个具体问题，再用证据/机制解释清楚，最后给出可带走的结论或判断。',
  chronological: '观察-背景-变化-回望：按时间/事件推进，先给现场，再补背景，最后回到主题与人的处境。',
};

const ENDING_TEXT: Record<EndingStrategy, string> = {
  next_episode: '结尾 1~2 段必须落到**下一集的具体冲突或未解问题**上，素材只能来自片尾台词/画面；若片尾没有下一集线索，改为一个明确的未解问题。严禁纯抒情收尾。',
  open_question: '结尾 1~2 段回扣开篇问题，给出明确判断/代价落点，允许一丝余味，但不得引入新人物或新悬念。',
  takeaway: '结尾 1~2 段给出**可带走的结论**（一句能复述的判断或行动建议），不回扣人物命运，不煽情。',
  resonance: '结尾 1~2 段回扣主题与人的处境，克制收束，不强行拔高，也不制造虚假悬念。',
};

const QUOTE_TEXT: Record<NarrationProfile['quotePolicy'], string> = {
  dialogue: '原声引用以**人物对白**为主；歌词、配乐人声、环境噪声一律不得作为原声段。',
  interview: '原声引用优先**当事人陈述/采访/关键现场声**；配乐歌词同样不得保留。',
  none: '一般不留原声；只有专家/当事人的一句关键原话可保留，其余全部用解说覆盖。',
};

const FACT_TEXT: Record<NarrationProfile['factPolicy'], string> = {
  fiction: '可推测人物动机与心理，但不得编造未出现的情节、人物、台词；证据必须来自已给出的画面/台词。',
  factual: '所有数字、人名、机构、结论必须来自 ASR/画面/大纲；不确定就不写，严禁“数据显示/研究表明”这类无来源表述，严禁编造案例。',
};

/**
 * 生成注入 prompt 的体裁规则块。优先于后文通用五幕/结尾指令。
 * @param profile 已派生的档案
 */
export function buildNarrationDirectives(profile: NarrationProfile): string {
  const label = CONTENT_KIND_LABEL[profile.contentKind];
  const rhythmLines: string[] = [];
  if (profile.longSentenceMin > 0) {
    rhythmLines.push(
      `- 长短交替（硬性）：单句上限 ${profile.maxSentenceChars} 字；每 4 段至少 1 段写到 ${profile.longSentenceMin}~${profile.maxSentenceChars} 字；禁止连续 3 段都在 ${Math.max(12, Math.round(profile.maxSentenceChars * 0.55))} 字以内。`,
    );
  } else {
    rhythmLines.push(`- 单句上限 ${profile.maxSentenceChars} 字；本档不要求长句交替，但不得连续 4 段字数完全相同。`);
  }
  return `## 🎞️ 内容体裁规则（${label}，优先于后文通用结构/结尾指令；冲突时以本块为准）
- 结构：${STRUCTURE_TEXT[profile.structure]}
- 结尾：${ENDING_TEXT[profile.endingStrategy]}
- 事实边界：${FACT_TEXT[profile.factPolicy]}
- 原声引用：${QUOTE_TEXT[profile.quotePolicy]}
- 人名与称谓：本名出现密度不得超过每 100 字 ${profile.nameBudgetPer100} 次；同一段最多出现 1 次本名；首次出场用全名，同一场景后续用「她/他」或身份词；同一段出现两个及以上角色时，必须用姓名/称谓消歧，禁止都用「她」。
${rhythmLines.join('\n')}
- 倒叙过渡：若采用倒叙/闪回，回到起源处必须写一句时间锚点（示例“而这一切，要从……说起”仅示意，禁止照抄固定句式）；顺叙不要加。
- 去重：同一信息只讲一次；后文若必须复述，必须带来新增信息（因果/代价/反转），否则删除。`;
}
