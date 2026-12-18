// Module: editor/workbench/frontend/utils/subtitleCues
// 词级字幕切条：把 ASR 行拆成适合显示的短字幕条。
//   · 有词级时间：按词累加，达到字数上限 / 时长上限 / 标点处断开，起止取首尾词的精确时间；
//   · 无词级时间：交给 shared/utils/subtitleCues 按字符比例拆分，长句也会拆成多条。
// 切条规则与导出口径共用 shared 实现，保证预览与 SRT 完全一致。

import type { AsrLine } from '../../../../../shared/types/entities/editor';
import { buildWordCues, splitTextIntoCues } from '../../../../../shared/utils/subtitleCues';

export interface SubtitleCue {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  sourceLineId: string;
}

export function buildSubtitleCues(lines: AsrLine[]): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  lines.forEach((line, lineIndex) => {
    const lineId = line.id || `asr_${lineIndex}`;
    const parts =
      line.words && line.words.length > 0
        ? buildWordCues(line.words, line.text)
        : splitTextIntoCues(line.text || '', line.startMs || 0, line.endMs || 0);
    parts.forEach((cue, index) => {
      cues.push({
        id: `${lineId}_c${index}`,
        startMs: cue.startMs,
        endMs: cue.endMs,
        text: cue.text,
        sourceLineId: lineId,
      });
    });
  });
  return cues;
}
