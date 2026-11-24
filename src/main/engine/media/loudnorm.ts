// 📁 路径：src/main/engine/media/loudnorm.ts
// 🔊 解说段 TTS 响度统一：loudnorm 参数拼装与测量结果解析（纯函数，无 IO，可单测）。
//
// 两遍 loudnorm 口径（设计稿 §6 + 验收优化）：
//  1) 第一遍只测量：`loudnorm=I=-16:TP=-2:...:print_format=json -f null -`，解析 stderr 的 JSON；
//  2) 第二遍带 measured_* 参数应用，短音频（2~3s）的响度偏差明显小于单遍动态模式。
// 测量失败（stderr 无有效 JSON）时调用方回退单遍，仅影响精度不影响可用性。
//
// 🩹 TP 受限补偿（验收项目 3 段 I=−19 打不上去）：
//  当「升到目标响度所需的增益」超过「TP 距上限的余量」时，线性 loudnorm 只能二选一——
//  要么响度不够、要么削峰；两遍 linear 会退化成保守值（实测 −19.2/−18.4/−18.3）。
//  此时先做一次轻压缩（3:1、阈值 −20dB）压掉峰值、抬高密度，再交给 loudnorm：
//  实测同样素材 I 可到 −16.0，成品 TP 落在 −2.3~−3.6，不削峰。
//  ⚠️ 压缩后的信号与第一遍 measured_* 已不对应，故该分支必须用单遍动态 loudnorm，
//     不能带 measured_*（否则等于按压缩前的统计量做线性增益）。

/**
 * 目标响度：integrated -16 LUFS / true peak -2.0 dBTP / LRA 11（短视频口播口径）。
 *
 * TP 取 -2.0 而非 -1.5：TTS 产物是 mp3（libmp3lame），有损编码后再解码存在
 * 0.2~0.3dB 的 inter-sample 过冲——数字域守 -1.5 时成品实测会到 -1.29 dBTP。
 * 预留 0.5dB 余量后，成品（解码后）稳定落在 -1.5 dBTP 以内。
 */
export const TTS_LOUDNORM_TARGET = 'I=-16:TP=-2.0:LRA=11';

/** 单遍滤镜（无测量数据时的回退） */
export const TTS_LOUDNORM_FILTER = `loudnorm=${TTS_LOUDNORM_TARGET}`;

/**
 * 🔊 TTS 音频「处理链版本号」：参与合成缓存键，处理链一变就升级，强制旧产物失效。
 *  - ln1      ：单遍 loudnorm
 *  - ln2tp2   ：两遍 linear loudnorm + TP 目标收紧到 −2.0
 *  - ln3tp2c1 ：在 ln2tp2 基础上增加 TP 受限段的轻压缩补偿
 * ⚠️ 改动 loudnorm/压缩/编码链时同步升级，否则用户会命中口径不一致的旧缓存音频。
 */
export const TTS_AUDIO_CHAIN_VERSION = 'ln3tp2c1';

/** 目标 integrated（LUFS）与 true peak（dBTP），供 TP 受限判定 */
export const TTS_TARGET_I = -16;
export const TTS_TARGET_TP = -2.0;

/**
 * 轻压缩滤镜（TP 受限补偿前置段）：阈值 −20dB（0.1 线性）、3:1、5ms 起音、100ms 释放。
 * 不加 makeup——增益交给后面的 loudnorm 统一处理，避免重复抬电平。
 */
export const TTS_COMPRESS_FILTER = 'acompressor=threshold=0.1:ratio=3:attack=5:release=100';

/** loudnorm 第一遍测量结果（数值形态，供判定与拼参） */
export interface LoudnormMeasurement {
  /** 源 integrated 响度（LUFS） */
  inputI: number;
  /** 源 true peak（dBTP） */
  inputTp: number;
  /** 源 loudness range */
  inputLra: number;
  /** 源 gating 阈值 */
  inputThresh: number;
  /** 目标偏移量 */
  targetOffset: number;
}

const MEASURED_KEYS = ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'] as const;

/**
 * 拼装 loudnorm 滤镜串。
 * @param measured parseLoudnormOutput 的返回值；为空时返回单遍滤镜
 */
export function buildLoudnormFilter(measured?: string | null): string {
  return measured ? `loudnorm=${TTS_LOUDNORM_TARGET}:${measured}` : TTS_LOUDNORM_FILTER;
}

/**
 * 从 ffmpeg stderr 中解析 loudnorm 第一遍的测量结果（数值）。
 * 取 stderr 中最后一个 JSON 对象（loudnorm 只输出一个，但日志里可能有其他花括号内容）。
 * @returns 解析失败/字段缺失/非有限数（如 "-inf"）返回 null
 */
export function parseLoudnormMeasurement(stderr: string): LoudnormMeasurement | null {
  if (!stderr) return null;
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(stderr.slice(start, end + 1)) as Record<string, unknown>;
    for (const key of MEASURED_KEYS) {
      const value = raw[key];
      if (typeof value !== 'string' && typeof value !== 'number') return null;
    }
    const num = (v: unknown): number => (typeof v === 'number' ? v : parseFloat(String(v)));
    const inputI = num(raw.input_i);
    const inputTp = num(raw.input_tp);
    const inputLra = num(raw.input_lra);
    const inputThresh = num(raw.input_thresh);
    const targetOffset = num(raw.target_offset);
    if (![inputI, inputTp, inputLra, inputThresh, targetOffset].every(Number.isFinite)) return null;
    return { inputI, inputTp, inputLra, inputThresh, targetOffset };
  } catch {
    return null;
  }
}

/** 把测量结果格式化为 loudnorm 第二遍可用的参数片段（linear=true） */
export function formatLoudnormMeasured(m: LoudnormMeasurement): string {
  return [
    `measured_I=${m.inputI}`,
    `measured_TP=${m.inputTp}`,
    `measured_LRA=${m.inputLra}`,
    `measured_thresh=${m.inputThresh}`,
    `offset=${m.targetOffset}`,
    'linear=true',
  ].join(':');
}

/**
 * TP 受限判定：升到目标响度所需增益 > TP 距上限余量（留 0.2dB 迟滞、且确实需要增益）。
 * 例：源 I=−22.5 / TP=−6.0 → 需 +6.5dB，余量仅 +4.0dB → 受限；线性 loudnorm 无法两全。
 */
export function isLoudnessTpLimited(m: LoudnormMeasurement): boolean {
  const needGain = TTS_TARGET_I - m.inputI;
  const headroom = TTS_TARGET_TP - m.inputTp;
  return needGain > 0.5 && needGain > headroom + 0.2;
}

/**
 * 解析 stderr 并返回第二遍 loudnorm 的 measured 参数片段（兼容旧调用）。
 * @returns 形如 `measured_I=-23.00:...:linear=true`；解析失败返回 null
 */
export function parseLoudnormOutput(stderr: string): string | null {
  const m = parseLoudnormMeasurement(stderr);
  return m ? formatLoudnormMeasured(m) : null;
}

/**
 * 按测量结果选择解说段滤镜链（唯一入口）：
 *  - 无测量：单遍 loudnorm（回退）
 *  - TP 受限：轻压缩 + 单遍动态 loudnorm（不可带 measured_*）
 *  - 正常：两遍线性 loudnorm（带 measured_*）
 */
export function buildTtsLoudnessFilter(measurement?: LoudnormMeasurement | null): string {
  if (!measurement) return TTS_LOUDNORM_FILTER;
  if (isLoudnessTpLimited(measurement)) return `${TTS_COMPRESS_FILTER},${TTS_LOUDNORM_FILTER}`;
  return buildLoudnormFilter(formatLoudnormMeasured(measurement));
}
