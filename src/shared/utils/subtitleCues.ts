// Module: shared/utils/subtitleCues
// 字幕条切分（导出/烧录共用）：
//   没有词级时间时，把一段文案按时长与字符比例拆成多条字幕，
//   避免「一个镜头/一大段文案 = 一整条字幕」造成整屏挤压。

export interface SubtitleTextCue {
  text: string;
  startMs: number;
  endMs: number;
}

/** 词级时间戳（毫秒） */
export interface SubtitleWord {
  startMs: number;
  endMs: number;
  text: string;
}

/** 单条字幕最长显示时长（ms） */
export const SUBTITLE_CUE_MAX_DURATION_MS = 4500;
/** 单条字幕最短显示时长（ms） */
export const SUBTITLE_CUE_MIN_DURATION_MS = 400;
/** 断条标点 */
export const SUBTITLE_BREAK_PUNCT = /[，。！？、；：,.!?;:]/;
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

export function isCjkText(text: string): boolean {
  return CJK_RE.test(text);
}

/** 单条字幕字符上限：中文 16，西文 46 */
export function subtitleCharLimit(text: string): number {
  return isCjkText(text) ? 16 : 46;
}

/**
 * 按词级时间切字幕条：达到字数上限 / 时长上限 / 标点处断开，起止取首尾词的精确时间。
 * 预览与导出共用这一份，保证词级边界完全一致。
 */
export function buildWordCues(words: SubtitleWord[], lineText = ''): SubtitleTextCue[] {
  const valid = (words || []).filter((w) => w && w.text && w.endMs > w.startMs);
  if (!valid.length) return [];

  const isCjk = isCjkText(lineText || valid.map((w) => w.text).join(''));
  const maxChars = subtitleCharLimit(lineText || valid[0].text);
  const cues: SubtitleTextCue[] = [];

  let buffer: SubtitleWord[] = [];
  let bufferText = '';

  const flush = () => {
    const text = bufferText.trim();
    if (text && buffer.length) {
      const startMs = buffer[0].startMs;
      const endMs = Math.max(buffer[buffer.length - 1].endMs, startMs + SUBTITLE_CUE_MIN_DURATION_MS);
      cues.push({ text, startMs, endMs });
    }
    buffer = [];
    bufferText = '';
  };

  for (let i = 0; i < valid.length; i += 1) {
    const word = valid[i];
    // 长停顿（>0.8s）先断条，避免一句话跨越大段静音
    if (buffer.length && word.startMs - buffer[buffer.length - 1].endMs > 800) flush();
    buffer.push(word);
    bufferText = bufferText ? (isCjk ? bufferText + word.text : `${bufferText} ${word.text}`) : word.text;

    const duration = word.endMs - buffer[0].startMs;
    const shouldBreak =
      i === valid.length - 1 ||
      bufferText.trim().length >= maxChars ||
      duration >= SUBTITLE_CUE_MAX_DURATION_MS ||
      SUBTITLE_BREAK_PUNCT.test(word.text.trim().slice(-1));

    if (shouldBreak) flush();
  }

  return cues;
}

/**
 * 把一段文案按「字数上限 + 断句标点」拆条，再按字符占比分配时间窗。
 * @param text 原始文案
 * @param startMs 起始时间（毫秒）
 * @param endMs 结束时间（毫秒）
 */
export function splitTextIntoCues(text: string, startMs: number, endMs: number): SubtitleTextCue[] {
  const raw = (text || '').trim();
  const start = Math.max(0, startMs || 0);
  const end = Math.max(endMs || 0, start + SUBTITLE_CUE_MIN_DURATION_MS);
  if (!raw) return [];

  const maxChars = subtitleCharLimit(raw);
  const chars = Array.from(raw);
  const chunks: string[] = [];
  let current = '';
  for (const ch of chars) {
    current += ch;
    if (current.length >= maxChars || SUBTITLE_BREAK_PUNCT.test(ch)) {
      chunks.push(current);
      current = '';
    }
  }
  if (current) chunks.push(current);

  if (chunks.length <= 1) {
    return [{ text: raw, startMs: start, endMs: end }];
  }

  const totalChars = chunks.reduce((sum, chunk) => sum + chunk.length, 0) || 1;
  const totalDuration = end - start;
  let cursor = start;
  return chunks.map((chunk, index) => {
    const cueStart = cursor;
    const cueEnd =
      index === chunks.length - 1 ? end : Math.round(cursor + (chunk.length / totalChars) * totalDuration);
    cursor = cueEnd;
    return { text: chunk, startMs: cueStart, endMs: cueEnd };
  });
}
