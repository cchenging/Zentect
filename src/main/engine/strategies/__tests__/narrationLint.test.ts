import { describe, expect, it } from 'vitest';
import { applyDeterministicFixes, lintNarration, type LintShot } from '../narrationLint';
import { buildNarrationProfile } from '../narrationProfile';

const profile = buildNarrationProfile({ contentKind: 'series', rhythmMode: 'mixed' });
const roles = ['翁月一梦', '狄丽声'];

describe('applyDeterministicFixes 确定性修复', () => {
  it('清理段末悬空逗号，并保留正文', () => {
    const shots: LintShot[] = [{ id: 'a', text: '他转身就走，' }];
    const r = applyDeterministicFixes(shots, roles);
    expect(shots[0].text).toBe('他转身就走');
    expect(r.tailSeparators).toBe(1);
    expect(r.fixes[0].reason).toBe('TAIL_SEPARATOR');
  });

  it('修复角色本名漏字（翁月一觉 → 翁月一梦）', () => {
    const shots: LintShot[] = [{ id: 'b', text: '翁月一觉醒来。' }];
    const r = applyDeterministicFixes(shots, roles);
    expect(shots[0].text).toBe('翁月一梦醒来。');
    expect(r.nameTypos).toBe(1);
  });

  it('不误伤虚词（翁月一的手机保持原样）', () => {
    const shots: LintShot[] = [{ id: 'c', text: '翁月一的手机响了。' }];
    applyDeterministicFixes(shots, roles);
    expect(shots[0].text).toBe('翁月一的手机响了。');
  });

  it('原声段一律跳过，不改 ASR 逐字稿', () => {
    const shots: LintShot[] = [{ id: 'd', text: '翁月一觉醒来，', type: 'original_audio' }];
    applyDeterministicFixes(shots, roles);
    expect(shots[0].text).toBe('翁月一觉醒来，');
  });

  it('同步更新 cleanText，避免 TTS 读到旧标点', () => {
    const shots: LintShot[] = [{ id: 'e', text: '她笑了，', cleanText: '她笑了，' }];
    applyDeterministicFixes(shots, roles);
    expect(shots[0].cleanText).toBe('她笑了');
  });
});

describe('lintNarration 通用体检', () => {
  it('本名密度超预算时报 NAME_DENSITY', () => {
    const text = '翁月一梦看着狄丽声，翁月一梦没有说话，狄丽声也沉默。';
    const shots: LintShot[] = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, text }));
    const r = lintNarration(shots, profile, roles);
    expect(r.metrics.nameDensity).toBeGreaterThan(profile.nameBudgetPer100);
    expect(r.violations.some((v) => v.code === 'NAME_DENSITY')).toBe(true);
  });

  it('连续短句报 LEN_MONOTONY', () => {
    const shots: LintShot[] = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, text: '她愣住了。' }));
    const r = lintNarration(shots, profile, roles);
    expect(r.metrics.maxShortRun).toBeGreaterThanOrEqual(3);
    expect(r.violations.some((v) => v.code === 'LEN_MONOTONY')).toBe(true);
  });

  it('相邻段语义重合报 DUP_NGRAM', () => {
    const shots: LintShot[] = [
      { id: 'd1', text: '她怕的不是出轨，而是被人盯上。' },
      { id: 'd2', text: '她怕的不是出轨，是被人盯上。' },
    ];
    const r = lintNarration(shots, profile, roles);
    expect(r.metrics.dupPairs).toBeGreaterThanOrEqual(1);
    expect(r.violations.some((v) => v.code === 'DUP_NGRAM')).toBe(true);
  });

  it('电视剧结尾未解状态的陈述式钩子不报 ENDING_WEAK', () => {
    const shots: LintShot[] = [
      { id: 'g1', text: '她赌的是五年的感情，问的是他的良心。' },
      { id: 'g2', text: '这局她输了信任，可那支口红的主人还没露面。' },
    ];
    const r = lintNarration(shots, profile, roles);
    expect(r.violations.some((v) => v.code === 'ENDING_WEAK')).toBe(false);
  });

  it('电视剧结尾无钩子报 ENDING_WEAK', () => {
    const shots: LintShot[] = [
      { id: 'e1', text: '她赌的是五年的感情，问的是他的良心。' },
      { id: 'e2', text: '故事到这里，只剩一声叹息。' },
    ];
    const r = lintNarration(shots, profile, roles);
    expect(r.violations.some((v) => v.code === 'ENDING_WEAK')).toBe(true);
  });

  it('源时间回跳但无时间锚点报 BRIDGE_MISSING', () => {
    const shots: LintShot[] = [
      { id: 'b1', text: '她收到了那张照片。', startMs: 100000 },
      { id: 'b2', text: '他单膝跪地，递上钻戒。', startMs: 20000 },
    ];
    const r = lintNarration(shots, profile, roles);
    expect(r.violations.some((v) => v.code === 'BRIDGE_MISSING')).toBe(true);
  });

  it('有时间锚点时不报 BRIDGE_MISSING', () => {
    const shots: LintShot[] = [
      { id: 'b1', text: '她收到了那张照片。', startMs: 100000 },
      { id: 'b2', text: '而这一切，要从五年前那场求婚说起。', startMs: 20000 },
    ];
    const r = lintNarration(shots, profile, roles);
    expect(r.violations.some((v) => v.code === 'BRIDGE_MISSING')).toBe(false);
  });

  it('原声段不计入句长与密度统计', () => {
    const shots: LintShot[] = [
      { id: 'n1', text: '她愣住了。' },
      { id: 'n2', text: '这是一段很长的原声台词，不参与任何解说统计，'.repeat(3), type: 'original_audio' },
    ];
    const r = lintNarration(shots, profile, roles);
    expect(r.metrics.narration).toBe(1);
  });
});
