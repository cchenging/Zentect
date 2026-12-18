// 📁 路径：src/shared/utils/__tests__/scriptWorkbench.test.ts
// 🎯 锁定步骤3 解说工作台纯函数契约：配音分段均分、原声段构造、看板统计

import { describe, it, expect } from 'vitest';
import type { AsrLine, NarrationParagraph, OriginalAudioParagraph } from '../../types/entities/editor';
import {
  TTS_SEGMENT_COUNT,
  assignTtsSegmentIndexes,
  ttsSegmentOf,
  groupTtsSegments,
  buildOriginalAudioFromAsr,
  scriptWorkbenchStats,
} from '../scriptWorkbench';

/** 构造最小合法解说段 */
function narration(id: string, extra: Partial<NarrationParagraph> = {}): NarrationParagraph {
  return { id, type: 'narration', text: `解说-${id}`, startMs: 0, durationMs: 3000, ...extra };
}

/** 构造最小合法原声段 */
function original(id: string): OriginalAudioParagraph {
  return {
    id,
    type: 'original_audio',
    startMs: 0,
    durationMs: 1000,
    audioSource: {
      sourceStartMs: 0,
      sourceEndMs: 1000,
      speaker: '张三',
      transcript: '原声台词',
      duckingBgm: true,
    },
  };
}

/** 构造最小 ASR 行 */
function asrLine(extra: Partial<AsrLine> = {}): AsrLine {
  return {
    start: '00:00:01.000',
    startMs: 1000,
    endMs: 3500,
    text: '高启强，你走吧',
    editing: false,
    ...extra,
  };
}

describe('assignTtsSegmentIndexes — 配音分段均分', () => {
  it('7 个解说段均分为 3 段：容量 3，段号为 0,0,0,1,1,1,2', () => {
    const list = Array.from({ length: 7 }, (_, i) => narration(`n${i}`));
    const out = assignTtsSegmentIndexes(list);
    expect(out.map((p) => p.segmentIndex)).toEqual([0, 0, 0, 1, 1, 1, 2]);
  });

  it('原声段不参与分段，也不写 segmentIndex；结果为新数组', () => {
    const list = [narration('n0'), original('o1'), narration('n1'), narration('n2')];
    const out = assignTtsSegmentIndexes(list);
    const orig = out.find((p) => p.id === 'o1');
    expect(orig && 'segmentIndex' in orig).toBe(false);
    expect(out).not.toBe(list);
    // 入参不被修改
    expect(list[0].segmentIndex).toBeUndefined();
  });

  it('边界：0 段空操作；1 段归第 0 段；段数不超过 TTS_SEGMENT_COUNT', () => {
    expect(assignTtsSegmentIndexes([])).toEqual([]);
    expect(assignTtsSegmentIndexes([narration('n0')])[0].segmentIndex).toBe(0);
    const many = Array.from({ length: 30 }, (_, i) => narration(`n${i}`));
    const indexes = assignTtsSegmentIndexes(many).map((p) => p.segmentIndex ?? -1);
    expect(Math.max(...indexes)).toBe(TTS_SEGMENT_COUNT - 1);
  });
});

describe('ttsSegmentOf / groupTtsSegments', () => {
  const list = [narration('n0'), narration('n1'), narration('n2'), narration('n3'), original('o4')];

  it('ttsSegmentOf：未分配段号时按顺序实时推算', () => {
    // 4 个解说段 → 容量 2 → n0/n1=0, n2/n3=1
    expect(ttsSegmentOf(list, 'n0')).toBe(0);
    expect(ttsSegmentOf(list, 'n3')).toBe(1);
    // 原声段 / 不存在的段落返回 undefined
    expect(ttsSegmentOf(list, 'o4')).toBeUndefined();
    expect(ttsSegmentOf(list, 'missing')).toBeUndefined();
  });

  it('groupTtsSegments：按段号升序分组，仅解说段入组', () => {
    const groups = groupTtsSegments(list);
    expect(groups.map((g) => g.index)).toEqual([0, 1]);
    expect(groups[0].paragraphs.map((p) => p.id)).toEqual(['n0', 'n1']);
    expect(groups[1].paragraphs.map((p) => p.id)).toEqual(['n2', 'n3']);
  });
});

describe('buildOriginalAudioFromAsr — 拖拽插入原声段', () => {
  it('时间轴/台词/duckingBgm/sourceAsrLineIds 从 ASR 行继承', () => {
    const p = buildOriginalAudioFromAsr(asrLine({ id: 'asr_9' }));
    expect(p.type).toBe('original_audio');
    expect(p.id).toBe('orig_asr_9');
    expect(p.startMs).toBe(1000);
    expect(p.durationMs).toBe(2500);
    expect(p.audioSource.transcript).toBe('高启强，你走吧');
    expect(p.audioSource.duckingBgm).toBe(true);
    expect(p.audioSource.sourceAsrLineIds).toEqual(['asr_9']);
    expect(p.audioSource.asrSubLines).toEqual([{ text: '高启强，你走吧', startMs: 1000, endMs: 3500 }]);
    // 无 speaker 入参时用占位，不伪造真实角色名
    expect(p.audioSource.speaker).toBe('未知角色');
  });

  it('opts 可覆盖 id / speaker；缺失 ASR 行 id 时不写 sourceAsrLineIds', () => {
    const p = buildOriginalAudioFromAsr(asrLine({ id: undefined }), { id: 'p_1', speaker: '高启强' });
    expect(p.id).toBe('p_1');
    expect(p.audioSource.speaker).toBe('高启强');
    expect('sourceAsrLineIds' in p.audioSource).toBe(false);
  });
});

describe('scriptWorkbenchStats — 看板统计', () => {
  it('分别统计解说/原声/待校对/已确认匹配', () => {
    const stats = scriptWorkbenchStats([
      narration('n0', { proofState: 'pending', matchConfirmed: true }),
      narration('n1', { proofState: 'confirmed' }),
      narration('n2'),
      original('o3'),
    ]);
    expect(stats).toEqual({ narration: 3, original: 1, pendingProof: 1, confirmedMatches: 1 });
  });
});
