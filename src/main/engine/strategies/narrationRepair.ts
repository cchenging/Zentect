/**
 * ✍️ 违规段定向修复（纯函数 + 单次 LLM 调用外壳）
 *
 * 只修两类体检违规，且只改命中段、不增删段落：
 * - RHYTHM：把长串短句中「每 3 段里的第 3 段」扩写到长句区间，打断连续短句；
 * - ENDING：按体裁结尾策略重写最后 1~2 段，落到具体钩子/结论。
 *
 * 硬边界：不得改变 id、不得新增事实、不得与相邻段重复；原声段一律不进入候选。
 */
import type { NarrationProfile } from './narrationProfile';
import type { LintShot } from './narrationLint';
import { normalizeNarrationPunctuation } from '../../../shared/utils/scriptPunctuation';

export interface RepairTarget {
  id: string;
  reason: 'RHYTHM' | 'ENDING';
  text: string;
  prevText?: string;
  nextText?: string;
  /** 邻域上下文（前后各 3 段），用于候选去重校验；不进入提示词正文之外的额外约束 */
  nearTexts?: string[];
}

export interface RepairApplied {
  id: string;
  reason: RepairTarget['reason'];
  before: string;
  after: string;
}

export interface RepairOutcome {
  applied: RepairApplied[];
  rejected: string[];
  /** 拒绝原因计数：超长 / 过短 / 与邻段重复，便于日志一眼看出该放宽哪条规则 */
  rejectReasons: { tooLong: number; tooShort: number; duplicate: number };
  /** 因「过短」被拒的候选（含字数）：下一轮回灌给模型，明确告知「上次只写了 N 字」 */
  shortRejects: Array<{ id: string; text: string; len: number }>;
}

const MAX_TARGETS = 12;
/** 字幕安全框容量（与 breakLongParagraphs 的 SUB_MAX 同口径）：重写后的单段不得超过它，否则会被下游再切碎 */
const SUB_MAX = 24;

function isNarration(s: LintShot): boolean {
  if (s?.keepOriginalAudio === true || s?.type === 'original_audio') return false;
  return String(s?.text || '').trim().length > 0;
}

function segId(s: LintShot, idx: number): string {
  return String(s?.id || s?.shotId || `idx_${idx}`);
}

function len(text: string): number {
  return String(text || '').replace(/\s+/g, '').length;
}

/** 字 bigram 集合（去标点）：与 lint 的 DUP_NGRAM 同口径，用于拒绝「改完与邻段语义重复」的候选 */
function bigrams(text: string): Set<string> {
  const s = String(text || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** 候选与邻段相似度 ≥ 该阈值即判为重复。取 0.60（高于体检的 0.55）：
 *  短句共用主语/介词时 bigram 天然重叠，0.45 会把「正常换了说法的扩写」全枪毙（实测一轮 7/7 全拒）；
 *  而体检阈值更低，保证守卫放行的改写不会再被体检测回。 */
const DUP_THRESHOLD = 0.6;

/** 取 narration 下标 k 的前后各 2 段文本（去空），供候选去重校验 */
function nearOf(narration: Array<{ s: LintShot }>, k: number): string[] {
  const out: string[] = [];
  for (let d = 1; d <= 2; d++) {
    if (narration[k - d]) out.push(String(narration[k - d].s.text || ''));
    if (narration[k + d]) out.push(String(narration[k + d].s.text || ''));
  }
  return out.map((t) => t.trim()).filter(Boolean);
}

/**
 * 选出需要定向修复的段落。
 * @param shots 定稿段落
 * @param profile 体裁档案
 * @param violationCodes 本轮命中的违规码（只处理 LEN_MONOTONY / ENDING_WEAK）
 */
export function selectRepairTargets(
  shots: LintShot[],
  profile: NarrationProfile,
  violationCodes: Set<string>,
): RepairTarget[] {
  const narration = shots.map((s, i) => ({ s, i })).filter(({ s }) => isNarration(s));
  if (narration.length === 0) return [];

  const picked = new Map<string, RepairTarget>();
  const threshold = Math.max(12, Math.round(profile.maxSentenceChars * 0.55));
  // 结尾两段必须留位：命中 ENDING_WEAK 时把节奏重写的额度压到 MAX_TARGETS-2，避免末尾截断丢掉结尾段
  const rhythmCap = violationCodes.has('ENDING_WEAK') ? MAX_TARGETS - 2 : MAX_TARGETS;

  if (violationCodes.has('LEN_MONOTONY')) {
    // 找出连续短句段，按「每组 3 段改第 3 段」打断，保证改后最长连续短句 ≤2
    let start = -1;
    const runs: Array<[number, number]> = [];
    for (let k = 0; k <= narration.length; k++) {
      const short = k < narration.length && len(String(narration[k].s.text || '')) <= threshold;
      if (short && start < 0) start = k;
      if (!short && start >= 0) {
        if (k - start >= 3) runs.push([start, k - 1]);
        start = -1;
      }
    }
    // 先修最长的 run：短句占比高时 run 很多，若不排序，额度会被前面的短 run 吃光，最长的 run 纹丝不动
    runs.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0]));
    for (const [from, to] of runs) {
      for (let k = from + 2; k <= to; k += 3) {
        if (picked.size >= rhythmCap) break;
        const { s, i } = narration[k];
        const id = segId(s, i);
        picked.set(id, {
          id,
          reason: 'RHYTHM',
          text: String(s.text || ''),
          prevText: narration[k - 1] ? String(narration[k - 1].s.text || '') : undefined,
          nextText: narration[k + 1] ? String(narration[k + 1].s.text || '') : undefined,
          nearTexts: nearOf(narration, k),
        });
      }
    }
  }

  if (violationCodes.has('ENDING_WEAK')) {
    // 末 2 段强制纳入，reason 优先级高于 RHYTHM
    for (let k = Math.max(0, narration.length - 2); k < narration.length; k++) {
      const { s, i } = narration[k];
      const id = segId(s, i);
      picked.set(id, {
        id,
        reason: 'ENDING',
        text: String(s.text || ''),
        prevText: narration[k - 1] ? String(narration[k - 1].s.text || '') : undefined,
        nextText: undefined,
        nearTexts: nearOf(narration, k),
      });
    }
  }

  return Array.from(picked.values()).slice(0, MAX_TARGETS);
}

const ENDING_RULE: Record<NarrationProfile['endingStrategy'], string> = {
  next_episode: '必须落到下一集的具体冲突或未解问题；只能使用 tailMaterial 中出现的线索，没有线索就写一个明确未解问题；禁止纯抒情收尾。',
  open_question: '回扣开篇问题，给出明确判断或代价落点，允许留一丝余味，不得引入新人物或新悬念。',
  takeaway: '给出可带走的结论（一句能复述的判断/行动建议），不煽情。',
  resonance: '回扣主题与人的处境，克制收束，不拔高、不制造虚假悬念。',
};

/**
 * 构造定向修复提示词。
 * @param profile 体裁档案
 * @param targets 待修复段
 * @param tailMaterial 片尾素材（ASR 尾部文本，用于结尾钩子取据）
 */
export function buildRepairPrompt(
  profile: NarrationProfile,
  targets: RepairTarget[],
  tailMaterial: string,
  /** 上一轮因过短被拒的尝试（id → 文本/字数），用于明确告知差距 */
  shortHints?: Map<string, { text: string; len: number }>,
): { system: string; user: string } {
  const system = [
    '你是短视频解说文案的节奏修复助手。只改写给定段落，硬性要求：',
    `1. 段落数量、id、顺序必须与输入完全一致，不增不删，不得改写 id；`,
    `2. RHYTHM 段：扩写到 18~${SUB_MAX} 字。写完必须数一遍：少于 18 字或超过 ${SUB_MAX} 字都算不合格，` +
      `只能使用本段及 prevText/nextText 已有的事实，不得新增人物、数据、情节，不得与相邻段语义重复；`,
    '3. ENDING 段：按体裁结尾策略重写：',
    `   - 当前体裁结尾策略：${profile.endingStrategy}。${ENDING_RULE[profile.endingStrategy]}`,
    `   - 字数控制在 12~30 字，必须一句收住；`,
    '4. 每段必须是完整句（以句号/问号/叹号收尾），不得出现破折号、冒号、段末逗号；',
    '5. 只输出 JSON 对象：{"results":[{"id":"原 id","text":"改写后的文本"}]}，id 原样抄回。',
  ].join('\n');
  // 逐段显式写出目标字数：只在 system 里说区间时，模型实测会把 10/12 段写成 15~16 字（被 18 字下限拒掉）。
  // 给单一目标值比给区间更容易被遵守；上一轮过短的尝试附在后面，让模型自己补足字数。
  const briefs = targets.map((t) => {
    const hint = shortHints?.get(t.id);
    const brief: Record<string, unknown> = {
      id: t.id,
      reason: t.reason,
      目标字数: t.reason === 'ENDING' ? 24 : 20,
      字数下限: t.reason === 'ENDING' ? 12 : 18,
      text: t.text,
      prevText: t.prevText,
      nextText: t.nextText,
    };
    if (hint) {
      brief.上次提交 = hint.text;
      brief.上次字数 = hint.len;
      brief.上次不合格原因 = `只有 ${hint.len} 字，少于下限，必须再补 ${Math.max(1, 18 - hint.len)} 字以上`;
    }
    return brief;
  });
  const user = [
    `体裁：${profile.contentKind}`,
    `片尾素材（可能为空）：\n${tailMaterial || '（无）'}`,
    `待修复段落：\n${JSON.stringify(briefs, null, 2)}`,
  ].join('\n\n');
  return { system, user };
}

/**
 * 应用模型返回结果：只接受候选内 id，长度超限或为空则拒绝（保留原文）。
 */
export function applyRepairResult(
  shots: LintShot[],
  rawResults: Array<{ id?: string; text?: string }>,
  targets: RepairTarget[],
  profile: NarrationProfile,
): RepairOutcome {
  const allow = new Map(targets.map((t) => [String(t.id), t]));
  const byId = new Map(shots.map((s, i) => [segId(s, i), s]));
  const applied: RepairApplied[] = [];
  const rejected: string[] = [];
  const rejectReasons = { tooLong: 0, tooShort: 0, duplicate: 0 };
  const shortRejects: Array<{ id: string; text: string; len: number }> = [];

  for (const item of rawResults) {
    const id = String(item?.id || '').trim();
    const target = allow.get(id);
    const shot = byId.get(id);
    if (!target || !shot) continue;

    let text = normalizeNarrationPunctuation(String(item?.text || '').trim())
      .replace(/[，、；：,;:]+$/u, '');
    const n = len(text);
    // 上限必须同时满足两处口径：lint 的 LEN_OVERFLOW（maxSentenceChars+4）与字幕安全框（SUB_MAX）
    const cap = target.reason === 'ENDING'
      ? Math.min(profile.maxSentenceChars + 4, 32)
      : Math.min(profile.maxSentenceChars + 4, SUB_MAX);
    if (!text || n > cap) {
      rejected.push(id);
      rejectReasons.tooLong++;
      continue;
    }
    if (target.reason === 'RHYTHM' && n < 18) {
      rejected.push(id);
      rejectReasons.tooShort++;
      shortRejects.push({ id, text, len: n });
      continue;
    }
    // 去重守卫：改写若与前后 2 段字面重合度过高，就是「换了个说法讲同一件事」——拒绝，保留原文。
    // ENDING 豁免：结尾天然要回扣前文线索，与邻段共享关键词是设计意图，不是重复。
    if (target.reason !== 'ENDING') {
      const candidateGrams = bigrams(text);
      if (candidateGrams.size > 0 && (target.nearTexts || []).some(
        (t) => jaccard(candidateGrams, bigrams(t)) >= DUP_THRESHOLD,
      )) {
        rejected.push(id);
        rejectReasons.duplicate++;
        continue;
      }
    }
    const before = String(shot.text || '');
    shot.text = text;
    if (typeof shot.cleanText === 'string' && shot.cleanText) shot.cleanText = text;
    applied.push({ id, reason: target.reason, before, after: text });
  }

  return { applied, rejected, rejectReasons, shortRejects };
}
