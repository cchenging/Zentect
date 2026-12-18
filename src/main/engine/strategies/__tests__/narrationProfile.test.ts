import { describe, expect, it } from 'vitest';
import { buildNarrationProfile, buildNarrationDirectives, resolveContentKind } from '../narrationProfile';

describe('narrationProfile 体裁派生', () => {
  it('电视剧：单集弧 + 下一集钩子 + 虚构 + 对白原声', () => {
    const p = buildNarrationProfile({ contentKind: 'series', rhythmMode: 'mixed' });
    expect(p.structure).toBe('episode_arc');
    expect(p.endingStrategy).toBe('next_episode');
    expect(p.factPolicy).toBe('fiction');
    expect(p.quotePolicy).toBe('dialogue');
    expect(p.nameBudgetPer100).toBe(1.2);
  });

  it('电影：三幕 + 未解问题 + 虚构', () => {
    const p = buildNarrationProfile({ contentKind: 'movie' });
    expect(p.structure).toBe('three_act');
    expect(p.endingStrategy).toBe('open_question');
    expect(p.factPolicy).toBe('fiction');
  });

  it('科普：问答结构 + 结论收尾 + 事实策略 + 不留原声', () => {
    const p = buildNarrationProfile({ contentKind: 'science' });
    expect(p.structure).toBe('question_answer');
    expect(p.endingStrategy).toBe('takeaway');
    expect(p.factPolicy).toBe('factual');
    expect(p.quotePolicy).toBe('none');
    expect(p.nameBudgetPer100).toBe(0.4);
  });

  it('纪录片：时间线 + 余韵 + 事实策略 + 采访原声', () => {
    const p = buildNarrationProfile({ contentKind: 'documentary' });
    expect(p.structure).toBe('chronological');
    expect(p.endingStrategy).toBe('resonance');
    expect(p.factPolicy).toBe('factual');
    expect(p.quotePolicy).toBe('interview');
  });

  it('非法/缺失体裁回退 series，不静默猜其它类型', () => {
    expect(resolveContentKind('anime')).toBe('series');
    expect(resolveContentKind(undefined)).toBe('series');
  });

  it('节奏派生句长上限与长句目标', () => {
    expect(buildNarrationProfile({ rhythmMode: 'short_fast' }).maxSentenceChars).toBe(18);
    expect(buildNarrationProfile({ rhythmMode: 'short_fast' }).longSentenceMin).toBe(0);
    expect(buildNarrationProfile({ rhythmMode: 'mixed' }).maxSentenceChars).toBe(30);
    expect(buildNarrationProfile({ rhythmMode: 'mixed' }).longSentenceMin).toBe(21);
    expect(buildNarrationProfile({ rhythmMode: 'slow_soothing' }).maxSentenceChars).toBe(40);
  });

  it('群像剧上调本名预算，但仍有上限', () => {
    const p = buildNarrationProfile({ contentKind: 'series', roleCount: 9 });
    expect(p.nameBudgetPer100).toBe(1.8);
  });

  it('指令块包含当前体裁的关键约束，且不出现具体片名人名', () => {
    const text = buildNarrationDirectives(buildNarrationProfile({ contentKind: 'science', rhythmMode: 'mixed' }));
    expect(text).toContain('科普');
    expect(text).toContain('可带走的结论');
    expect(text).toContain('严禁“数据显示/研究表明”');
    expect(text).toContain('每 4 段至少 1 段');
    expect(text).not.toContain('翁月一梦');
  });
});
