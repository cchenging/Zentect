// 📁 路径：src/shared/utils/scriptWorkbench.ts
// 🚀 步骤3「解说工作台」纯函数工具集（无副作用、无 store 依赖，便于单测）
//
// 职责边界：
// - 配音分段：narration 段按顺序均分为 TTS_SEGMENT_COUNT 段，写入 segmentIndex（步骤4 按段合成）；
// - 原声构造：把步骤1 的 AsrLine 转成可插入文稿的 OriginalAudioParagraph（双列拖拽的唯一构造入口）；
// - 看板统计：narration/original/待校对/已确认匹配 四类计数，供工作台顶部统计条消费。
// 原声段不参与配音分段（不产生 TTS），任何写 segmentIndex 的函数都只动 narration 段。

import type {
  AsrLine,
  OriginalAudioParagraph,
  ScriptParagraph,
} from '../types/entities/editor';

/** 🎙️ 配音分段数：当前口径每 3 个解说段合为一个配音段（步骤4 按段合成、按句拆分对齐） */
export const TTS_SEGMENT_COUNT = 3;

/** 原声段缺失说话人时的占位（与 normalizeScriptParagraph 的 FALLBACK_SPEAKER 保持同文案） */
const FALLBACK_SPEAKER = '未知角色';

/**
 * 按 narration 段顺序均分配音段号，返回**新数组**（不修改入参）。
 *
 * 规则：每段容量 = ceil(n / TTS_SEGMENT_COUNT)，第 i 个解说段归属 floor(i / 容量)。
 * 例：7 段 → 容量 3 → [0,0,0,1,1,1,2]；1 段 → [0]；0 段 → 空操作。
 * 原声段（original_audio）原样透传，不写 segmentIndex（它们不参与 TTS）。
 *
 * @param paragraphs 当前文稿段落（顺序即配音顺序）
 * @returns 重算 segmentIndex 后的新段落数组
 */
export function assignTtsSegmentIndexes(paragraphs: ScriptParagraph[]): ScriptParagraph[] {
  const narrationCount = paragraphs.filter((p) => p.type === 'narration').length;
  if (narrationCount === 0) return [...paragraphs];

  const capacity = Math.max(1, Math.ceil(narrationCount / TTS_SEGMENT_COUNT));
  let narrationCursor = 0;

  return paragraphs.map((p) => {
    if (p.type !== 'narration') return p;
    const segmentIndex = Math.min(
      Math.floor(narrationCursor / capacity),
      TTS_SEGMENT_COUNT - 1
    );
    narrationCursor += 1;
    return { ...p, segmentIndex };
  });
}

/**
 * 查询指定段落所属配音段号。
 *
 * @param paragraphs 当前文稿段落
 * @param id 段落 id
 * @returns narration 段的 segmentIndex（未分配时按当前顺序实时推算）；找不到 / 非解说段返回 undefined
 */
export function ttsSegmentOf(paragraphs: ScriptParagraph[], id: string): number | undefined {
  const target = paragraphs.find((p) => p.id === id);
  if (!target || target.type !== 'narration') return undefined;
  if (typeof target.segmentIndex === 'number') return target.segmentIndex;
  // 未分配（老工程 / 尚未重算）：按顺序实时推算，避免 UI 读到空值
  const assigned = assignTtsSegmentIndexes(paragraphs).find((p) => p.id === id);
  return assigned && assigned.type === 'narration' ? assigned.segmentIndex : undefined;
}

/** 配音段分组结果：index = 段号，paragraphs = 该段内解说段（保持原顺序） */
export interface TtsSegmentGroup {
  index: number;
  paragraphs: ScriptParagraph[];
}

/**
 * 按配音段号分组（仅 narration 段入组），组按段号升序返回。
 * 未分配 segmentIndex 的段落按当前顺序实时推算，保证 UI 分组永不为空。
 */
export function groupTtsSegments(paragraphs: ScriptParagraph[]): TtsSegmentGroup[] {
  const assigned = assignTtsSegmentIndexes(paragraphs);
  const buckets = new Map<number, ScriptParagraph[]>();

  for (const p of assigned) {
    if (p.type !== 'narration') continue;
    const index = typeof p.segmentIndex === 'number' ? p.segmentIndex : 0;
    const list = buckets.get(index);
    if (list) list.push(p);
    else buckets.set(index, [p]);
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, list]) => ({ index, paragraphs: list }));
}

/**
 * 由步骤1 的 ASR 台词行构造原声穿插段（双列工作台拖拽插入的唯一构造入口）。
 *
 * 语义：
 * - 时间轴 = ASR 行的 [startMs, endMs] 绝对时间窗；
 * - transcript = 该行台词；asrSubLines 单行（导出层按行拆字幕条）；
 * - duckingBgm 恒定 true（原声穿插必须压低 BGM 保护台词）；
 * - sourceAsrLineIds 记录来源行 id，支持从原声段回溯到 ASR 行。
 *
 * @param line 步骤1 ASR 台词行
 * @param opts.id 指定段落 id（缺省由 ASR 行 id / 起始时间派生，保证可重复构造出同 id）
 * @param opts.speaker 说话人（缺省「未知角色」）
 * @returns 可直接插入 ScriptParagraph[] 的原声段
 */
export function buildOriginalAudioFromAsr(
  line: AsrLine,
  opts: { id?: string; speaker?: string } = {}
): OriginalAudioParagraph {
  const startMs = Number.isFinite(line.startMs) ? line.startMs : 0;
  const endMs = Number.isFinite(line.endMs) ? line.endMs : startMs;
  const durationMs = Math.max(0, endMs - startMs);
  const transcript = line.text ?? '';

  return {
    id: opts.id ?? `orig_${line.id ?? startMs}`,
    type: 'original_audio',
    startMs,
    durationMs,
    audioSource: {
      sourceStartMs: startMs,
      sourceEndMs: endMs,
      speaker: opts.speaker?.trim() || FALLBACK_SPEAKER,
      transcript,
      ...(durationMs > 0
        ? { asrSubLines: [{ text: transcript, startMs, endMs }] }
        : {}),
      duckingBgm: true,
      ...(line.id ? { sourceAsrLineIds: [line.id] } : {}),
    },
  };
}

/** 工作台顶部统计条数据 */
export interface ScriptWorkbenchStats {
  /** 解说段总数 */
  narration: number;
  /** 原声段总数 */
  original: number;
  /** 待校对段落数（proofState === 'pending'，两类段落均计入） */
  pendingProof: number;
  /** 已确认匹配的解说段数（matchConfirmed === true） */
  confirmedMatches: number;
}

/**
 * 统计工作台看板数据。
 *
 * @param paragraphs 当前文稿段落
 * @returns narration / original / pendingProof / confirmedMatches 四项计数
 */
export function scriptWorkbenchStats(paragraphs: ScriptParagraph[]): ScriptWorkbenchStats {
  let narration = 0;
  let original = 0;
  let pendingProof = 0;
  let confirmedMatches = 0;

  for (const p of paragraphs) {
    if (p.type === 'narration') {
      narration += 1;
      if (p.matchConfirmed === true) confirmedMatches += 1;
    } else {
      original += 1;
    }
    if (p.proofState === 'pending') pendingProof += 1;
  }

  return { narration, original, pendingProof, confirmedMatches };
}
