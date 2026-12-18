import { describe, expect, it } from 'vitest';
import { applyRepairResult, buildRepairPrompt, selectRepairTargets } from '../narrationRepair';
import { buildNarrationProfile } from '../narrationProfile';
import type { LintShot } from '../narrationLint';

const profile = buildNarrationProfile({ contentKind: 'series', rhythmMode: 'mixed' });

function shortShots(n: number): LintShot[] {
  return Array.from({ length: n }, (_, i) => ({ id: `s${i}`, text: '她愣住了。' }));
}

describe('selectRepairTargets 选目标', () => {
  it('连续短句按每 3 段取第 3 段（stride=3）', () => {
    const targets = selectRepairTargets(shortShots(6), profile, new Set(['LEN_MONOTONY']));
    expect(targets.map((t) => t.id)).toEqual(['s2', 's5']);
    expect(targets.every((t) => t.reason === 'RHYTHM')).toBe(true);
    expect(targets[0].prevText).toBe('她愣住了。');
    expect(targets[0].nextText).toBe('她愣住了。');
  });

  it('未命中违规码时不产出目标', () => {
    expect(selectRepairTargets(shortShots(6), profile, new Set(['DUP_NGRAM']))).toHaveLength(0);
  });

  it('ENDING_WEAK 强制纳入末 2 段，并保留结尾额度', () => {
    const targets = selectRepairTargets(shortShots(30), profile, new Set(['LEN_MONOTONY', 'ENDING_WEAK']));
    expect(targets).toHaveLength(11);
    const ending = targets.filter((t) => t.reason === 'ENDING').map((t) => t.id);
    expect(ending.sort()).toEqual(['s28', 's29']);
  });

  it('原声段不进入候选', () => {
    const shots: LintShot[] = shortShots(6);
    shots[2] = { ...shots[2], keepOriginalAudio: true };
    shots[5] = { ...shots[5], type: 'original_audio' };
    const targets = selectRepairTargets(shots, profile, new Set(['LEN_MONOTONY']));
    // 原声段被剔除后，剩余解说段重新编号连续性，仍按第 3 段取
    expect(targets.map((t) => t.id)).not.toContain('s2');
    expect(targets.map((t) => t.id)).not.toContain('s5');
    expect(targets.every((t) => t.reason === 'RHYTHM')).toBe(true);
  });
});

describe('buildRepairPrompt 提示词', () => {
  it('包含段数/id 不变约束与结尾策略', () => {
    const targets = selectRepairTargets(shortShots(6), profile, new Set(['ENDING_WEAK']));
    const { system, user } = buildRepairPrompt(profile, targets, '下一集她要查清楚。');
    expect(system).toContain('不增不删');
    expect(system).toContain('next_episode');
    expect(system).toContain('18~24 字');
    expect(user).toContain('下一集她要查清楚。');
    expect(user).toContain('s5');
  });

  it('无片尾素材时给出占位，不编造', () => {
    const targets = selectRepairTargets(shortShots(6), profile, new Set(['ENDING_WEAK']));
    const { user } = buildRepairPrompt(profile, targets, '');
    expect(user).toContain('（无）');
  });
});

describe('applyRepairResult 结果应用', () => {
  it('接受合格改写并同步 cleanText', () => {
    const shots: LintShot[] = [{ id: 'a', text: '她愣住了。', cleanText: '她愣住了。' }];
    const targets = [{ id: 'a', reason: 'RHYTHM' as const, text: '她愣住了。' }];
    const out = applyRepairResult(shots, [{ id: 'a', text: '她站在门口愣了很久，终究还是没敢推门。' }], targets, profile);
    expect(out.applied).toHaveLength(1);
    expect(shots[0].text).toBe('她站在门口愣了很久，终究还是没敢推门。');
    expect(shots[0].cleanText).toBe(shots[0].text);
  });

  it('拒绝候选外的 id（不越权改其它段）', () => {
    const shots: LintShot[] = [{ id: 'a', text: '她愣住了。' }, { id: 'b', text: '他没说话。' }];
    const targets = [{ id: 'a', reason: 'RHYTHM' as const, text: '她愣住了。' }];
    const out = applyRepairResult(shots, [{ id: 'b', text: '这是一段不该被改写的文本。' }], targets, profile);
    expect(out.applied).toHaveLength(0);
    expect(shots[1].text).toBe('他没说话。');
  });

  it('超长（> 上限+6）拒绝，保留原文', () => {
    const shots: LintShot[] = [{ id: 'a', text: '她愣住了。' }];
    const targets = [{ id: 'a', reason: 'RHYTHM' as const, text: '她愣住了。' }];
    const long = `${'她'.repeat(40)}。`;
    const out = applyRepairResult(shots, [{ id: 'a', text: long }], targets, profile);
    expect(out.rejected).toEqual(['a']);
    expect(shots[0].text).toBe('她愣住了。');
  });

  it('RHYTHM 句子过短（<18 字）拒绝', () => {
    const shots: LintShot[] = [{ id: 'a', text: '她愣住了。' }];
    const targets = [{ id: 'a', reason: 'RHYTHM' as const, text: '她愣住了。' }];
    const out = applyRepairResult(shots, [{ id: 'a', text: '她仍然站在门口。' }], targets, profile);
    expect(out.rejected).toEqual(['a']);
    expect(out.shortRejects).toEqual([{ id: 'a', text: '她仍然站在门口。', len: 8 }]);
  });

  it('与邻段高度重合的候选拒绝（去重守卫）', () => {
    const shots: LintShot[] = [{ id: 'a', text: '她愣住了。' }];
    const targets = [{
      id: 'a',
      reason: 'RHYTHM' as const,
      text: '她愣住了。',
      nearTexts: ['她怕的不是出轨，而是被人悄悄盯上。'],
    }];
    const out = applyRepairResult(shots, [{ id: 'a', text: '她怕的不是出轨，而是被人暗中盯上了。' }], targets, profile);
    expect(out.rejected).toEqual(['a']);
    expect(shots[0].text).toBe('她愣住了。');
  });

  it('清掉段末逗号与破折号冒号', () => {
    const shots: LintShot[] = [{ id: 'a', text: '她愣住了。' }];
    const targets = [{ id: 'a', reason: 'ENDING' as const, text: '她愣住了。' }];
    const out = applyRepairResult(shots, [{ id: 'a', text: '她终于明白，真正输掉的是信任，' }], targets, profile);
    expect(out.applied[0].after).toBe('她终于明白，真正输掉的是信任');
  });
});
