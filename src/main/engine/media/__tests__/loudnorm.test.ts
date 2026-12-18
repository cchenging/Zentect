// 📁 路径：src/main/engine/media/__tests__/loudnorm.test.ts
// loudnorm 参数拼装与测量解析单测（纯函数，不启 ffmpeg）

import { describe, it, expect } from 'vitest';
import {
  buildLoudnormFilter,
  buildTtsLoudnessFilter,
  isLoudnessTpLimited,
  parseLoudnormMeasurement,
  parseLoudnormOutput,
  TTS_COMPRESS_FILTER,
  TTS_LOUDNORM_FILTER,
  TTS_LOUDNORM_TARGET,
  type LoudnormMeasurement,
} from '../loudnorm';

describe('buildLoudnormFilter', () => {
  it('无测量数据时返回单遍滤镜', () => {
    expect(buildLoudnormFilter()).toBe(TTS_LOUDNORM_FILTER);
    expect(buildLoudnormFilter(null)).toBe('loudnorm=I=-16:TP=-2.0:LRA=11');
  });

  it('有测量数据时追加 measured 参数', () => {
    const filter = buildLoudnormFilter('measured_I=-23.5:measured_TP=-2.1:linear=true');
    expect(filter).toBe(`loudnorm=${TTS_LOUDNORM_TARGET}:measured_I=-23.5:measured_TP=-2.1:linear=true`);
  });
});

describe('parseLoudnormOutput', () => {
  const sample = `size=N/A time=00:00:02.00 bitrate=N/A speed= 100x
[Parsed_loudnorm_0 @ 000001] 
{
	"input_i" : "-22.84",
	"input_tp" : "-1.72",
	"input_lra" : "7.20",
	"input_thresh" : "-33.14",
	"output_i" : "-16.02",
	"output_tp" : "-1.50",
	"output_lra" : "7.20",
	"output_thresh" : "-26.28",
	"normalization_type" : "dynamic",
	"target_offset" : "0.02"
}`;

  it('应解析出第二遍 loudnorm 所需的参数片段', () => {
    expect(parseLoudnormOutput(sample)).toBe(
      'measured_I=-22.84:measured_TP=-1.72:measured_LRA=7.2:measured_thresh=-33.14:offset=0.02:linear=true'
    );
  });

  it('无 JSON 或字段缺失时返回 null（调用方回退单遍）', () => {
    expect(parseLoudnormOutput('')).toBeNull();
    expect(parseLoudnormOutput('no json here')).toBeNull();
    expect(parseLoudnormOutput('{ "input_i": "-20.0" }')).toBeNull();
  });

  it('数值形态解析供 TP 受限判定使用', () => {
    expect(parseLoudnormMeasurement(sample)).toEqual({
      inputI: -22.84,
      inputTp: -1.72,
      inputLra: 7.2,
      inputThresh: -33.14,
      targetOffset: 0.02,
    });
    // "-inf"（纯静音）无法参与比较 → 视为测量失败
    expect(parseLoudnormMeasurement('{ "input_i": "-inf", "input_tp": "-inf", "input_lra": "0", "input_thresh": "-inf", "target_offset": "0" }')).toBeNull();
  });
});

describe('TP 受限判定与补偿滤镜', () => {
  const m = (inputI: number, inputTp: number): LoudnormMeasurement => ({
    inputI, inputTp, inputLra: 0, inputThresh: -30, targetOffset: 0,
  });

  it('所需增益超过 TP 余量时判定受限', () => {
    // I=−22.5 需 +6.5dB，TP=−6.0 只有 4.0dB 余量
    expect(isLoudnessTpLimited(m(-22.5, -6.0))).toBe(true);
    // TP 已贴顶（−1.72）：任何正增益都会削峰
    expect(isLoudnessTpLimited(m(-22.84, -1.72))).toBe(true);
  });

  it('余量充足或无需增益时不判定受限', () => {
    expect(isLoudnessTpLimited(m(-18, -12))).toBe(false);
    expect(isLoudnessTpLimited(m(-14, -3))).toBe(false);
  });

  it('正常段：两遍线性（带 measured_*）', () => {
    const filter = buildTtsLoudnessFilter(m(-18, -12));
    expect(filter.startsWith(`loudnorm=${TTS_LOUDNORM_TARGET}:measured_I=-18`)).toBe(true);
    expect(filter).toContain('linear=true');
    expect(filter).not.toContain('acompressor');
  });

  it('TP 受限段：轻压缩 + 单遍动态 loudnorm，且不带压缩前的 measured_*', () => {
    const filter = buildTtsLoudnessFilter(m(-22.5, -6));
    expect(filter).toBe(`${TTS_COMPRESS_FILTER},${TTS_LOUDNORM_FILTER}`);
    expect(filter).not.toContain('measured_I');
  });

  it('测量失败：回退单遍滤镜', () => {
    expect(buildTtsLoudnessFilter(null)).toBe(TTS_LOUDNORM_FILTER);
    expect(buildTtsLoudnessFilter(undefined)).toBe(TTS_LOUDNORM_FILTER);
  });
});
