/**
 * Zentect 实体类型定义
 * 替换 storeTypes.ts 中所有 any[] 的使用
 */

/** 步骤状态 */
export type StepStatus = 'idle' | 'running' | 'completed' | 'failed';
/** 水线状态 */
export type HydrationStatus = 'IDLE' | 'LOADING' | 'READY' | 'ERROR';

/**
 * 📝 校对状态（步骤1 台词 / 步骤3 解说段共用）：
 * - pending = 待校对（人工改过内容、尚未确认）
 * - confirmed = 已确认（人工校对完毕，可进入下游）
 * 缺省（undefined）= 尚未进入校对流程（老工程 / 未编辑过），不得默认视为 pending。
 */
export type ScriptProofState = 'pending' | 'confirmed';

/** ASR 词级时间戳（毫秒） */
export interface AsrWord {
  startMs: number;
  endMs: number;
  text: string;
}

/** ASR 台词行 */
export interface AsrLine {
  /** 稳定行 id：由步骤1 产出或前端补发时写入，供原声段回溯源 ASR 行（sourceAsrLineIds） */
  id?: string;
  /** 识别置信度 0~1（ASR 引擎给出时透传；缺失 = 引擎未提供） */
  confidence?: number;
  /** 校对状态：用户编辑台词后置 pending，人工确认后置 confirmed；缺失 = 未进入校对流程 */
  proofState?: ScriptProofState;
  /** @deprecated 请使用 startMs */
  start: string;
  /** 起始时间（毫秒），唯一真实源 */
  startMs: number;
  text: string;
  originalText?: string;
  /** 译文（原声台词一键翻译写入）：默认覆盖显示，正文仍保留原语言 text */
  translatedText?: string;
  /** @deprecated 请使用 endMs */
  end?: string;
  /** 结束时间（毫秒），唯一真实源 */
  endMs: number;
  /** 词级时间戳（毫秒）：字幕按词切条、词级对齐用；缺失 = 引擎未提供 */
  words?: AsrWord[];
  /** 步骤1 ③ 句尾静音气口时长（毫秒）：本句结尾到下一句开头的静音间隙，末句为 0。
   *  供步骤5 gap_padding(补丁7)/beat_snap(补丁2) 卡做句尾磁吸。 */
  silenceGapMs?: number;
  /** 🎵 B1′ 音频门控：该行疑似歌曲歌词/音乐段落（bgm 占比高且人声能量显著低于全片中位），
   *  前端弱化提示；未跑门控（极速模式无分离产物）时为 undefined。 */
  suspectedMusic?: boolean;
  /** 🎵 音乐占比 = bgmRms/(vocalsRms+bgmRms)，保留 2 位小数；未跑门控时为 undefined */
  musicShare?: number;
  /** 🎤 用户手动标记为歌词：不参与步骤3 文案编写、步骤4 配音与步骤5 匹配参考 */
  isLyric?: boolean;
  editing: boolean;
}

/** VLM 帧描述 */
export interface VlmFrame {
  url: string; description: string; editing: boolean; confirmed: boolean;
  /** 该帧在视频中的绝对时间（毫秒），来自 VisionExtractStrategy FrameDetail，供步骤5 按时间轴聚合到切片 */
  timeMs?: number;
  /** 该帧绝对时间的可读格式，如 "00:12.15" */
  timeStr?: string;
  /** 💬 该帧时间区间内匹配到的 ASR 台词（顶层冗余，来自 VisionExtractStrategy，供 step2 UI 直接展示） */
  asrText?: string;
  /** 🎬 P0（2026-09-30）：帧内容 hash（md5 of 帧图像），与 vlm_frame_cache.frame_hash 同源。
   *  步骤5 按时间窗聚合时，把涵盖帧的 hash 挂到所属镜头的 VideoChunk.frameHashes（帧→镜头归属链）。 */
  frameHash?: string;
  /** 🎭 P0 意境维度：该帧的情绪标签（如：紧张/平静/温馨），来自 FrameDetail.emotion（VLM 结构化输出 emotionalState），供步骤5 做"文案↔画面"情绪匹配 */
  emotion?: string;
  /** 🎬 该帧的镜头景别（如：特写/中景/全景），来自 FrameDetail.downstream.shotType，供步骤5 意境/衔接匹配 */
  shotType?: string;
  /** P0-3：下游瘦身上下文，供 step3 消费 */
  downstream?: {
    action: string;
    emotion: string;
    keywords: string[];
    /** 🎬 镜头景别（特写/中景/全景等），VLM 结构化输出 */
    shotType?: string;
    /** 🎥 运镜方式（固定/推/拉/摇/移），VLM 结构化输出 */
    cameraMovement?: string;
    /** ⚡ 剧情张力/看点，供 step3 提炼解说钩子 */
    dramaticConflict?: string;
    /** 👤 画面核心主体（优先使用已知角色真实姓名） */
    subject?: string;
    /** 👥 多人物主焦点：画面中核心叙事人物（优先角色名，如"张三"） */
    primarySubject?: string;
    /** 👥 多人物陪体列表：辅助/次要人物（如 ["李四"]），背景路人不入此列 */
    secondarySubjects?: string[];
    /** 🤝 人物间交互动作：谁对谁做了什么（15字内动词主导，如"张三举枪质问角落里的李四"） */
    interaction?: string;
    /** 🎬 多人物场景分类：单人/双人对峙/过肩镜头/群戏/主角+背景人群 */
    shotStyle?: string;
    /** 🎭 该帧出现的角色名集合（primary + secondary + 可辨识路人），供 step3/step5 角色组合过滤 */
    characters?: string[];
    /** 💬 该帧时间区间内匹配到的 ASR 台词，供 step3 直接消费无需重新匹配 */
    asrText?: string;
  };
  /**
   * 🎭 P0.5 帧级锚定：该帧已检测到的人物名称列表
   * 来源：VisionExtractStrategy 的 effectiveFrameRoles[i]
   * 供下游 step3/step4 消费，未启用帧级锚定时为 undefined
   */
  characters?: string[];
}

/**
 * 公共基座：解说旁白段 / 原声穿插段共享的时间轴与语义元数据。
 * 判别联合（Discriminated Union）：下游一律以 `p.type === 'narration'` 完成类型收窄，
 * 编译期杜绝「原声段误读 text」「解说段缺时间轴」两类静默错误。
 */
export interface BaseScriptParagraph {
  id: string;
  shotId?: string;
  /** 判别字段：AI 旁白 vs 原片原声；下游按 p.type 收窄的唯一依据 */
  type: 'narration' | 'original_audio';
  /** 该段落/原声在正片中的基准时间戳（源绝对起点，ms）；步骤4 试听定位、步骤5 时间锚定、前端渲染共用 */
  startMs: number;
  /** 刚性占有时长（毫秒）；与 startMs 同为契约硬约束，经 Normalizer 工厂保证入库非空 */
  durationMs: number;
  /** 情绪标签；步骤4 音色/停顿选择、步骤5 情绪维度匹配共用 */
  emotion?: string;
  /**
   * ⏱️ 秒级时长遗留兼容字段（≈ durationMs/1000，历史 TTS/字幕链路仍按秒读取）
   * @deprecated 新代码一律以 durationMs 为准；兼容期结束随 keepOriginalAudio 一并移除
   */
  duration?: number;
  /**
   * 🎙️ 配音分段序号（0 基，仅 narration 段有效）：
   * 步骤4 TTS 按「段」合成，本字段标记该解说段归属第几个配音段（当前每 3 段一组，见 scriptWorkbench）。
   * 缺失 = 未分配（老工程 / 尚未重算），由 reassignTtsSegments 统一补齐。
   */
  segmentIndex?: number;
  /**
   * ✅ 步骤5 匹配确认：true = 用户已确认本段匹配结果（不再触发重匹配提示）；
   * 缺失 / false = 未确认。
   */
  matchConfirmed?: boolean;
  /** 📝 校对状态：用户修改解说词后置 pending，人工确认后置 confirmed；缺失 = 未进入校对流程 */
  proofState?: ScriptProofState;
  /**
   * 🔁 兼容迁移期遗留标记（@deprecated，保留一个版本周期）：判别联合落地前旧数据的原声布尔标记。
   * 读取端临时以 `type ?? keepOriginalAudio` 回退判定；所有持久化入口已经
   * normalizeScriptParagraph（§4.1 Normalizer 工厂）统一净化补齐 type，期满整体删除本字段。
   */
  keepOriginalAudio?: boolean;
}

/** 解说旁白段：正文 text 必填（编译期即杜绝空引用风险，取代散落的 `p.text || ""` 运行时兜底链） */
export interface NarrationParagraph extends BaseScriptParagraph {
  type: 'narration';
  /** 解说词正文（严格 ≤ maxSentenceChars 上限，由爆破器二次兜底） */
  text: string;
  /** UI 行内编辑态 */
  editing?: boolean;
  /** 计费/缓存用规范化文本 */
  cleanText?: string;
  /**
   * 🎯 P3 画面意图：本段解说词"应配什么画面"的画面语言描述（主体/动作/场景/景别/氛围），
   * 步骤5 以此为匹配查询依据，与切片描述做文本↔文本语义匹配
   */
  visualIntent?: string;
  /**
   * 🎭 P1 角色组合匹配：本段解说词所对应的视频片段中出现的人物名集合。
   * 来源：步骤2 VLM 角色锚定（downstream.characters），经步骤3 按 chunk 透传、前端持久化到本字段。
   * 步骤5 以此为 Query 端角色名单，与切片（Chunk 端）角色集合做契合度匹配（软加成，未命中不惩罚）。
   * 用户手动修改本段解说后，前端更新此字段，步骤5 重新匹配即可实时感知。
   */
  characters?: string[];
  /**
   * 🎬 决策 #6（ADR-003）：抽象文案路由标记。True 表示本段解说词为"岁月流转/时光荏苒"类
   * 无具体画面语义的抽象旁白，步骤5 匹配时以景别先验（空镜 > 近/特写 > 中景）替代 CLIP 文本语义，
   * 并跳过关键词 boost 与情绪路由加权（避免情绪双计）。缺省 false = 常规语义匹配。
   */
  isAbstractNarration?: boolean;
  /**
   * 🎬 决策 #2 契约化（ADR-003）：显式闪回/回忆标记。True 时步骤5 豁免时间锚定惩罚
   * （画面本为异时序内容），优先级高于求解器内部的时间豁免关键词猜测。缺省 false = 常规时间惩罚。
   */
  isFlashback?: boolean;
  /**
   * 🎯 匹配单位：本段所属「完整句」的稳定 id（sentence 档由步骤3 断句器写入，见 breakLongParagraphs）。
   * 步骤5 查询端按它把同一完整句的全部碎片折叠成**一条**匹配 query（一个完整句 = 一个匹配单位），
   * 匹配结果再按同一 id 回填到该完整句覆盖的全部碎片/子句（沿用既有 `{母句id}_sub_{n}` id 映射）。
   * 缺省（legacy 档 / 老工程）= 本段自身即一个匹配单位，行为与现状一致。
   */
  matchUnitId?: string;
  /**
   * ⏱️ 配音时长预估（毫秒）：步骤3 按「可读字数 ÷ (语速 × 0.85)」算出，仅供
   * ① 步骤4 校验真实配音偏差、② 步骤5 在配音缺失时回退时间槽。
   * ⚠️ 与 durationMs（画面时间槽，10~17s 量级）是两个不同的量，禁止互相替代。
   */
  ttsEstDurationMs?: number;
}

/** 原声穿插段：播放以原片切片硬绑定为准，正文概念由 audioSource.transcript 承载（不参与 TTS 合成） */
export interface OriginalAudioParagraph extends BaseScriptParagraph {
  type: 'original_audio';
  /**
   * 必填结构体：步骤4 据此在最外层跳过 TTS 请求，步骤5 据此 100% 硬绑定画面切片，
   * 导出层据此对 BGM 做 -12dB 自动闪避（ducking）。历史数据缺失时由 Normalizer 按源时间窗 fallback 重建。
   */
  audioSource: {
    /** 原片 ASR 真实绝对起始时间戳（ms） */
    sourceStartMs: number;
    /** 原片 ASR 真实绝对结束时间戳（ms） */
    sourceEndMs: number;
    /** 说话人姓名（如 "高启强"；历史数据缺失时由 Normalizer 标注占位） */
    speaker: string;
    /** 原声台词文本（替代旧原声段的 text 字段语义） */
    transcript: string;
    /** 原声窗内逐行 ASR 台词（各自携带起止时间，源坐标 ms）：导出层据此按行拆字幕条，
     *  让字幕随人声出现/消失，而不是一条字幕撑满整个原声窗。
     *  缺失（老工程）= 导出退回单条字幕（transcript 整段显示）。 */
    asrSubLines?: Array<{ text: string; startMs: number; endMs: number }>;
    /** 导出时是否自动压低 BGM（-12dB ducking，突出台词） */
    duckingBgm: boolean;
    /** 🔗 来源 ASR 行 id 列表：该原声段由哪几条 ASR 台词拖入生成（步骤3 双列工作台）；
     *  缺失 = 非拖拽生成（AI 规划或老工程），回溯时按 sourceStartMs/sourceEndMs 时间窗反查。 */
    sourceAsrLineIds?: string[];
  };
}

/** 步骤3 对外产出契约：调用方必须以 type 收窄处理，禁止直接访问联合独有字段 */
export type ScriptParagraph = NarrationParagraph | OriginalAudioParagraph;

/** 🎚️ 原声策略三档取值元组（SSOT 单源：主进程密度折减系数映射与前端三选一按钮共用本联合，禁止在别处复写字面量） */
export const AUDIO_STRATEGY_VALUES = ['smart_keep', 'pure_narration', 'original_focus'] as const;
/** 原声策略三档联合类型别名 */
export type AudioStrategy = (typeof AUDIO_STRATEGY_VALUES)[number];

/**
 * SSOT 红线：三档原声策略 ⇔ 解说密度折减系数 DensityRatio 的唯一映射表
 * （定律一 N_total = ⌊T_target × v × DR × α⌋ 中 DR 的唯一来源，主进程 ScriptGenStrategy 与前端档位切换共用本表）。
 * 表内数值同时是前端切档时同步写回 narrationRatio 的同源值（smart_keep ⇔ 0.80 / pure_narration ⇔ 0.85 /
 * original_focus ⇔ 0.35），保证 legacy narrationRatio 口径与策略口径永不发散；修改任一档系数只动这里。
 */
export const DENSITY_RATIO_BY_AUDIO_STRATEGY: Record<AudioStrategy, number> = {
  smart_keep: 0.80,
  pure_narration: 0.85,
  original_focus: 0.35,
};

/**
 * 🎙️ 原声段落占比硬上限（SSOT 单源：主进程超限硬修正 + 前端页面说明共用，禁止在别处复写数值）。
 * 与 DENSITY_RATIO_BY_AUDIO_STRATEGY 是两个不同口径：
 * - 配比表 = 写作目标（"打算写多少解说"，决定字数预算）；
 * - 本上限 = 红线（"最多允许多少原声"，段数与时长双口径），超出部分由步骤3 引擎改写为解说。
 * 运行期可用环境变量 ZENTECT_ORIGINAL_RATIO_MAX（0~1）覆盖。
 */
export const ORIGINAL_AUDIO_RATIO_MAX = 0.20;

/** 🎨 风格氛围五档取值元组（前端预设联动载体的合法取值：仅持久化与回显，主进程不单独解析） */
export const VIBE_PRESET_VALUES = ['viral', 'deep_suspense', 'sharp_roast', 'immersive_first', 'documentary'] as const;
/** 风格氛围五档联合类型别名 */
export type VibePreset = (typeof VIBE_PRESET_VALUES)[number];

/** 🗣️ 解说人称三档取值元组（SSOT 单源：前端三选一按钮顺序与调性预设联动写入均用本联合，禁止在别处复写字面量） */
export const NARRATIVE_PERSPECTIVE_VALUES = ['third', 'first', 'second'] as const;
/** 解说人称三档联合类型别名 */
export type NarrativePerspective = (typeof NARRATIVE_PERSPECTIVE_VALUES)[number];

/**
 * 🎞️ 内容体裁四档（用户直选，不做静默自动判定）：
 * movie=电影 / series=电视剧（含短剧、动漫单集） / science=科普 / documentary=纪录片。
 * 决定解说结构、结尾策略、事实边界、人名策略与原声引用策略，由步骤3 的 narrationProfile 派生具体规则。
 */
export const CONTENT_KIND_VALUES = ['movie', 'series', 'science', 'documentary'] as const;
/** 内容体裁四档联合类型别名 */
export type ContentKind = (typeof CONTENT_KIND_VALUES)[number];

/**
 * 解说文案生成参数（融合方案：枚举按钮组 + 连续值协同）
 * 替代旧版 R/S/T/P 滑块，改为专业解说维度的枚举参数
 */
export interface PipelineParams {
  /** 叙事视角：third=第三人称上帝视角 / first=第一人称沉浸 / second=第二人称吐槽互动 */
  narrativePerspective: 'third' | 'first' | 'second';
  /**
   * 解说占比 0~1（0=无解说全原声 / 1=全解说不留原声，可自由取值）
   * 与保留原声互斥一体：保留原声比例 = 1 - narrationRatio，二者合并为一个滑杆，不再分两个参数相乘。
   * 派生规则（SSOT，与 ScriptGenStrategy/Service/前端一致）：
   * - 字数填充系数 densityFillRate = narrationRatio（解说占时间轴的比例，即"解说密度"）
   * - 允许标记原声段落 allowOriginalMark = narrationRatio < 1（留了原声空间才允许标记）
   */
  narrationRatio: number;
  /**
   * 🎚️ 原声策略三档预设（SSOT 红线：唯一映射解说密度折减系数 DensityRatio，
   * 与 ScriptGenStrategy 预算定律 N_total = ⌊T_target × v × DR × α⌋ 同口径）：
   * - smart_keep=智能保留（DR=0.80）/ pure_narration=纯解说（DR=0.85）/ original_focus=原声主打（DR=0.35）
   * ⛔ 与 narrationRatio 滑杆互斥并存：前端 UI 三选一按钮驱动，选中即同步写回 narrationRatio 整体提交；
   * legacy 兼容：老工程无此字段时，主进程退化为直接采用 narrationRatio（与旧口径一致）。
   */
  audioStrategy?: AudioStrategy;
  /**
   * 🎨 风格氛围预设五档（仅前端预设联动载体）：viral=爆款爽感 / deep_suspense=深度悬疑 /
   * sharp_roast=犀利吐槽 / immersive_first=第一人称沉浸 / documentary=纪录片质感。
   * 切换时由前端一次性同步写回叙事视角/情绪基调/钩子强度等离散参数并整体 setPipelineParams 提交；
   * 主进程不单独解析本字段，仅为持久化与回显保留。
   */
  vibePreset?: VibePreset;
  /** 节奏模式：short_fast=短句快切 / mixed=长短交替 / slow_soothing=长句舒缓 */
  rhythmMode: 'short_fast' | 'mixed' | 'slow_soothing';
  /** 🎞️ 内容体裁（用户直选）：movie=电影 / series=电视剧 / science=科普 / documentary=纪录片；
   *  缺省按 series 处理。决定结构、结尾、事实边界、人名与原声引用策略。 */
  contentKind?: ContentKind;
  /** 情绪基调：neutral=客观中立 / emotional=情感渲染 / suspense=悬疑营造 / epic=高燃热血 / comedy=搞笑吐槽 */
  emotionTone: 'neutral' | 'emotional' | 'suspense' | 'epic' | 'comedy';
  /** 钩子强度 0-1：控制前3秒开头悬念强度，0.2=平铺直叙(纪录片) / 0.9=极速冲突(短视频) */
  hookIntensity: number;
  /**
   * 目标解说时长（秒）：>0 时生效，覆盖 narrationRatio 的填充率（等效填充率 = 目标时长 / 视频总时长）
   * 0 / undefined = 不限制，按 narrationRatio 自动计算。用于直接控制解说总时长。
   */
  targetNarrationDurationSec?: number;
  /**
   * 🎯 目标成片篇幅（秒）：定律一预算公式 N_total = ⌊T_target × v × DR × α⌋ 的 T_target 输入，
   * 其中 v=基准语速（步骤3 高级设置直调）、DR=原声密度比（audioStrategy 三档打包）、α=0.85 标点停顿折损。
   * 预设档：180=3min 快剪 / 600=10min 精讲(推荐) / 1200=20min 深度大片。
   * 0 / undefined = 自动：沿用视频总长推导（T_target = totalDurationSec），避免老工程行为跳变。
   * ⛔ 语义区分：本字段为"成片总时长"口径，与 targetNarrationDurationSec（解说净时长软约束）不可混用；
   * 优先级：targetDurationSec >0 最高，targetNarrationDurationSec 次之（存量兼容），最后视频总长推导。
   */
  targetDurationSec?: number;
  /**
   * 🗣️ 解说语速（字/秒）：步骤3 语速选择随项目 metadata.speechRate 持久化，
   * 主进程载入项目参数时一并注入（此前仅前端持有，引擎永远退回默认 4.5，用户选择失效）。
   * undefined = 用 4.5 默认。
   */
  speechRate?: number;
  /**
   * 📝 用户创作描述（首页输入框原样带入）：作为用户补充要求注入文案生成提示词，
   * 影响题材取舍、叙事重点与语气；为空/缺省时不注入，保持旧行为。
   */
  creativeBrief?: string;
}

/** TTS 合成结果 */
export interface TtsResult {
  /** ✅ 身份键统一：id 为段落唯一主键（出生处全局唯一），消费端一律读 id；shotId 保留同值兼容 */
  id: string;
  shotId: string;
  audioUrl?: string; _failed?: boolean; _error?: string;
}

/** 镜头匹配结果 */
export interface MatchResult {
  /** ✅ 身份键统一：id 为段落唯一主键（出生处全局唯一），此即前端 React key，消费端一律读 id */
  id: string;
  shotId: string; mediaId: string; thumbnail?: string; score: number;
  confirmed: boolean; appliedSpeedFactor?: number; audioDurationMs?: number; chunkData?: Record<string, unknown>;
  /** 该段落对应的解说台词（用于卡片与预览展示，语义上即"这段台词匹配这个片段"） */
  text?: string;
  /** 原声段落标记：true 表示该段保留原片原声（不配 TTS 配音），匹配锁定在 ASR 原声所在的时间段 */
  keepOriginalAudio?: boolean;
  /** 该镜头在最终合成时间线上的绝对起点（ms），用于预览定位画面 */
  videoTimelineStartMs?: number;
  /** 该镜头在最终合成时间线上的绝对终点（ms），用于预览定位画面 */
  videoTimelineEndMs?: number;
  /** 🎯 候选不足降级警示（2026-09-06）：daemon 候选不足降级到全池时置 true，前端显示"兜底匹配"警示 */
  degraded?: boolean;
  /** 🔒 K2 手动锁定锚点（2026-09-21）：用户手动替换/确认后置 true；重新匹配时该节点冻结不变 */
  isUserLocked?: boolean;
}

/** 媒体项 */
export interface MediaItem {
  id: string; type: 'video'|'audio'|'frame'|'video_chunk'; filePath: string;
  fileName?: string; name?: string; coverPath?: string; thumbnail?: string;
  duration?: number; startMs?: number; endMs?: number; motionScore?: number;
  // 🔧 修复 TS2339：useExtractionHandler/useStepRunner 动态访问的可选字段
  sourceType?: 'vocals' | 'bgm' | 'original' | string;
  mediaId?: string;
}

/** 时间线排除区间（广告/无关片段等）：源时间坐标（毫秒），下游文案/匹配/导出统一排除 */
export interface ExcludedRange {
  id: string;
  startMs: number;
  endMs: number;
  kind: 'ad' | 'unwanted' | 'lyric' | 'other';
  note?: string;
}

/** 视频片段 */
export interface VideoChunk {
  id: string; filePath?: string; coverPath?: string; thumbnail?: string; name?: string;
  startMs: number; endMs: number; motionScore?: number;
  /**
   * 🎬 阶段 A 父子语义：所属物理镜头 ID（Python 场景切片的原始镜头边界 / Node 超长拆分父段）。
   * 同一物理镜头内被细分/拆分出的多个连续子段共享同一 parentChunkId，
   * 导出层据此识别"假转场"（同镜头兄弟段被当独立镜头硬切）并合并为单个 clip。
   */
  parentChunkId?: string;
  /** 所属物理镜头起始时间（ms） */
  parentStartMs?: number;
  /** 在物理镜头内的子段序号（0 起） */
  segmentIndexInParent?: number;
  /**
   * 🎬 P0（2026-09-30）帧→镜头归属链：本镜头时间窗 [startMs-500, endMs+500] 内涵盖帧的内容 hash 列表
   * （与 vlm_frame_cache.frame_hash / VlmFrame.frameHash 同源，按时间升序去重）。
   * 帧级召回（P2 帧向量索引 / P3 上卷）据此从「命中帧」反查所属镜头，无需再猜时间归属。
   * 无涵盖帧时不写入（不造假值）。
   */
  frameHashes?: string[];
}

/** 背景音乐 */
export interface BgmInfo {
  id: string;
  filePath: string;
  /** BGM 名称（用于界面展示） */
  name?: string;
  /** 曲目 BPM，供卡点对齐 */
  bpm?: number;
  /** 时长（毫秒） */
  durationMs?: number;
  /** 曲库来源 URL（P1 引入） */
  sourceUrl?: string;
  /** 试听 URL（P1 引入） */
  previewUrl?: string;
}

/** 角色的人脸元数据（单张脸） */
export interface FaceFeature {
  /** 人脸图片路径（项目内相对路径或绝对路径，由调用方决定） */
  facePath?: string;
  /** 性别（male/female） */
  gender?: string;
  /** 年龄估计 */
  age?: number;
  /** 人脸框坐标 [x1, y1, x2, y2] */
  bbox?: number[];
  /** 所属帧索引（用于帧级角色锚定） */
  frameIndex?: number;
  /** 所属帧路径 */
  frame?: string;
  /**
   * 🎭 四重质量门禁的原始值（Python 端 /api/vision 返回，供下游聚类/角色分级/UI 质检展示）
   * 运行时数据已存在，此处补齐类型契约，让 TS 静态层面可见可消费。
   * 统一约定：数字字段缺省时视为"未采集"（undefined），不设默认值。
   */

  /** 姿态角 [pitch, yaw, roll]（度），大侧脸/低头抬头脸在提取前已被 30° 门禁过滤 */
  pose?: number[];
  /** InsightFace 检测置信度（0~1，运行时字段名 det_score），低于 0.85 的低置信检测已被过滤 */
  det_score?: number;
  /** ROI 拉普拉斯方差（清晰度），低于 100 的运动模糊脸已被过滤 */
  clarity?: number;
  /** 512 维 ArcFace 归一化特征向量，用于聚类与跨项目人物匹配 */
  embedding?: number[];
}

/** 角色 */
export interface Role {
  id: string;
  name: string;
  /** @deprecated 已被 avatar 取代 */
  avatarPath?: string;
  /** @deprecated 已被 mergedRoles 取代 */
  mergedFrom?: string[];
  /** @deprecated 已被 faces 计数取代 */
  appearances?: number;
  /** @deprecated embedding 已下沉到 faces/representative */
  featureVector?: number[];

  /** 聚类 ID（媒体内唯一，如 role_0），非全局人物标识 */
  systemId?: string;
  /** 🎭 角色主次分级：main 主角 / supporting 配角 / extra 背景路人（服务端自动标注，前端按此分组展示） */
  tier?: 'main' | 'supporting' | 'extra';
  /** 角色头像路径 */
  avatar?: string;
  /** 代词（他/她/它） */
  pronoun?: string;
  /** 角色描述 */
  description?: string;
  /** TTS 音色 ID */
  voiceId?: string;
  /** 所属媒体 ID */
  mediaId?: string;
  /** 已合并到本角色的子角色列表 */
  mergedRoles?: Role[];
  /** 代表性人脸（聚类中心） */
  representative?: FaceFeature;
  /** 该角色的所有人脸 */
  faces?: FaceFeature[];
  /** 人脸数量（= faces.length） */
  faceCount?: number;
  /** 🎭 P1 全局人物注册中心：绑定的全局人物 ID */
  globalCharacterId?: string;
  /**
   * 性别（1=男/0=女/unknown=未知）
   * 兼容 role.gender 直接访问（与 representative.gender 二选一，前端取并集）
   */
  gender?: number | string;
  /** 年龄估计（前端展示用，与 representative.age 二选一） */
  age?: number;
}

/**
 * 🎭 P1 全局人物注册中心：跨集/跨项目人物复用
 * 每个全局人物对应一个真实人物（如"张三"），可被多个项目的本地角色引用
 */
export interface GlobalCharacter {
  /** 全局人物 ID（gc_ 前缀） */
  id: string;
  /** 全局人物名 */
  name: string;
  /** 全局代表头像绝对路径 */
  avatar?: string;
  /** 512 维 ArcFace 归一化向量（JSON 字符串，DB 存储；运行时为 number[]） */
  embeddingCenter: string | number[];
  /** embedding 模型版本（如 arcface_v1），模型升级时用于失效重建 */
  embeddingVersion: string;
  /** 全局默认 TTS 音色 ID */
  voiceId?: string;
  /** 代词 */
  pronoun?: string;
  /** 描述 */
  description?: string;
  /** 累计被识别绑定的次数 */
  appearanceCount: number;
  /** 出现过的项目 ID 列表（JSON 数组字符串，DB 存储；运行时为 string[]） */
  sourceProjectIds: string | string[];
  /** 创建时间 */
  createTime?: string;
  /** 更新时间 */
  updateTime?: string;
}

/**
 * 抽帧配置
 * 🔧 修复 TS2305：usePipelineStore 需要导入此类型
 */
export interface ExtractionConfig {
  /** 抽帧模式：scene=场景切换 / fixed=固定间隔 / manual=手动 */
  mode: 'scene' | 'fixed' | 'manual';
  /** 抽帧参数（mode=fixed 时为间隔秒数，scene 时为阈值） */
  value: number;
  /** 是否使用 GPU 加速 */
  useGpu?: boolean;
}