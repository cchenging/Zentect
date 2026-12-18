/**
 * useStep3Store — 步骤3「解说文案」局部 Store
 *
 * 融合方案参数：枚举按钮组 + 连续值协同，替代旧版 R/S/T/P 滑块
 */

import { create } from 'zustand';
import type {
  AudioStrategy,
  OriginalAudioParagraph,
  ScriptParagraph,
  ScriptProofState,
  PipelineParams,
} from '../../../shared/types/entities/editor';
import { DENSITY_RATIO_BY_AUDIO_STRATEGY } from '../../../shared/types/entities/editor';
// 🎙️ 配音分段纯函数（segmentIndex 分配唯一实现，主进程/前端同源）
import { assignTtsSegmentIndexes } from '../../../shared/utils/scriptWorkbench';
// 🎭 风格包（人格 × 浓度）：契约层单源，缺省即默认包，持久化随项目 metadata
import { DEFAULT_STYLE_PACK, type StylePack } from '../../../shared/types/entities/stylePack';

export type { PipelineParams } from '../../../shared/types/entities/editor';
export type { StylePack } from '../../../shared/types/entities/stylePack';

/**
 * 默认基准语速（字/秒）：新工程首屏默认值（原「爆款爽感」预设档的语速 5.2），
 * 用户可在步骤3「高级设置 → 基准语速」直接调整。
 */
export const DEFAULT_SPEECH_RATE = 5.2;

/**
 * 默认参数：爆款短视频导向（智能保留原声/解说占比70%/长短交替/高燃基调/强钩子）。
 * SSOT 红线：① audioStrategy 三档与 narrationRatio 数值绑定同源（smart_keep ⇔ 0.80）；
 * ② 默认离散参数（第三人称 / epic / 0.8）即步骤3 首屏控件的展示值，后端读取的也正是这三项，
 *    不得再引入「展示用聚合档」，否则会重现「界面显示一档、后端按另一档运行」的分裂态。
 * ③ vibePreset 仅为旧工程兼容保留（后端零消费、UI 已无入口），新建/改动一律直接写离散参数。
 */
export const DEFAULT_PIPELINE_PARAMS: PipelineParams = {
  narrativePerspective: 'third',
  audioStrategy: 'smart_keep',
  vibePreset: 'viral',
  narrationRatio: 0.8,
  rhythmMode: 'mixed',
  /** 默认体裁：电视剧（短剧/剧集为主场景）；电影/科普/纪录片由用户直选覆盖 */
  contentKind: 'series',
  emotionTone: 'epic',
  hookIntensity: 0.8,
  targetNarrationDurationSec: 0,
  // 🎯 目标成片篇幅：0 = 自动（沿用视频总长推导），预设档 180/600/1200 由前端三选一驱动
  targetDurationSec: 0,
};

/**
 * 章粒度流式元数据：当前推演到第几章 / 共几章（§五 5.3-C 前端"正在推演第k/N章"进度显示）。
 * null 表示尚未收到任何流式推送（生成未开始）。
 */
export interface Step3StreamMeta {
  /** 当前已推演到的章序号（1 起） */
  chapterIndex: number;
  /** 本次生成总章数 */
  totalChapters: number;
}

export interface Step3Store {
  scriptParagraphs: ScriptParagraph[];
  scriptStyle: string;
  speechRate: number;
  pipelineParams: PipelineParams;
  /** 🎭 风格包（人格 × 浓度）：与 scriptStyle 正交，只管语体，不改叙事结构 */
  stylePack: StylePack;
  /** 章粒度流式元数据：驱动"正在推演第k/N章"与骨架卡旁的章节进度条 */
  streamMeta: Step3StreamMeta | null;

  setScriptParagraphs: (paragraphs: ScriptParagraph[]) => void;
  /** 章粒度流式增量追加（§五 5.3-B）：仅用于即时渲染，落库仍以全量 Pipeline Result 覆写收敛 */
  appendParagraphs: (paragraphs: ScriptParagraph[]) => void;
  /** 更新章粒度流式元数据（生成开始/每章推送时写入，生成结束或重置时置 null） */
  setStreamMeta: (meta: Step3StreamMeta | null) => void;
  updateScriptParagraph: (id: string, text: string) => void;
  /** 🎙️ 原声段台词行回写：编辑/删除/新增 ASR 台词后同步 transcript 与逐行时间戳（导出字幕依据） */
  updateOriginalAudioLines: (
    id: string,
    lines: Array<{ text: string; startMs: number; endMs: number }>,
  ) => void;
  /** 📝 标记段落校对状态（人工确认/撤销确认） */
  setParagraphProof: (id: string, state: ScriptProofState) => void;
  /** ✅ 标记步骤5 匹配结果已确认（true=确认 / false=撤销确认） */
  setMatchConfirmed: (id: string, confirmed: boolean) => void;
  /** 🎙️ 拖拽插入原声段（atIndex 越界自动钳制到 0~length） */
  insertOriginalAudio: (paragraph: OriginalAudioParagraph, atIndex: number) => void;
  /** 🗑️ 删除指定段落（原声段落删除、误插入回退共用） */
  removeScriptParagraph: (id: string) => void;
  /** 🔁 按当前顺序重算全部解说段的配音分段号（segmentIndex） */
  reassignTtsSegments: () => void;
  setScriptStyle: (style: string) => void;
  setSpeechRate: (rate: number) => void;
  setPipelineParams: (params: PipelineParams) => void;
  setStylePack: (pack: StylePack) => void;

  reset: () => void;
}

export const useStep3Store = create<Step3Store>()((set) => ({
  scriptParagraphs: [],
  scriptStyle: '爆款短视频',
  speechRate: DEFAULT_SPEECH_RATE,
  pipelineParams: { ...DEFAULT_PIPELINE_PARAMS },
  stylePack: { ...DEFAULT_STYLE_PACK },
  streamMeta: null,

  setScriptParagraphs: (paragraphs) => set({ scriptParagraphs: paragraphs }),
  /**
   * 章粒度流式增量追加：按段落唯一特征（shotId + text）去重，跳过已追加项，
   * 与 usePipelineExecutor 的 idMap 局部防重双保险，杜绝"上一轮 18 章 + 新一轮第 1 章"翻倍膨胀
   */
  appendParagraphs: (paragraphs) =>
    set((s) => {
      if (!Array.isArray(paragraphs) || paragraphs.length === 0) return s;
      // 判别联合收窄：表述去重特征统一用段落主键 id（出生处全局唯一），原声段亦以其 id 标识
      const keyOf = (p: ScriptParagraph) =>
        `${p.id}|${p.type}:${p.type === 'narration' ? p.text : ''}`;
      const existing = new Set(s.scriptParagraphs.map(keyOf));
      const fresh = paragraphs.filter((p) => !existing.has(keyOf(p)));
      if (fresh.length === 0) return s;
      return { scriptParagraphs: [...s.scriptParagraphs, ...fresh] };
    }),
  // 章粒度流式元数据：每章推送时覆盖写入最新章序号（生成结束或重置时由调用方置 null 复位）
  setStreamMeta: (meta) => set({ streamMeta: meta }),
  // 行内编辑只允许写解说旁白段（narration）的 text；原声段台词以 audioSource.transcript
  // 承载且来自 ASR 真实源，判别联合编译期即拒绝向联合整体误写 text
  updateScriptParagraph: (id, text) =>
    set((s) => ({
      scriptParagraphs: s.scriptParagraphs.map((p) =>
        // 人工改词后自动回落「待校对」：已确认状态必须对当前文本负责，改过即失效
        p.id === id && p.type === 'narration' ? { ...p, text, proofState: 'pending' } : p
      ),
    })),

  // 原声段台词行回写：逐行改/删/加后，transcript 与 asrSubLines 同步更新，
  // 保证导出/字幕与时间线上的 ASR 台词是同一份事实
  updateOriginalAudioLines: (id, lines) =>
    set((s) => ({
      scriptParagraphs: s.scriptParagraphs.map((p) =>
        p.id === id && p.type === 'original_audio'
          ? {
              ...p,
              audioSource: {
                ...p.audioSource,
                asrSubLines: lines,
                transcript: lines.map((l) => l.text).join(' '),
              },
            }
          : p
      ),
    })),
  setParagraphProof: (id, state) =>
    set((s) => ({
      scriptParagraphs: s.scriptParagraphs.map((p) =>
        p.id === id ? { ...p, proofState: state } : p
      ),
    })),
  setMatchConfirmed: (id, confirmed) =>
    set((s) => ({
      scriptParagraphs: s.scriptParagraphs.map((p) =>
        p.id === id ? { ...p, matchConfirmed: confirmed } : p
      ),
    })),
  insertOriginalAudio: (paragraph, atIndex) =>
    set((s) => {
      const list = [...s.scriptParagraphs];
      // 越界钳制：atIndex 允许 -1/100 等外部输入，一律收敛到合法插入点
      const index = Math.max(0, Math.min(Number.isFinite(atIndex) ? atIndex : list.length, list.length));
      list.splice(index, 0, paragraph);
      return { scriptParagraphs: list };
    }),
  removeScriptParagraph: (id) =>
    set((s) => ({
      scriptParagraphs: s.scriptParagraphs.filter((p) => p.id !== id),
    })),
  reassignTtsSegments: () =>
    set((s) => ({
      scriptParagraphs: assignTtsSegmentIndexes(s.scriptParagraphs),
    })),
  setScriptStyle: (style) => set({ scriptStyle: style }),
  // 🎭 风格包写入：归一化交给调用方（hydrate 走 normalizeStylePack，UI 只传合法值）
  setStylePack: (pack) => set({ stylePack: pack }),
  // 语速（字/秒）写入，与 Step3Store 接口一致；缺失时由调用方提供 Number 兜底
  setSpeechRate: (rate) => set({ speechRate: rate }),
  /**
   * SSOT 兼容迁移：audioStrategy 缺失（legacy 老工程无此字段）时回填默认档 smart_keep，
   * 并强制将 narrationRatio 同步为契约层映射表镜像值（智能保留⇔0.80 / 纯解说⇔0.85 / 原声主打⇔0.35）。
   * 根治"档位按钮显示解说80%、右上角徽标显示85%"的数据分叉：audioStrategy 存在时同样锁定镜像，
   * 保证展示徽标、前端预估看板与主进程 DR 折减三处口径永不发散。
   */
  setPipelineParams: (params) => {
    // 类型收窄：DEFAULT_PIPELINE_PARAMS.audioStrategy 在 PipelineParams 中为可选字段，
    // TS 无法据此推断非空索引，此处显式回退 smart_keep 保证 DENSITY_RATIO_BY_AUDIO_STRATEGY 索引安全
    const audioStrategy: AudioStrategy = params.audioStrategy ?? DEFAULT_PIPELINE_PARAMS.audioStrategy ?? 'smart_keep';
    return set({
      pipelineParams: {
        ...params,
        audioStrategy,
        narrationRatio: DENSITY_RATIO_BY_AUDIO_STRATEGY[audioStrategy],
      },
    });
  },

  reset: () => set({
    scriptParagraphs: [],
    scriptStyle: '爆款短视频',
    speechRate: DEFAULT_SPEECH_RATE,
    pipelineParams: { ...DEFAULT_PIPELINE_PARAMS },
    stylePack: { ...DEFAULT_STYLE_PACK },
    streamMeta: null,
  }),
}));
