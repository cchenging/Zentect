/**
 * useStep1Store — 步骤1「素材分析」局部 Store
 * P0 · 契约收拢：抽帧策略从 4 枚举收拢为 2 枚举（AUTO_ADAPTIVE | UNIFORM_FPS），
 * 新增 frameDensityPreset（抽帧密度预设 SSOT），配合 zustand persist.migrate 做旧数据迁移。
 *
 * @description
 * 从 editorSlice 和 uiSlice 中提取步骤1专属状态。
 * - asrLines / frameCount / audioSeparated：来自 editorSlice
 * - extractionConfig：来自 uiSlice（完全服务于 step1 的抽帧/音频/Whisper/人脸配置）
 *
 * 迁移阶段：阶段一 — 基础设施（无行为变更）
 * 旧字段在 editorSlice/uiSlice 中保留 @deprecated 标记，不直接删除。
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { AsrLine, ScriptProofState } from '../../../shared/types/entities/editor';
// P0 · 抽帧契约唯一真源
import {
  type FrameExtractStrategy as SharedFrameStrategy,
  type DensityPreset as SharedFrameDensityPreset,
  normalizeFrameStrategy,
} from '../../../shared/contracts/capabilities';

/** 音频分离配置（与 step1-material/types.ts 的 AudioConfig 保持一致） */
export interface AudioConfig {
  enabled: boolean;
  /** 'fast': 跳过人声分离，ASR 使用原始音轨（含 BGM）；'quality': 使用 Demucs/MDX-Net 分离人声 */
  separationMode?: 'fast' | 'quality';
  /** quality 模式下可选引擎：'demucs'(重型,高保真) | 'mdx'(轻量,极速) */
  engine?: 'demucs' | 'mdx';
}

export interface ExtractionConfig {
  targetLanguage: string;
  frames: {
    enabled: boolean;
    /** P0 · 2 值枚举：AUTO_ADAPTIVE | UNIFORM_FPS；保留 string 以兼容历史反序列化 */
    mode: SharedFrameStrategy | string;
    /** P0 · 抽帧密度预设（SSOT，framesPerMinute/minFrameInterval/sceneThreshold 的唯一来源）
     *  命名为 frameDensityPreset 避免与 step3 解说密度字段 density 语义冲突
     */
    frameDensityPreset?: SharedFrameDensityPreset;
    sceneThreshold: number;
    fps: number;
    minFrameInterval?: number;
    timePoint?: number;
    /**
     * P2 视觉分析模式（VLM 矩阵策略）
     * - 'auto': 智能自动，根据帧间隔自动选择 2x2/3x3
     * - '2x2': 标准均衡（4帧拼图，省 Token，适合解说/影视/Vlog）
     * - '3x3': 动作捕捉（9帧拼图，适合游戏/运动/快剪）
     * - '1x1': 精细单帧（独立分析，不拼图）
     */
    matrixMode?: 'auto' | '2x2' | '3x3' | '1x1';
    /**
     * @deprecated P0 · step3 解说密度已迁出抽帧配置；保留字段仅兼容旧 JSON
     * 请改用 step3-script 内部的 scriptDensity 配置。
     */
    density?: SharedFrameDensityPreset | string;
  };
  audio: AudioConfig;
  whisper: { enabled: boolean; engine: 'paraformer' | 'faster-whisper'; language?: string; modelSize?: string; hotwords?: string[] };
  faces: {
    enabled: boolean;
    engine: 'insightface' | 'mediapipe';
    /** 🎭 P0.5+ 余弦相似度阈值（可选，默认 0.70）
     * HDBSCAN 聚类后用于合并过拆簇 + 分配噪声点
     * 经验值：0.65 宽松 / 0.70 平衡 / 0.75 严格 / 0.82 极严格 */
    cosineThreshold?: number;
  };
  /**
   * 🎬 P0 · OP/ED 片头片尾裁剪（电视剧/综艺场景，手动指定正片区间；毫秒级）
   *   - defaultTrimStartMs / defaultTrimEndMs = 全局默认裁剪
   *   - perMedia[mediaId] = 单素材精确覆盖（多素材项目每集 OP 不同时使用）
   */
  mediaTrim?: {
    defaultTrimStartMs?: number;
    defaultTrimEndMs?: number;
    perMedia?: Record<string, { trimStartMs?: number; trimEndMs?: number }>;
  };
}

/**
 * P0 · 旧抽帧配置迁移（migrateFramesConfig）
 * 所有历史 4 策略名 → 归一化为 AUTO_ADAPTIVE | UNIFORM_FPS；
 * 缺失 frameDensityPreset 时 → 根据旧策略名猜测档位或统一回落到 standard。
 * 说明：此函数作为 zustand persist.migrate 的核心，同时暴露以便 step1 管线主动调用。
 * @param rawFrames 持久化 JSON 里的 frames 子对象（任意形状）
 * @returns 符合 P0 契约的 ExtractionConfig['frames']
 */
export function migrateFramesConfig(rawFrames: any): ExtractionConfig['frames'] {
  const baseDefaults = {
    enabled: true,
    mode: 'AUTO_ADAPTIVE' as const,
    sceneThreshold: 0.25,
    fps: 2,
    minFrameInterval: 3.5,
    matrixMode: 'auto' as const,
    frameDensityPreset: 'standard' as const,
  } satisfies ExtractionConfig['frames'];
  if (!rawFrames || typeof rawFrames !== 'object') return baseDefaults;

  // 1) 策略归一化：所有历史别名 → 2 值枚举
  const normalizedMode = normalizeFrameStrategy(rawFrames.mode, baseDefaults.mode);

  // 2) 密度预设猜测：缺失时根据旧策略选档，有显式 frameDensityPreset 直接用
  let densityPreset: SharedFrameDensityPreset = baseDefaults.frameDensityPreset;
  const rawPreset = rawFrames.frameDensityPreset ?? rawFrames.density; // 兼容旧 density 字段
  if (typeof rawPreset === 'string' && ['sparse', 'standard', 'dense'].includes(rawPreset)) {
    densityPreset = rawPreset as SharedFrameDensityPreset;
  } else if (rawFrames.mode && typeof rawFrames.mode === 'string') {
    // 无显式档位 → 基于旧策略名做一次合理映射
    const oldMode = rawFrames.mode.trim().toUpperCase();
    if (oldMode === 'UNIFORM' || oldMode === 'UNIFORM_FPS') {
      densityPreset = 'standard';
    } else if (oldMode === 'VLM_OPTIMIZED' || oldMode === 'FAST_KEYFRAME') {
      densityPreset = 'standard';
    } else if (oldMode === 'PRECISE_SINGLE') {
      // PRECISE_SINGLE 已迁出，统一回落到 standard（定点截图走独立 API）
      densityPreset = 'standard';
    }
  }

  return {
    ...baseDefaults,
    enabled: typeof rawFrames.enabled === 'boolean' ? rawFrames.enabled : baseDefaults.enabled,
    mode: normalizedMode,
    frameDensityPreset: densityPreset,
    sceneThreshold: typeof rawFrames.sceneThreshold === 'number' ? rawFrames.sceneThreshold : baseDefaults.sceneThreshold,
    fps: typeof rawFrames.fps === 'number' ? rawFrames.fps : baseDefaults.fps,
    minFrameInterval: typeof rawFrames.minFrameInterval === 'number' ? rawFrames.minFrameInterval : baseDefaults.minFrameInterval,
    timePoint: typeof rawFrames.timePoint === 'number' ? rawFrames.timePoint : undefined,
    matrixMode: rawFrames.matrixMode ?? baseDefaults.matrixMode,
    // @deprecated 保留 density 原样避免老数据反序列化崩溃
    density: typeof rawFrames.density === 'string' ? rawFrames.density : undefined,
  };
}

export interface Step1Store {
  // 步骤1专属数据
  asrLines: AsrLine[];
  frameCount: number;
  audioSeparated: boolean;
  /** 人声分离是否降级到原始音轨（true=分离失败，ASR 使用含 BGM 的原始音轨） */
  vocalsIsFallback: boolean;

  // 抽帧/分析配置（从 uiSlice 迁入）
  extractionConfig: ExtractionConfig;

  // 子步骤进度（步骤1有4个子步骤：frames / audio / whisper / faces）
  // subStepStatuses 已迁移至 usePipelineStore，单一数据源
  subStepProgresses: Record<string, number>;

  // ASR 操作
  setAsrLines: (lines: AsrLine[]) => void;
  /** 字幕显示语言：translated=有译文时优先显示中文，source=始终显示原语言 */
  subtitleLang: 'source' | 'translated';
  setSubtitleLang: (lang: 'source' | 'translated') => void;
  updateAsrLine: (index: number, text: string) => void;
  /** 只改译文（原文不动），用于译文视图下的人工润色 */
  updateAsrLineTranslation: (index: number, text: string) => void;
  /** 删除指定下标的台词行（用户纠错：移除误识别/杂音条目），随 persistProjectSnapshot 落盘 */
  removeAsrLine: (index: number) => void;
  /** 📝 标记指定行的校对状态（人工确认/撤销确认），缺失行静默忽略 */
  setAsrLineProof: (index: number, state: ScriptProofState) => void;
  setFrameCount: (count: number) => void;
  setAudioSeparated: (separated: boolean) => void;
  setVocalsIsFallback: (fallback: boolean) => void;

  // 配置操作
  updateExtractionConfig: (config: Partial<ExtractionConfig>) => void;

  // 子步骤进度操作
  // setSubStepStatus / setAllSubStepsCompleted 已迁移至 usePipelineStore
  setSubStepProgress: (key: string, progress: number) => void;

  /** 重置运行时数据 + 配置复位为默认值（配置随后由项目 metadata 覆盖，DB 为真相源） */
  reset: () => void;
}

export const DEFAULT_EXTRACTION_CONFIG: ExtractionConfig = {
  targetLanguage: 'zh-CN',
  frames: {
    enabled: true,
    mode: 'AUTO_ADAPTIVE', // P0 · 新枚举默认
    frameDensityPreset: 'standard', // P0 · 默认标准档
    sceneThreshold: 0.25,
    fps: 2,
    minFrameInterval: 3.5,
    matrixMode: 'auto',
  },
  audio: { enabled: true, separationMode: 'quality', engine: 'mdx' },
  // 🔧 默认中文走 Paraformer（本地预置，又快又稳），显式指定 language='zh'
  //   旧默认 engine='auto' 会让 Python 端用 faster-whisper 预检测语言，
  //   对电视剧片头(音乐/静音)易误判 → 误走 faster-whisper large-v3，CPU 上极慢导致超时。
  //   SenseVoice 已删除（2026-09-14），中文引擎统一为 paraformer，韩语等外文走 faster-whisper。
  whisper: { enabled: true, engine: 'paraformer', language: 'zh', modelSize: 'large-v3' },
  faces: { enabled: true, engine: 'insightface' },
};

/** persist 部分白名单：只持久化配置，不持久化运行时数据/进度 */
const PERSIST_PARTIAL = (state: Step1Store) => ({
  extractionConfig: state.extractionConfig,
});

/**
 * P0 · zustand persist 版本号 + 迁移钩子
 * - version 0: 旧数据（4 枚举）；version 1: 新 2 枚举 + frameDensityPreset
 * - version 2: whisper 默认引擎收拢为 SenseVoice + language='zh'（中文电视剧稳定识别）
 * - version 3: whisper 增加 modelSize='large-v3'（faster-whisper 模型大小去硬编码，可配置）
 * - version 4: 移除 whisper 的 'auto' 引擎，改为显式二选一（中文 SenseVoice / 英文 Faster-Whisper）
 * - version 5: SenseVoice 已删除（2026-09-14），中文引擎改为 Paraformer；历史 sensevoice 值归一为 paraformer
 * migrate：处理 0→5（策略归一化 + 密度档 + whisper 迁移 + whisper 模型大小 + 去 auto + 去 sensevoice）
 */
const PERSIST_VERSION = 5;

export const useStep1Store = create<Step1Store>()(
  persist(
    (set) => ({
      asrLines: [],
      frameCount: 0,
      audioSeparated: false,
      vocalsIsFallback: false,

      extractionConfig: DEFAULT_EXTRACTION_CONFIG,

      subStepProgresses: { frames: 0, audio: 0, whisper: 0, faces: 0 },

      setAsrLines: (lines) => set({ asrLines: lines }),
      subtitleLang: 'translated',
      setSubtitleLang: (lang) => set({ subtitleLang: lang }),
      // 人工改词后自动回落「待校对」：已确认状态必须对当前文本负责，改过即失效
      updateAsrLine: (index, text) =>
        set((s) => {
          const lines = [...s.asrLines];
          /** 原文被改动后旧译文失效，一并清掉，避免显示与原文不对应；
           *  首次改字时记录原始识别文本，供「还原为原始识别文本」使用 */
          if (lines[index]) {
            lines[index] = {
              ...lines[index],
              originalText: lines[index].originalText ?? lines[index].text,
              text,
              translatedText: undefined,
              proofState: 'pending',
            };
          }
          return { asrLines: lines };
        }),
      updateAsrLineTranslation: (index, text) =>
        set((s) => {
          const lines = [...s.asrLines];
          if (lines[index]) lines[index] = { ...lines[index], translatedText: text };
          return { asrLines: lines };
        }),
      removeAsrLine: (index) =>
        set((s) => {
          const lines = [...s.asrLines];
          if (index >= 0 && index < lines.length) lines.splice(index, 1);
          return { asrLines: lines };
        }),
      setAsrLineProof: (index, state) =>
        set((s) => {
          const lines = [...s.asrLines];
          if (lines[index]) lines[index] = { ...lines[index], proofState: state };
          return { asrLines: lines };
        }),
      setFrameCount: (count) => set({ frameCount: count }),
      setAudioSeparated: (separated) => set({ audioSeparated: separated }),
      setVocalsIsFallback: (fallback) => set({ vocalsIsFallback: fallback }),

      updateExtractionConfig: (config) =>
        set((s) => ({
          extractionConfig: { ...s.extractionConfig, ...config } as ExtractionConfig,
        })),

      setSubStepProgress: (key, progress) =>
        set((s) => ({
          subStepProgresses: { ...s.subStepProgresses, [key]: progress },
        })),

      reset: () => set({
        asrLines: [],
        frameCount: 0,
        audioSeparated: false,
        vocalsIsFallback: false,
        subStepProgresses: { frames: 0, audio: 0, whisper: 0, faces: 0 },
        // 🔧 修复跨项目泄漏：extractionConfig（含 ASR 识别语言/引擎）此前随 persist 全局共享、
        //   reset 时被刻意保留，导致上一项目选的「识别语言」（如韩语）被新项目沿用，
        //   中文剧集被强制按韩语转写。现在随 reset 复位为默认值，
        //   随后由 useEditorHydration 用本项目 metadata.extractionConfig 覆盖（DB 为唯一真相源）。
        extractionConfig: DEFAULT_EXTRACTION_CONFIG,
      }),
    }),
    {
      name: 'zentect-step1-store',
      version: PERSIST_VERSION,
      // 只持久化配置部分，避免运行时数据污染
      partialize: PERSIST_PARTIAL,
      // P0 · 历史数据迁移：旧策略归一化 + frameDensityPreset 补齐 + whisper 引擎收拢
      migrate: (persistedState: any, version: number) => {
        if (persistedState && typeof persistedState === 'object') {
          const extractionConfig = (persistedState as any).extractionConfig;
          if (extractionConfig) {
            // version < 1：旧 4 策略 → 2 策略 + 密度档
            if (version < 1 && extractionConfig.frames) {
              extractionConfig.frames = migrateFramesConfig(extractionConfig.frames);
            }
            // version < 2：旧 whisper 配置（engine:'auto' 或缺失 language）→ 默认中文走 Paraformer
            // 关键：persist 持久化会让旧 localStorage 覆盖新默认值，必须在此强制收拢，
            //      否则用户"改了默认值"也会被本地旧 {engine:'auto'} 顶掉。
            if (version < 2) {
              const w = extractionConfig.whisper;
              extractionConfig.whisper =
                w && typeof w === 'object'
                  ? { ...w, engine: 'paraformer', language: 'zh' }
                  : { enabled: true, engine: 'paraformer', language: 'zh' };
            }
            // version < 3：whisper 补齐 modelSize（faster-whisper 模型大小去硬编码）
            // 兼容旧持久化数据：缺失时补默认 large-v3，避免 undefined 被透传导致 Python 端用默认值
            if (version < 3) {
              const w = extractionConfig.whisper;
              if (w && typeof w === 'object') {
                if (!w.modelSize) w.modelSize = 'large-v3';
              }
            }
            // version < 4：移除 whisper 的 'auto' 引擎 —— 旧数据 engine='auto' 归一为中文 Paraformer
            // 去自动：ASR 引擎二选一，不再按语言自动检测；旧 auto 历史数据默认走中文最稳妥
            if (version < 4) {
              const w = extractionConfig.whisper;
              if (w && typeof w === 'object' && w.engine === 'auto') {
                extractionConfig.whisper = { ...w, engine: 'paraformer', language: 'zh' };
              }
            }
            // version < 5：SenseVoice 已删除（2026-09-14）——历史 sensevoice 值归一为 paraformer
            if (version < 5) {
              const w = extractionConfig.whisper;
              if (w && typeof w === 'object' && w.engine === 'sensevoice') {
                extractionConfig.whisper = { ...w, engine: 'paraformer' };
              }
            }
          }
        }
        return persistedState;
      },
    }
  )
);
