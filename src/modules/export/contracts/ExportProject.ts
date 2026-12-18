// 📁 路径：src/modules/export/contracts/ExportProject.ts
// 契约层：装配好的中间数据模型（所有出口共同消费），避免数据源读取分散

/** 编译后的镜头（中间模型，供各出口消费） */
export interface ExportShot {
  /** 镜头/段落唯一 ID */
  id: string;
  /** 关联的素材 ID（可选） */
  mediaId?: string;
  /** 原始文案 */
  text?: string;
  /** AI 修正文案（字幕优先取此） */
  aiText?: string;
  /** 起始时间（秒） */
  start: number;
  /** 结束时间（秒） */
  end: number;
  /** 时长（秒） */
  duration: number;
  /** 该段配音音频路径（TTS，已脱水） */
  audioPath?: string;
  /** 视频切片数据（含毫秒级 startMs/endMs/filePath；body 切片内坐标，配 filePath 切片素材消费） */
  chunkData?: Record<string, unknown>;
  /** 源视频坐标起始（毫秒，OP/ED 裁剪体系 P1-4 回写；对源视频 mediaPath 定位唯一正确） */
  videoTimelineStartMs?: number;
  /** 源视频坐标结束（毫秒） */
  videoTimelineEndMs?: number;
  /** 变速因子（1.0=正常） */
  appliedSpeedFactor?: number;
  /** 🔧 E域（§10.2.6）：剪裁优先哨兵——true=该段"源时长≥目标、纯子窗裁剪、禁 linear stretch"，
   *  由 solver 在 matchResult 产出（补丁12），导出端强制 speed=1.0 只选子窗。 */
  isExactSpeed?: boolean;
  /** 是否保留原片原声（true=原声段，不配 TTS 配音，剪映导出时视频段音量开足） */
  keepOriginalAudio?: boolean;
  /**
   * 🎬 阶段 A：所属物理镜头父 ID（由 enrichMatchRelations 解析 chunkData.parentChunkId）。
   * 同一物理镜头内被细分/拆分出的连续子段共享同一 parentChunkId。
   */
  parentChunkId?: string;
  /** 🎬 阶段 A：与前一段的时间线关系（FIRST / SCENE_SWITCH / SAME_SCENE_CONTINUOUS） */
  prevRelation?: 'FIRST' | 'SCENE_SWITCH' | 'SAME_SCENE_CONTINUOUS';
  /** 🎬 阶段 A：同物理镜头连续兄弟段的合并组 id（命中 SAME_SCENE_CONTINUOUS 且形成组时设置），
   *  导出层据此把组内兄弟段合并为单个 clip/截取段，消除假转场与物理接缝 */
  sceneGroupId?: string;
  /**
   * 未匹配镜头标记：该段文案有 TTS 配音但无切片/时间窗（KM 求解未命中画面）。
   * 有配音仍需导出（配音+字幕），视频轨用源视频末帧定格兜底。
   * true 时 start=0、end=duration，无 videoTimeline 坐标，消费端不得按真实时间轴切片。
   */
  unmatched?: boolean;
}

/** 词级时间戳（毫秒），用于字幕按词切条 */
export interface ExportAsrWord {
  startMs: number;
  endMs: number;
  text: string;
}

/** 导出用 ASR 行（只带字幕需要的字段） */
export interface ExportAsrLine {
  id?: string;
  startMs: number;
  endMs: number;
  text: string;
  words?: ExportAsrWord[];
}

/**
 * 装配好的中间数据模型：所有出口（剪映/成片/字幕）消费同一结构，
 * 由 ExportAssembler 统一产出，避免每个出口各自读取分散的数据源。
 */
export interface ExportProject {
  /** 项目 ID */
  projectId: string;
  /** 项目名称 */
  projectName: string;
  /** 源视频干净的文件系统路径（已脱水 magic://） */
  mediaPath?: string;
  /** 背景音乐路径（可选） */
  bgmPath?: string;
  /** 编译镜头（含切片/变速/配音/字幕） */
  shots: ExportShot[];
  /** ASR 台词行（含词级时间）：原声字幕导出优先用它切条 */
  asrLines?: ExportAsrLine[];
  /** 字幕来源：'asr'=原声词级字幕（原片模式）；'shots'=成片文案字幕（AI 模式）。缺省按 asr 优先 */
  subtitleSource?: 'asr' | 'shots';
  /** 字幕样式（各出口按需消费） */
  subtitleStyle?: Record<string, unknown>;
  /** 画幅比例（16:9 / 9:16） */
  ratio?: string;
  /** 分辨率档（4k / 2k / 1080p / 720p） */
  resolution?: string;
  /** 帧率（30 / 60） */
  fps?: number;
  /** 是否预览模式（低码率快速导出） */
  preview?: boolean;
}