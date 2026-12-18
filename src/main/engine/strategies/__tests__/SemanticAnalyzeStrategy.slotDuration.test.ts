// 📁 路径: src/main/engine/strategies/__tests__/SemanticAnalyzeStrategy.slotDuration.test.ts
// ⏱️ 步骤5 时间槽口径：真实配音 > 配音预估 > 画面槽（A 项偏差修复的回归护栏）
// 背景：scriptParagraphs.durationMs 是画面时间槽（10~17s），配音朗读只有 1~5s；
// 配音缺失/失败时旧实现拿画面槽冒充配音时长，导致目标时长放大数倍（画面拖尾/配音读完画面还在）。

import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../core/AppLogger', () => ({
  AppLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@modules/infra/logger/LogConstants', () => ({
  LOG_TAGS: { AI_AGENT: 'AI_AGENT', SCHEDULER: 'SCHEDULER' },
}));

import { SemanticAnalyzeStrategy } from '../SemanticAnalyzeStrategy';

/** 解说段：画面槽 12000ms（步骤2 chunk），配音预估 3000ms（步骤3 字数/语速） */
const narrShot = () => ({
  id: 'seg_n1',
  shotId: 'seg_n1',
  type: 'narration',
  text: '她消失的原因全押在丈夫身上。',
  startMs: 20000,
  durationMs: 12000,
  ttsEstDurationMs: 3000,
});

describe('步骤5 · 解说段时间槽取值口径', () => {
  it('配音成功 → 用真实配音时长（忽略画面槽与预估）', () => {
    const qs = SemanticAnalyzeStrategy.buildMatchQueries(
      [narrShot()], [{ id: 'seg_n1', duration: 2.6 }], 0);
    expect(qs).toHaveLength(1);
    expect(qs[0].audioDurationMs).toBe(2600);
    expect(qs[0].durationMs).toBe(2600);
  });

  it('配音失败（_failed）→ 不计入真实时长，回退到配音预估而非画面槽', () => {
    const qs = SemanticAnalyzeStrategy.buildMatchQueries(
      [narrShot()], [{ id: 'seg_n1', duration: 12, _failed: true }], 0);
    expect(qs).toHaveLength(1);
    // 失败段的 duration 是画面槽冒充值，必须被排除
    expect(qs[0].audioDurationMs).toBe(0);
    expect(qs[0].durationMs).toBe(3000);
  });

  it('未跑配音（无 tts 结果）→ 回退配音预估；预估也缺失（老工程）→ 保持画面槽', () => {
    const estimated = SemanticAnalyzeStrategy.buildMatchQueries([narrShot()], [], 0);
    expect(estimated[0].durationMs).toBe(3000);

    const legacy = SemanticAnalyzeStrategy.buildMatchQueries(
      [{ id: 'seg_n2', shotId: 'seg_n2', type: 'narration', text: '老工程段落', startMs: 0, durationMs: 8000 }],
      [], 0);
    expect(legacy[0].durationMs).toBe(8000);
  });
});
