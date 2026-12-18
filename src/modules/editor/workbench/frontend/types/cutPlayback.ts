// Module: editor/workbench/frontend/types/cutPlayback
// 成片播放段：把步骤5 的 matchResults 展开成「成片时间轴上的可播段」。
//   · 普通段：素材 = 命中切片（chunk.filePath），源起点 = chunk.startMs，变速 = appliedSpeedFactor；
//   · 原声段：素材 = 源视频，源起点 = videoTimelineStartMs（= ASR 原声台词窗），不变速。
// 成片时间轴按 matchResults 顺序累加，不依赖 videoTimeline 对普通段作坐标猜测。

import type { MatchResult, VideoChunk } from '../../../../../shared/types/entities/editor';

export interface CutSegment {
  /** 匹配项 id，同时也是段落主键 */
  id: string;
  /** 成片时间轴起止（ms） */
  cutIn: number;
  cutOut: number;
  /** 源素材时间窗（ms） */
  srcIn: number;
  srcOut: number;
  /** 素材文件路径 */
  filePath: string;
  /** 该段缩略图（match.thumbnail / chunk.coverPath），供时间线胶片层显示 */
  imagePath?: string;
  /** 播放倍速（普通段 = appliedSpeedFactor；原声段 = 1） */
  rate: number;
  keepOriginal: boolean;
  text: string;
}

export function buildCutSegments(
  matches: MatchResult[],
  chunks: VideoChunk[],
  sourceVideoPath?: string,
): CutSegment[] {
  const chunkMap = new Map(chunks.map((c) => [c.id, c]));
  const result: CutSegment[] = [];
  let cursor = 0;

  for (const match of matches) {
    const chunk = chunkMap.get(match.mediaId) || (match.chunkData as unknown as VideoChunk | undefined);
    const keepOriginal = match.keepOriginalAudio === true;

    const srcIn = keepOriginal
      ? (match.videoTimelineStartMs ?? chunk?.startMs ?? 0)
      : (chunk?.startMs ?? 0);
    const srcOut = keepOriginal
      ? (match.videoTimelineEndMs ?? chunk?.endMs ?? srcIn)
      : (chunk?.endMs ?? srcIn);

    const sourceDur = Math.max(0, srcOut - srcIn);
    const rate = keepOriginal ? 1 : match.appliedSpeedFactor || 1;
    const cutDur = keepOriginal
      ? sourceDur || match.audioDurationMs || 3000
      : match.audioDurationMs || sourceDur || 3000;

    const filePath = keepOriginal ? (sourceVideoPath || '') : (chunk?.filePath || sourceVideoPath || '');
    const imagePath = match.thumbnail || chunk?.thumbnail || chunk?.coverPath || undefined;

    // 无素材的段无法播放，跳过（与步骤5 预览「未命中不空播」保持一致）
    if (!filePath) continue;

    result.push({
      id: match.id,
      cutIn: cursor,
      cutOut: cursor + cutDur,
      srcIn,
      srcOut: srcOut > srcIn ? srcOut : srcIn + cutDur * rate,
      filePath,
      imagePath,
      rate,
      keepOriginal,
      text: match.text || '',
    });
    cursor += cutDur;
  }

  return result;
}

/** 成片总时长（ms） */
export function cutTotalMs(segments: CutSegment[]): number {
  return segments.reduce((max, seg) => Math.max(max, seg.cutOut), 0);
}
