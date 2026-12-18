// Module: editor/shell/utils/buildAiShots
// 步骤5 匹配完成后的 AI 成片投影：
//   · 导出弹窗、字幕、上下文压缩在 AI 模式下读 useEffect 的 aiShots，而不是 matchResults；
//   · aiShots 目前没有别的生成本源，这里按 matchResults 的顺序与成片时长生成一份，
//     保证「有匹配结果 = 可导出成片」这条链路成立。
//   · 只做展示/导出所需的字段，时间轴精细数据仍以 matchResults 为准。

import type { Shot } from '../../../../shared/types';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';

export function syncAiShotsFromMatches(): void {
  const matches = useStep5Store.getState().matchResults;
  if (!matches.length) return;

  const paragraphs = useStep3Store.getState().scriptParagraphs || [];
  const ttsResults = useStep4Store.getState().ttsResults || [];
  const paragraphById = new Map(paragraphs.map((p) => [p.id, p]));
  const ttsById = new Map(ttsResults.map((t) => [t.id, t]));

  let cursor = 0;
  const aiShots = matches.map((match) => {
    const keepOriginal = match.keepOriginalAudio === true;
    const sourceDur = Math.max(
      0,
      (match.videoTimelineEndMs || 0) - (match.videoTimelineStartMs || 0),
    );
    /** 原声段按原片台词窗；普通段按配音时长（与成片播放/导出同一口径） */
    const durationMs = keepOriginal
      ? sourceDur || match.audioDurationMs || 3000
      : match.audioDurationMs || sourceDur || 3000;

    const paragraph = paragraphById.get(match.id);
    const tts = ttsById.get(match.id);
    const narration = (paragraph?.type === 'narration' ? paragraph.text : '') || match.text || '';

    const shot = {
      id: match.id,
      mediaId: match.mediaId,
      start: cursor / 1000,
      end: (cursor + durationMs) / 1000,
      duration: durationMs / 1000,
      text: narration,
      aiText: keepOriginal ? '' : narration,
      originalText: keepOriginal ? match.text || '' : '',
      audioPath: tts?.audioUrl || '',
      audioDuration: (match.audioDurationMs || 0) / 1000,
      coverPath: match.thumbnail || '',
      visionText: '',
      reasoning: '',
      characters: '',
      camera: '',
      roleId: '',
      originalRoleId: '',
      alignStrategy: 'slow',
      audioEmotion: '',
      contextFrames: '',
      episodeNum: 1,
      timeCode: '',
    } as unknown as Shot;

    cursor += durationMs;
    return shot;
  });

  const project = useProjectStore.getState();
  /** 系统投影不写入撤销历史：直接 setState，避免每次匹配都产生一条 snapshot */
  useProjectStore.setState({ aiShots });
  project.setStoryboardMode('ai');
}
