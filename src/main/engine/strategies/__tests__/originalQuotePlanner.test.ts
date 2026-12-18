// Module: engine/strategies - 原声引用配额规划单测

import { describe, it, expect } from 'vitest';
import {
  planOriginalQuotes,
  shrinkQuoteWindow,
  quoteWindowSec,
  isMusicDominantAsrWindow,
  type QuoteCandidateShot,
} from '../originalQuotePlanner';

function narration(id: string, sec = 3): QuoteCandidateShot {
  return { id, type: 'narration', ttsEstDurationMs: sec * 1000, durationMs: sec * 1000 };
}

function original(
  id: string,
  startMs: number,
  endMs: number,
  subLines?: Array<{ text: string; startMs: number; endMs: number }>,
): QuoteCandidateShot {
  return {
    id,
    type: 'original_audio',
    keepOriginalAudio: true,
    durationMs: endMs - startMs,
    audioSource: { sourceStartMs: startMs, sourceEndMs: endMs, transcript: '台词', asrSubLines: subLines },
  };
}

describe('planOriginalQuotes', () => {
  it('时长超预算时应裁掉原声，使保留总时长不超过 20% 预算', () => {
    // 10 段解说 × 3s = 30s；4 段原声 × 5s = 20s；总 50s → 预算 10s
    const shots: QuoteCandidateShot[] = [
      narration('n0'), original('o1', 0, 5000), narration('n2'), original('o3', 10000, 15000),
      narration('n4'), original('o5', 20000, 25000), narration('n6'), original('o7', 30000, 35000),
      narration('n8'), narration('n9'),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: 50, maxRatio: 0.2 });
    expect(plan.keptSec).toBeLessThanOrEqual(plan.budgetSec + 1e-6);
    expect(plan.keepIdx.size).toBeLessThanOrEqual(2);
    expect(plan.keepIdx.size).toBeGreaterThan(0);
  });

  it('相邻两段原声只保留一个（原声必须被解说包围）', () => {
    const shots: QuoteCandidateShot[] = [
      narration('n0'), original('o1', 0, 2000), original('o2', 2000, 4000),
      narration('n3'), narration('n4'), narration('n5'),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: 30, maxRatio: 0.2 });
    const kept = [...plan.keepIdx].sort((a, b) => a - b);
    for (let i = 1; i < kept.length; i++) {
      expect(kept[i] - kept[i - 1]).toBeGreaterThan(1);
    }
    expect(kept.length).toBeLessThanOrEqual(1);
  });

  it('首段与末段的原声一律改为解说', () => {
    const shots: QuoteCandidateShot[] = [
      original('o0', 0, 3000), narration('n1'), narration('n2'), original('o3', 9000, 12000),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: 20, maxRatio: 0.5 });
    expect(plan.keepIdx.has(0)).toBe(false);
    expect(plan.keepIdx.has(3)).toBe(false);
  });

  it('超过 8 秒的引用窗应收敛，且缩窗后的段计入保留秒数', () => {
    const subLines = [
      { text: '第一句', startMs: 0, endMs: 3000 },
      { text: '第二句', startMs: 3000, endMs: 6500 },
      { text: '第三句', startMs: 6500, endMs: 10600 },
    ];
    const shots: QuoteCandidateShot[] = [
      narration('n0'), original('o1', 0, 10600, subLines), narration('n2'),
      narration('n3'), narration('n4'),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: 25, maxRatio: 0.4, maxQuoteSec: 8 });
    expect(plan.keepIdx.has(1)).toBe(true);
    const shrink = plan.shrinks.find((s) => s.idx === 1);
    expect(shrink).toBeTruthy();
    expect((shrink!.sourceEndMs - shrink!.sourceStartMs) / 1000).toBeLessThanOrEqual(8);
    // 缩窗后取「不超过 8s 的最长连续子句」= 第二句+第三句 3.0~10.6s（7.6s），而非前两句 6.5s
    expect((shrink!.sourceEndMs - shrink!.sourceStartMs) / 1000).toBeCloseTo(7.6, 5);
    expect(shrink!.sourceStartMs).toBe(3000);
  });

  it('未指定目标篇幅时用脚本自身成片估算作为分母', () => {
    const shots: QuoteCandidateShot[] = [
      narration('n0', 4), original('o1', 0, 5000), narration('n2', 4), narration('n3', 4),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: null, maxRatio: 0.2 });
    // 解说 12s + 原声 5s = 17s（同一段不得同时计入解说与原声）
    expect(plan.estimatedTotalSec).toBeCloseTo(17, 5);
    expect(plan.budgetSec).toBeCloseTo(3.4, 5);
    // 原声 5s > 3.4s 预算 → 不保留
    expect(plan.keepIdx.size).toBe(0);
  });

  it('缺配音预估时按解说文本字数估算成片时长，不退化成画面槽', () => {
    const shots: QuoteCandidateShot[] = [
      { id: 'n0', type: 'narration', text: '这是一段解说文本内容', durationMs: 15000 },
      original('o1', 0, 3000),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: null, maxRatio: 0.2 });
    // 10 个可读字 / (4.5 × 0.85) ≈ 2.6s + 原声 3s ≈ 5.6s，而不是画面槽 15s + 3s = 18s
    expect(plan.estimatedTotalSec).toBeGreaterThan(5);
    expect(plan.estimatedTotalSec).toBeLessThan(10);
  });

  it('仅 type=original_audio（落库形态）也识别为原声段', () => {
    const shots: QuoteCandidateShot[] = [
      narration('n0'),
      { id: 'o1', type: 'original_audio', durationMs: 3000, audioSource: { sourceStartMs: 0, sourceEndMs: 3000 } },
      narration('n2'),
      narration('n3'),
    ];
    const plan = planOriginalQuotes(shots, { targetDurationSec: 20, maxRatio: 0.5 });
    expect(plan.keepIdx.has(1)).toBe(true);
  });

  it('没有原声段时返回空计划', () => {
    const shots = [narration('n0'), narration('n1')];
    const plan = planOriginalQuotes(shots, { targetDurationSec: 10, maxRatio: 0.2 });
    expect(plan.keepIdx.size).toBe(0);
    expect(plan.shrinks).toHaveLength(0);
    expect(plan.keptSec).toBe(0);
  });
});

describe('shrinkQuoteWindow', () => {
  it('窗口本身不超限时返回 null', () => {
    expect(shrinkQuoteWindow(original('o', 0, 5000), 8)).toBeNull();
  });

  it('缺 asrSubLines 时从窗口起点截取上限秒数', () => {
    const s = shrinkQuoteWindow(original('o', 10000, 25000), 8);
    expect(s).toEqual({ idx: -1, sourceStartMs: 10000, sourceEndMs: 18000 });
  });

  it('按子句边界选择不超过上限的最长连续组合', () => {
    const s = shrinkQuoteWindow(
      original('o', 0, 20000, [
        { text: 'a', startMs: 0, endMs: 4000 },
        { text: 'b', startMs: 4000, endMs: 8000 },
        { text: 'c', startMs: 8000, endMs: 14000 },
        { text: 'd', startMs: 14000, endMs: 20000 },
      ]),
      10,
    );
    expect(s).not.toBeNull();
    // b+c = 4~14s 共 10s（等于上限），a+b+c=14s 超限
    expect(s!.sourceStartMs).toBe(4000);
    expect(s!.sourceEndMs).toBe(14000);
  });
});

describe('quoteWindowSec', () => {
  it('优先使用 audioSource 引用窗', () => {
    expect(quoteWindowSec(original('o', 1000, 4000))).toBe(3);
  });

  it('缺引用窗时回退 durationMs', () => {
    expect(quoteWindowSec({ id: 'o', durationMs: 2500 })).toBe(2.5);
  });

  it('两者都非法时返回 0', () => {
    expect(quoteWindowSec({ id: 'o' })).toBe(0);
  });
});

describe('isMusicDominantAsrWindow（片头曲/插曲排除）', () => {
  it('窗口内 musicShare 均值≥45% ⇒ 判为音乐（实测片头曲 0.54~0.62）', () => {
    const lines = [
      { startMs: 172827, endMs: 174000, musicShare: 0.62 },
      { startMs: 174000, endMs: 176500, musicShare: 0.56 },
      { startMs: 176500, endMs: 179307, musicShare: 0.58 },
    ];
    expect(isMusicDominantAsrWindow(lines, 172827, 179307)).toBe(true);
  });

  it('正常对白 musicShare≤0.29 ⇒ 不判为音乐', () => {
    const lines = [
      { startMs: 566667, endMs: 569000, musicShare: 0.29 },
      { startMs: 569000, endMs: 573637, musicShare: 0.2 },
    ];
    expect(isMusicDominantAsrWindow(lines, 566667, 573637)).toBe(false);
  });

  it('任一行 suspectedMusic=true ⇒ 直接判为音乐', () => {
    const lines = [{ startMs: 619867, endMs: 622247, musicShare: 0.1, suspectedMusic: true }];
    expect(isMusicDominantAsrWindow(lines, 619867, 622247)).toBe(true);
  });

  it('无 musicShare 数据时不误杀', () => {
    const lines = [{ startMs: 1000, endMs: 3000 }];
    expect(isMusicDominantAsrWindow(lines, 1000, 3000)).toBe(false);
  });

  it('窗口外的高音乐占比行不参与判定', () => {
    const lines = [
      { startMs: 0, endMs: 1000, musicShare: 0.9 },
      { startMs: 60000, endMs: 63000, musicShare: 0.1 },
    ];
    expect(isMusicDominantAsrWindow(lines, 60000, 63000)).toBe(false);
  });

  it('空行/非法窗口 ⇒ false', () => {
    expect(isMusicDominantAsrWindow([], 0, 1000)).toBe(false);
    expect(isMusicDominantAsrWindow([{ startMs: 0, endMs: 1000, musicShare: 0.9 }], 1000, 1000)).toBe(false);
  });
});
