// Module: editor/workbench/frontend/utils/textPunctuation
// 原声文稿标点兜底：
//   · 历史项目 / 未带标点的 ASR 文案在展示时补标点，保证可读；
//   · 有词级时间时，在句内 >260ms 的发音间隙补「，」；
//   · 句末统一补「。」（西文补「.」），已有任意句末标点则不重复；
//   · 只在词文本拼回与原文一致时重建，避免破坏已有标点/空白。
// 只影响展示与编辑回写，不批量改写已有数据。

interface TimedWord {
  startMs: number;
  endMs: number;
  text: string;
}

/** 词在展示文本中的字符区间（左闭右开）+ 发音时间，用于逐字高亮 */
export interface AsrWordRange {
  start: number;
  end: number;
  startMs: number;
  endMs: number;
}

export interface PunctuatedAsr {
  /** 展示文本（补标点后） */
  text: string;
  /** 每个词在 text 中的字符区间；无法精确映射时为空数组（退化为整句高亮） */
  wordRanges: AsrWordRange[];
}

const ANY_TAIL = /[，。！？；：、…,.!?;:]$/;
const HAS_PUNCT = /[，。！？；：、…,.!?;:]/;
const CJK = /[\u3400-\u9fff]/;
/** 句内补逗号的发音间隙阈值（毫秒） */
const COMMA_GAP_MS = 260;

export function ensureSentencePunctuation(text: string): string {
  const trimmed = (text || '').trim();
  if (!trimmed || ANY_TAIL.test(trimmed)) return trimmed;
  return CJK.test(trimmed) ? `${trimmed}。` : `${trimmed}.`;
}

/**
 * 原声行展示文本 + 词级字符区间。
 * 只有「按词重建」成功时才给出 wordRanges；已有标点/无法拼回原文时返回空数组，
 * 调用方退化为整句高亮，不做错误映射。
 */
export function buildPunctuatedAsr(text: string, words?: TimedWord[]): PunctuatedAsr {
  const trimmed = (text || '').trim();
  if (!trimmed) return { text: '', wordRanges: [] };

  // 保留原文已有的句末标点；词级映射只针对无句末标点的主体部分
  const tailMatch = trimmed.match(ANY_TAIL);
  const tail = tailMatch ? tailMatch[0] : '';
  const core = tail ? trimmed.slice(0, trimmed.length - tail.length) : trimmed;

  // 已有内部标点（模型自带）时无法精确映射词区间，退化为整句高亮
  if (!HAS_PUNCT.test(core) && CJK.test(core) && words && words.length > 1) {
    const joined = words.map((w) => (w.text || '').trim()).join('');
    if (joined === core.replace(/\s+/g, '')) {
      let out = '';
      const wordRanges: AsrWordRange[] = [];
      for (let i = 0; i < words.length; i += 1) {
        const wordText = (words[i].text || '').trim();
        if (wordText) {
          const start = out.length;
          out += wordText;
          wordRanges.push({
            start,
            end: out.length,
            startMs: words[i].startMs || 0,
            endMs: words[i].endMs || words[i].startMs || 0,
          });
        }
        if (i < words.length - 1) {
          const gap = (words[i + 1]?.startMs || 0) - (words[i]?.endMs || 0);
          if (gap >= COMMA_GAP_MS) out += '，';
        }
      }
      return { text: tail ? out + tail : ensureSentencePunctuation(out), wordRanges };
    }
  }

  return { text: ensureSentencePunctuation(trimmed), wordRanges: [] };
}

/** 原声行展示用：按词间隙补逗号，句末补句号 */
export function punctuateAsrText(text: string, words?: TimedWord[]): string {
  return buildPunctuatedAsr(text, words).text;
}
