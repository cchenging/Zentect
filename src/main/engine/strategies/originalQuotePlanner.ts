// Module: engine/strategies - 原声引用配额规划（确定性，不依赖 LLM 自觉）
//
// 背景：原声段不是「独立配额块」，而是解说叙事里的一次引用（引出 → 引用原片台词 → 点评）。
// 因此本模块只做三件事，全部可单测、可复现：
//   ① 统一口径：配额判定与成片实际都按「成片秒数」计（解说=配音预估/画面槽，原声=引用窗），
//      杜绝旧实现「判定按源窗、成片按画面槽」导致的口径漂移（实测 35s 判定通过 / 38.3s 成片超标）。
//   ② 结构包围：原声段前后必须是解说；相邻原声只留一个（maxConsecutive=1）；首末段不许是原声。
//   ③ 引用窗收敛：一段原声最多引用 maxQuoteSec 秒（默认 8s），按 ASR 子句边界截取信息量最大的一句，
//      剩余时长还给解说——这是「引用」而不是「整段插播」（实测存在 10.6s 的整段原声）。

import { estimateTtsDurationMs, DEFAULT_CHARS_PER_SEC } from '../../../shared/utils/ttsDurationEstimate';

/** 参与规划的最小镜头/段落形状（与 GeneratedShot / ScriptParagraph 结构兼容） */
export interface QuoteCandidateShot {
  id: string;
  type?: string;
  keepOriginalAudio?: boolean;
  /** 解说文本：缺配音预估时按字数兜底估算成片时长，避免退化成画面槽口径 */
  text?: string;
  /** 画面时间槽（成片里解说段的时长上界代理） */
  durationMs?: number;
  /** 步骤3 的配音时长预估（优先于 durationMs 作为成片口径） */
  ttsEstDurationMs?: number;
  audioSource?: {
    sourceStartMs?: number;
    sourceEndMs?: number;
    transcript?: string;
    asrSubLines?: Array<{ text: string; startMs: number; endMs: number }>;
  } | null;
}

export interface OriginalQuotePlanOptions {
  /** 成片目标篇幅（秒）；null/0 表示未指定，退化为按脚本自身总时长估算 */
  targetDurationSec: number | null;
  /** 原声占比硬上限（0~1），与 ORIGINAL_AUDIO_RATIO_MAX 同源 */
  maxRatio: number;
  /** 单段引用窗上限（秒），默认 8 */
  maxQuoteSec?: number;
  /** 允许连续保留的原声段数，默认 1（原声必须被解说包围） */
  maxConsecutive?: number;
}

export interface OriginalQuoteShrink {
  idx: number;
  sourceStartMs: number;
  sourceEndMs: number;
}

export interface OriginalQuotePlan {
  /** 最终保留为原声的索引集合 */
  keepIdx: Set<number>;
  /** 需要收敛窗口的保留段（窗口超过 maxQuoteSec 时给出新窗口） */
  shrinks: OriginalQuoteShrink[];
  /** 成片估算总秒数（统一口径分母） */
  estimatedTotalSec: number;
  /** 原声可用的总预算秒数 */
  budgetSec: number;
  /** 已保留原声的预计秒数（缩窗后） */
  keptSec: number;
}

/** 原声段判定：LLM 阶段的 keepOriginalAudio 标记，或落库后的 type=original_audio 两种形态都认 */
export function isOriginalShot(shot: QuoteCandidateShot): boolean {
  return shot.keepOriginalAudio === true || shot.type === 'original_audio';
}

/** ASR 行的音乐判定输入（只取判据字段，兼容原始 ASR 行结构） */
export interface MusicJudgementLine {
  startMs?: number;
  endMs?: number;
  /** ASR/音乐检测给出的「疑似歌曲」标记 */
  suspectedMusic?: boolean;
  /** 人声段中音乐能量占比（0~1）：实测片头曲歌词 0.54~0.62，正常对白 0.03~0.29 */
  musicShare?: number;
}

/** 音乐段判定阈值：窗口内 musicShare 均值达到该值即视为歌曲（对白实测 ≤0.29，留足安全间隔） */
export const MUSIC_SHARE_BLOCK_THRESHOLD = 0.45;

/**
 * 函数级中文注释：判断某个时间窗是否落在「歌曲/片头曲」而非对白上。
 *
 * 背景：片头曲/插曲的人声会被 ASR 逐字转写成文本，LLM 只看文本时会误判成「名场面台词」并标记原声，
 * 最终成片把歌词当台词播出来（实测 seg_2 落在片头曲 2:53~2:59，歌词「我终于看清你轮廓」被保留）。
 * ASR 已给出两列判据，本函数用确定性规则兜住，不依赖 LLM 听感：
 *   ① 任一行 suspectedMusic=true ⇒ 音乐段；
 *   ② 窗口内各行 musicShare 均值 ≥ 0.45 ⇒ 音乐段；
 *   ③ 无 musicShare 数据 ⇒ 不判定（保持原行为，不误杀）。
 *
 * @param lines ASR 行（含 startMs/endMs/suspectedMusic/musicShare）
 * @param startMs 判定窗口起点（毫秒，源坐标）
 * @param endMs 判定窗口终点（毫秒，源坐标）
 * @returns true=音乐段，禁止保留原声
 */
export function isMusicDominantAsrWindow(
  lines: MusicJudgementLine[],
  startMs: number,
  endMs: number,
): boolean {
  const s0 = Number(startMs);
  const e0 = Number(endMs);
  if (!Number.isFinite(s0) || !Number.isFinite(e0) || e0 <= s0 || !Array.isArray(lines)) return false;
  const picked = lines.filter((line) => {
    const s = Number(line?.startMs);
    if (!Number.isFinite(s)) return false;
    const rawEnd = Number(line?.endMs);
    const e = Number.isFinite(rawEnd) && rawEnd > s ? rawEnd : s + 2000;
    /** 与窗口有交集即参与判定（边界允许半句重叠） */
    return e > s0 && s < e0;
  });
  if (picked.length === 0) return false;
  if (picked.some((line) => line?.suspectedMusic === true)) return true;
  const shares = picked
    .map((line) => Number(line?.musicShare))
    .filter((v) => Number.isFinite(v));
  if (shares.length === 0) return false;
  return shares.reduce((a, b) => a + b, 0) / shares.length >= MUSIC_SHARE_BLOCK_THRESHOLD;
}

/** 原声段占用的成片秒数：优先引用窗，缺省回退 duration 秒 */
export function quoteWindowSec(shot: QuoteCandidateShot): number {
  const s = Number(shot.audioSource?.sourceStartMs);
  const e = Number(shot.audioSource?.sourceEndMs);
  if (Number.isFinite(s) && Number.isFinite(e) && e > s) return (e - s) / 1000;
  const d = Number(shot.durationMs);
  return Number.isFinite(d) && d > 0 ? d / 1000 : 0;
}

/**
 * 解说段占用的成片秒数：配音预估 > 字数估算 > 画面槽。
 * 画面槽是微切分产物（10~17s），与真实配音（1~5s）差一个量级，
 * 直接拿来当分母会让原声预算虚高（实测分母 513s vs 真实 150s）。
 */
function narrationSec(shot: QuoteCandidateShot): number {
  const est = Number(shot.ttsEstDurationMs);
  if (Number.isFinite(est) && est > 0) return est / 1000;
  const text = typeof shot.text === 'string' ? shot.text : '';
  if (text.trim()) {
    const estMs = estimateTtsDurationMs(text, DEFAULT_CHARS_PER_SEC);
    if (estMs > 0) return estMs / 1000;
  }
  const d = Number(shot.durationMs);
  return Number.isFinite(d) && d > 0 ? d / 1000 : 0;
}

/**
 * 引用窗收敛：把超过 maxSec 的原声窗截到 ASR 子句边界内。
 * 选句策略：在窗口内优先选「最接近 maxSec 且不超过」的连续子句组合，保证语义完整。
 * 无 asrSubLines 时退化为「从窗口起点截 maxSec 秒」。
 */
export function shrinkQuoteWindow(
  shot: QuoteCandidateShot,
  maxSec: number,
): OriginalQuoteShrink | null {
  const startMs = Number(shot.audioSource?.sourceStartMs);
  const endMs = Number(shot.audioSource?.sourceEndMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  const curSec = (endMs - startMs) / 1000;
  if (curSec <= maxSec) return null;

  const lines = shot.audioSource?.asrSubLines;
  if (!Array.isArray(lines) || lines.length === 0) {
    return { idx: -1, sourceStartMs: startMs, sourceEndMs: startMs + Math.round(maxSec * 1000) };
  }

  const inside = lines.filter(
    (l) => Number.isFinite(l.startMs) && Number.isFinite(l.endMs) && l.endMs > startMs && l.startMs < endMs,
  );
  if (inside.length === 0) {
    return { idx: -1, sourceStartMs: startMs, sourceEndMs: startMs + Math.round(maxSec * 1000) };
  }

  // 滑窗找「不超过 maxSec 的最长连续子句组」
  let bestStart = inside[0].startMs;
  let bestEnd = inside[0].endMs;
  for (let i = 0; i < inside.length; i++) {
    for (let j = i; j < inside.length; j++) {
      const s = Math.max(startMs, inside[i].startMs);
      const e = Math.min(endMs, inside[j].endMs);
      if (e - s > maxSec * 1000) break;
      if (e - s > bestEnd - bestStart) {
        bestStart = s;
        bestEnd = e;
      }
    }
  }
  return { idx: -1, sourceStartMs: Math.round(bestStart), sourceEndMs: Math.round(bestEnd) };
}

/**
 * 规划原声引用：决定哪些原声段保留、哪些必须改写为解说，并给出缩窗方案。
 * 纯函数，不读写外部状态，便于对真实工程数据离线复算。
 */
export function planOriginalQuotes(
  shots: QuoteCandidateShot[],
  opts: OriginalQuotePlanOptions,
): OriginalQuotePlan {
  const maxQuoteSec = typeof opts.maxQuoteSec === 'number' && opts.maxQuoteSec > 0 ? opts.maxQuoteSec : 8;
  const maxConsecutive =
    typeof opts.maxConsecutive === 'number' && opts.maxConsecutive >= 1
      ? Math.floor(opts.maxConsecutive)
      : 1;
  const maxRatio = Number.isFinite(opts.maxRatio) ? Math.max(0, Math.min(1, opts.maxRatio)) : 0.2;

  // ① 统一口径：成片估算 = Σ解说成片秒 + Σ原声引用秒（两者互斥，禁止重复计入同一段）
  const totalNarrationSec = shots.reduce(
    (acc, s) => acc + (isOriginalShot(s) ? 0 : narrationSec(s)),
    0,
  );
  const totalOriginalSec = shots.reduce(
    (acc, s) => acc + (isOriginalShot(s) ? quoteWindowSec(s) : 0),
    0,
  );
  const estimatedTotalSec = totalNarrationSec + totalOriginalSec;

  // ② 预算：目标篇幅存在时以目标为准，且永远不超过脚本自身成片估算
  const basisSec = opts.targetDurationSec && opts.targetDurationSec > 0
    ? Math.min(opts.targetDurationSec, estimatedTotalSec || opts.targetDurationSec)
    : estimatedTotalSec;
  const budgetSec = basisSec * maxRatio;
  const allowedByCount = Math.floor(shots.length * maxRatio);

  const originals = shots
    .map((shot, idx) => ({ shot, idx }))
    .filter(({ shot }) => isOriginalShot(shot));

  const isEdge = (idx: number) => idx === 0 || idx === shots.length - 1;

  // ③ 保留优先级：非边缘 > 与已保留段不相邻 > 窗口短（同预算能多留几段）
  const keepIdx = new Set<number>();
  const keptWindows = new Map<number, number>(); // idx → 缩窗后的秒数
  let keptSec = 0;

  const ordered = originals.slice().sort((a, b) => {
    const aEdge = isEdge(a.idx) ? 1 : 0;
    const bEdge = isEdge(b.idx) ? 1 : 0;
    if (aEdge !== bEdge) return aEdge - bEdge;
    return quoteWindowSec(a.shot) - quoteWindowSec(b.shot);
  });

  const adjacentKeptCount = (idx: number): number => {
    let n = 0;
    for (let d = -maxConsecutive; d <= maxConsecutive; d++) {
      if (d !== 0 && keepIdx.has(idx + d)) n++;
    }
    return n;
  };

  for (const { shot, idx } of ordered) {
    if (keepIdx.size >= allowedByCount) break;
    if (isEdge(idx)) continue; // 首末段一律还给解说：开篇点题、结尾收束
    if (adjacentKeptCount(idx) >= maxConsecutive) continue; // 结构包围：不许连续原声
    const windowSec = quoteWindowSec(shot);
    const plannedSec = Math.min(windowSec, maxQuoteSec);
    if (keptSec + plannedSec > budgetSec) continue;
    keepIdx.add(idx);
    keptWindows.set(idx, plannedSec);
    keptSec += plannedSec;
  }

  // ④ 缩窗：仅对最终保留且超长的段给出新窗口
  const shrinks: OriginalQuoteShrink[] = [];
  for (const idx of keepIdx) {
    const shrink = shrinkQuoteWindow(shots[idx], maxQuoteSec);
    if (shrink) shrinks.push({ ...shrink, idx });
  }

  return { keepIdx, shrinks, estimatedTotalSec, budgetSec, keptSec };
}
