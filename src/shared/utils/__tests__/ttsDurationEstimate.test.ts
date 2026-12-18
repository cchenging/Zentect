// 📁 路径：src/shared/utils/__tests__/ttsDurationEstimate.test.ts
import { describe, it, expect } from 'vitest';
import {
  countSpeakableChars,
  estimateTtsDurationMs,
  DEFAULT_CHARS_PER_SEC,
  PAUSE_DISCOUNT,
} from '../ttsDurationEstimate';

describe('countSpeakableChars', () => {
  it('剔除中英文标点、空白与符号，只数可读字符', () => {
    expect(countSpeakableChars('网红娇妻镜头前含泪，自曝婚姻危机。')).toBe(15);
    expect(countSpeakableChars('「你老婆的口红，好看吗？」')).toBe(9);
    expect(countSpeakableChars('Hello, world! 你好。')).toBe(12);
    expect(countSpeakableChars('   \n\t')).toBe(0);
    expect(countSpeakableChars('')).toBe(0);
  });
});

describe('estimateTtsDurationMs', () => {
  it('按可读字数 ÷ (语速 × 停顿折扣) 估算毫秒', () => {
    const rate = 5.2;
    const effective = rate * PAUSE_DISCOUNT; // 4.42
    expect(estimateTtsDurationMs('网红娇妻镜头前含泪，自曝婚姻危机。', rate)).toBe(Math.round((15 / effective) * 1000));
    expect(estimateTtsDurationMs('她消失的原因全押在丈夫身上。', rate)).toBe(Math.round((13 / effective) * 1000));
  });

  it('语速非法/非正时回退默认语速', () => {
    const effective = DEFAULT_CHARS_PER_SEC * PAUSE_DISCOUNT;
    const expected = Math.round((9 / effective) * 1000);
    expect(estimateTtsDurationMs('一二三四五六七八九', DEFAULT_CHARS_PER_SEC)).toBe(expected);
    expect(estimateTtsDurationMs('一二三四五六七八九', 0)).toBe(expected);
    expect(estimateTtsDurationMs('一二三四五六七八九', NaN)).toBe(expected);
  });

  it('无可读字数返回 0（不伪造时长）', () => {
    expect(estimateTtsDurationMs('，。！？  ', 5)).toBe(0);
    expect(estimateTtsDurationMs('', 5)).toBe(0);
  });

  it('短促应答有 300ms 下限', () => {
    expect(estimateTtsDurationMs('嗯。', 5.2)).toBe(300);
  });
});
