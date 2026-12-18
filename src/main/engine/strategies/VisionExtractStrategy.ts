// 📁 路径：src/main/engine/strategies/VisionExtractStrategy.ts
// 🚀 画面描述策略：批量发送所有帧给 VLM（按模型最大接收能力）+ 并发分块 + 流式推送
// 核心理念：qwen3.7-plus 支持单次 2048 张图，flash/plus 系列支持 256 张
//           76 帧视频应一次性全打包发送，而非逐帧 76 次调用
import fs from 'fs';
import path from 'path';
import { BaseNodeStrategy } from './BaseNodeStrategy';
import type { ExecutionContext } from './BaseNodeStrategy';
import { VisionProcessor } from '../media/VisionProcessor';
import { VlmAdapter } from '@modules/pipeline/step2-vision/backend/VlmAdapter';
import { PromptBuilder } from '../prompts/PromptBuilder';
import { AppLogger } from '../../core/AppLogger';
import { LOG_TAGS } from '@modules/infra/logger/LogConstants';
import { dehydrateMagicPath } from '../utils/pathUtils';
import { PerceptualHasher } from '../media/PerceptualHasher';
import { VlmFrameCacheRepository } from '../../database/repositories/VlmFrameCacheRepository';
import type { VlmCacheRecord } from '../../database/repositories/VlmFrameCacheRepository';
import { ContactSheetBuilder } from '../media/ContactSheetBuilder';
import type { MatrixLayout } from '../media/ContactSheetBuilder';

export interface VisionExtractInput {
  mediaId: string;
  mediaPath: string;
  modelName?: string;
  framesMode?: 'fps' | 'scene';
  framesValue?: number;
  /** 预抽取的帧路径列表（来自步骤1 素材分析），提供时跳过抽帧步骤 */
  framePaths?: string[];
  /**
   * 🎬 帧真实时间戳（源坐标，原视频绝对时间，单位毫秒，与 framePaths 顺序对齐）。
   * 来自步骤1 SmartFramePostProcessor 的 sourceOffsetMs 换算结果并落库 media_assets.frames_time_ms。
   * 提供时 step2 用真实时间轴匹配 ASR 台词，替代旧版 estimatedInterval 估算（fi × 平均间隔），
   * 修复 vlmFrames.asrText 系统性错位。缺失/长度不匹配时回退估算并 WARN 提示数据不精确。
   */
  frameTimeMs?: number[];
  /** 项目 ID，用于 context.bus 读取 ASR 数据 */
  projectId?: string;
  /** ♻️ 忽略缓存：true 时跳过 L2 帧缓存读取，全部帧重新调 VLM（用户勾选「忽略缓存」重跑时注入） */
  bypassCache?: boolean;
  /** 前端注入的 ASR 台词（step2 单独执行时 context.bus 无 asr-result，需从 input 读取） */
  audioResult?: { lines: any[] };
  /**
   * step1 识别出的人物角色列表，注入到 step2 VLM prompt 中
   * 让 VLM 知道画面中可能出现的人物名称，描述时直接用名称而非"男子/女子"
   * 元素结构：{ id, name, avatar?, representative?, faces? }
   */
  roles?: Array<{ id: string; name: string; avatar?: string; representative?: any; faces?: any[] }>;
  /**
   * 🎭 P0.5 帧级角色锚定：frameIdx → 该帧检测到的人物名称列表
   * 由 step1 基于 role.faces[].frame_index 构建，step2 用于逐帧精确锚定
   * 例如 { 0: ['张三'], 5: ['张三','李四'] } 表示第 0 帧有张三，第 5 帧有张三和李四
   * 注入 prompt 后 VLM 无需猜测画面中是谁，直接用姓名描述
   *
   * 若不传入，step2 会自动从 input.roles[].faces[].frame_index 推导
   * （基于 faceFrames@1fps 与 VLM 帧 estimatedInterval 的时间对齐）
   */
  frameRoles?: Record<number, string[]>;
  /**
   * P2 视觉分析模式（VLM 矩阵策略）
   * - 'auto': 智能自动（默认），根据帧间隔自动选择 2x2/3x3
   * - '2x2' / '3x3': 拼图为网格图后单张发送，节省 Token
   * - '1x1': 独立发送（不拼图）
   */
  matrixMode?: 'auto' | '2x2' | '3x3' | '1x1';
}

export interface FrameDetail {
  url: string;
  description: string;
  asrText: string;
  asrTime: string;
  /** 🎬 P0（2026-09-30）：帧内容 hash（md5 of 帧图像二进制），与 vlm_frame_cache 的 frame_hash 同源。
   *  落库后步骤5 把它挂到所属镜头的 chunk.frameHashes，构成「镜头 → 涵盖帧集合」的归属链。 */
  frameHash?: string;
  /** 该帧在视频中的绝对时间（毫秒） */
  timeMs: number;
  /** 该帧绝对时间的可读格式，如 "00:12.15" */
  timeStr: string;
  editing: boolean;
  confirmed: boolean;
  emotion: string;
  /** P0-3：下游瘦身字段，供 step3 消费，避免 step3 重新解析长文本
   * 🎬 shotType：镜头语言（特写/近景/中景/全景），供 step3 蒸馏【特写】前缀
   * 🎥 cameraMovement：运镜方式（固定/推/拉/摇/移），供 step3 感知镜头节奏
   * ⚡ dramaticConflict：剧情张力/看点，供 step3 提炼解说钩子
   * 👤 subject：画面核心主体（优先使用角色真实姓名）
   * 👥 primarySubject/secondarySubjects/interaction/shotStyle/characters：多人物关系建模，供 step3 主宾理解、step5 角色组合过滤
   * 💬 asrText：该帧时间区间内匹配到的 ASR 台词，供 step3 直接消费无需重新匹配 */
  downstream?: {
    action: string;
    emotion: string;
    keywords: string[];
    shotType?: string;
    cameraMovement?: string;
    dramaticConflict?: string;
    subject?: string;
    primarySubject?: string;
    /** 👀 A域 v7：主体视线朝向（补丁14 跳轴守卫数据源），枚举 LEFT|RIGHT|FRONT|NONE */
    eyelineDirection?: string;
    secondarySubjects?: string[];
    interaction?: string;
    shotStyle?: string;
    /** 🎬 第2步（2026-09-16）：人物空间位置/构图（美术/导演维度） */
    spatialRelation?: string;
    /** 🎬 第2步（2026-09-16）：光影/色调/氛围（美术：影调连续性） */
    visualAtmosphere?: string;
    /** 🎬 §20 第1步（2026-09-16）：场景值（置景维度）。VLM v4 起 665/665 帧原生输出，
     *  此前**未透传**，切片侧只能靠 description 的「场景:」正则回捞 → 两套口径可能不一致；
     *  现补入 downstream，切片侧改为「原生优先 + 正则兜底」。 */
    scene?: string;
    /** 🎬 §20 第4步（2026-09-16）：关键道具（道具锚定维度）。schema v4 就要求，但**prompt 正文从未列出该键**
     *  → 实测 0/665 帧产出；v5 起 prompt/schema 对齐后开始采集。 */
    keyProps?: string;
    /** 🎬 §20 第4步（2026-09-16）：服装造型（主要人物上装颜色/款式）——同场换装（Costume Break）判据数据源 */
    costume?: string;
    /** 🎬 §20 第4步（2026-09-16）：环境介质/天气/时段（晴/雨/雪/夜/黄昏…）——影调与内外景判据数据源 */
    weatherEnv?: string;
    /** 🎬 P4（2026-10-22）：素材类型（real/empty/effect）——空镜/B-Roll 的唯一 VLM 生产者 */
    materialType?: string;
    characters?: string[];
    asrText?: string;
  };
  /**
   * 🎭 P0.5 帧级锚定：该帧已检测到的人物名称列表
   * 来源：effectiveFrameRoles[i]（基于 step1 roles.faces.frame_index 自动推导）
   * 供下游 step3/step4 消费，无需重新解析画面描述猜测人物
   * 未检测到人物时为空数组，未启用帧级锚定时为 undefined
   */
  characters?: string[];
}

/**
 * P3 分层两阶段分析 — 全局场景上下文
 * Stage 1 提取的全局信息，注入到 Stage 2 每批次的 prompt 中
 * 让 VLM 无需重复描述背景，只输出增量动作，Output Token 降低 60%+
 */
export interface GlobalSceneContext {
  /** 场景地点（如"室内办公室"、"户外公园"） */
  location: string;
  /** 主体人物特征（如"穿黑西装的年轻男子"、"无人物"） */
  subject: string;
  /** 主色调与光影（如"暖色调、柔和光线"） */
  colorTone: string;
  /** 叙事基调（如"轻松日常"、"紧张严肃"） */
  narrativeTone: string;
}

export interface VisionExtractOutput {
  framesCount: number;
  sceneDescriptions: string;
  framePaths?: string[];
  /** 每帧完整信息，含画面描述和关联台词 */
  frames?: FrameDetail[];
  /**
   * 🎬 全片剧情故事线（storyLine）：各帧 action 按时序串联后的剧情脉络
   * 供 step3 感知"开场-发展-冲突-转折"的连贯剧情，避免逐帧碎片化
   */
  storyLine?: string;
  /** P0-3：下游瘦身上下文，极简结构化数据，供 step3 直接消费
   * 🎬 shotType/asrText 透传，让 step3 无需重新解析长文本或匹配 ASR
   * 👥 primarySubject/secondarySubjects/interaction/shotStyle/characters：多人物关系建模，供 step3 主宾理解、step5 角色组合过滤 */
  downstreamContext?: {
    shots: {
      action: string;
      emotion: string;
      keywords: string[];
      shotType?: string;
      cameraMovement?: string;
      dramaticConflict?: string;
      subject?: string;
      primarySubject?: string;
      secondarySubjects?: string[];
      interaction?: string;
      shotStyle?: string;
      characters?: string[];
      /** 🎬 场景/道具/服装/天气环境：VLM 结构化真实产出，随 ...f.downstream 透传给 step3 供剧情接地推断 */
      scene?: string;
      keyProps?: string;
      costume?: string;
      weatherEnv?: string;
      asrText?: string;
    }[];
  };
}

/**
 * 读取正整数环境变量（非法/未设回退缺省）。
 * @param name 变量名
 * @param fallback 缺省值
 * @param max 上限（防误配把并发/退避拉到不可控）
 */
function readPositiveIntEnv(name: string, fallback: number, max: number): number {
  try {
    const raw = String(process.env[name] ?? '').trim();
    if (!raw) return fallback;
    const val = Number(raw);
    if (!Number.isFinite(val) || val < 1) return fallback;
    return Math.min(max, Math.floor(val));
  } catch {
    return fallback;
  }
}

/**
 * VLM 并发批次路数（🚀 2026-10-23 提速：默认 6 → 32（上限），环境变量 `ZENTECT_VLM_CONCURRENCY` 可调）
 * 背景：VLM 是远端 API（非本地算力），批次间完全独立，并发只影响总耗时、不影响单帧描述质量。
 * 约束：阿里云百炼除预算外还有 TPM/RPM 配额，并发过高可能撞 TPM（429）——
 *      撞限流时已自动指数退避 2s→4s→8s 并把批次重新入队，不会丢帧、不会重复计费。
 * 若日志频繁 429 且总时长反而变长，把 `ZENTECT_VLM_CONCURRENCY` 降到 16~24 即可，无需改代码。
 */
const CONCURRENT_VLM = readPositiveIntEnv('ZENTECT_VLM_CONCURRENCY', 32, 32);
/** 🔧 fail fast：连续失败达到此阈值时终止整批任务（高并发下偶发 429 属正常，阈值放宽到 10） */
const FAIL_FAST_THRESHOLD = readPositiveIntEnv('ZENTECT_VLM_FAIL_FAST', 10, 50);
/** 单次 VLM 调用最大图片数（按 qwen3.7-plus 2048 / flash-plus 系列 256 取保守值 256） */
const MAX_BATCH_IMAGES = 256;
/** 批次启动错峰延迟（毫秒）：并发越高错峰越大，避免瞬时把 TPM 窗口打满（100→200ms） */
const BATCH_STAGGER_MS = readPositiveIntEnv('ZENTECT_VLM_STAGGER_MS', 200, 5000);
/** 当 VLM 批次遇到 429/限流时，全局退避基数（毫秒），按重试次数指数增长（2s→4s→8s…，封顶 30s） */
const RATE_LIMIT_GLOBAL_BACKOFF_MS = 2000;
/** 限流批次最多重试次数（重入队；超限才计入失败），避免高并发下偶发 429 直接丢帧 */
const MAX_RATE_LIMIT_RETRIES = 3;
/** 限流指数退避封顶（毫秒） */
const RATE_LIMIT_BACKOFF_MAX_MS = 30000;
/**
 * P3 全局摘要 VLM 请求与第 1 个批次 VLM 请求之间的冷却等待（毫秒）
 * 目的：全局摘要消耗大量 TPM，紧接着发批次请求易触发 TPM/RPM 双限流。
 * 🔧 提速：从 2000ms 降到 500ms（根因已确认非限流，保留极小冷却即可避免瞬时撞限流）
 */
const GLOBAL_CONTEXT_BATCH_COOLDOWN_MS = 500;

/**
 * 异步等待（毫秒）
 * @param ms 等待时长
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 判断错误消息是否属于"限流/429类问题"，用于在批次级触发额外退避
 * 🔧 关键修复：如果是"伪装成429的致命错误"（API Key鉴权失败/余额不足/模型不存在等），
 *      即使消息里含"429"也绝不能按限流处理 —— 限流退避 sleep 3秒 对这种情况完全无效，
 *      还会让用户误以为是并发太高而反复调整参数。
 * @param err catch 到的错误对象
 */
function isRateLimitError(err: any): boolean {
  const msg = String(err?.message || err || '');
  const low = msg.toLowerCase();
  // 致命黑名单（供应商伪装HTTP 429但实际是鉴权/余额/模型问题）→ 一律当非限流处理，立即终止后续批次避免白等
  const fatalPseudo429 = /invalid token|unauthorized|forbidden|401|403|api.?key.*invalid|鉴权|认证失败|auth.?fail|权限不足|没有权限|insufficient balance|arrearage|余额不足|欠费|额度不足|账户.*(过期|失效)|model.*not.?found|模型不存在|模型未开通|无效的模型|unsupported model|上下文.*过长|prompt.?too.?long/i;
  if (fatalPseudo429.test(low)) return false;
  return /429|过于频繁|限流|rate.?limit|too many requests|quota|qps|rps/i.test(low);
}

/**
 * 判断错误是否属于"账号预算/额度耗尽"（不可重试型）
 * 阿里云百炼 BudgetLimitExceeded 的消息里同样带 429，若走限流退避会白等 N 轮；
 * 必须前置识别 → 立即终止整批，避免把已付费额度耗在无效重试上。
 * @param err catch 到的错误对象
 */
function isBudgetExhaustedError(err: any): boolean {
  const msg = String(err?.message || err || '');
  return /budgetlimit|budget.*(exhaust|exceed|limit)|exhausted.*budget|预算.*(耗尽|不足)|额度.*(耗尽|用尽)/i.test(msg);
}

/**
 * 构建人物名单注入段（用于 VLM prompt）
 * @param roles step1 识别出的人物角色列表
 * @returns 拼接好的 prompt 段落；无 roles 或全空时返回空字符串
 *
 * 输出示例：
 * \n\n【已知人物角色】\n画面中可能出现以下人物，描述时请优先使用其名称：\n- 张三（男，30岁）\n- 李四（女，25岁）
 */
function buildRolesContextPrompt(
  roles?: Array<{ id: string; name: string; avatar?: string; representative?: any; faces?: any[] }>,
): string {
  if (!roles || roles.length === 0) return '';
  // 🔧 修复：自动命名的"角色_N"不注入名单——"角色_2开车"机械出戏，让 VLM 用"男子/女子"泛称，手动命名后自动生效
  const isAutoNamed = (n: string) => /^角色_\d+$/.test(n || '');
  const roleLines = roles
    .filter(r => r && r.name && !isAutoNamed(r.name))
    .map(r => {
      // 附加性别/年龄信息（若有），帮助 VLM 更准确匹配画面中的人物
      const rep = r.representative || {};
      const attrs: string[] = [];
      if (rep.gender !== undefined) {
        const g = rep.gender;
        attrs.push(g === 1 || g === 'M' || g === 'male' ? '男' : '女');
      }
      if (rep.age) attrs.push(`${rep.age}岁`);
      const attrStr = attrs.length > 0 ? `（${attrs.join('，')}）` : '';
      return `- ${r.name}${attrStr}`;
    });
  if (roleLines.length === 0) return '';
  return `\n\n【已知人物角色】\n画面中可能出现以下人物，描述时请优先使用其名称：\n${roleLines.join('\n')}`;
}

/**
 * 🎭 P0.5 构建逐帧角色锚定 prompt 段
 * 为本批次的每一帧单独列出"已检测到的人物"，让 VLM 无需猜测画面中是谁
 * @param batchFrames 本批次的帧列表（含 idx 绝对索引）
 * @param frameRoles frameIdx → 人物名称列表的映射
 * @returns 锚定段文本，如：
 *   【逐帧角色锚定】
 *   - 第1张（第0帧）：张三
 *   - 第2张（第5帧）：张三、李四
 *   - 第3张（第10帧）：未检测到人物
 */
export function buildFrameRolesAnchoringPrompt(
  batchFrames: { idx: number; path: string }[],
  frameRoles?: Record<number, string[]>,
): string {
  if (!frameRoles) return '';
  // 🔧 修复：逐帧锚定同样过滤自动命名的"角色_N"（机械编号出戏），未命名人物交给 VLM 用泛称描述
  const isAutoNamed = (n: string) => /^角色_\d+$/.test(n || '');
  // 仅当本批次至少有一帧存在角色锚定时才注入，避免无谓 prompt 膨胀
  const lines = batchFrames.map((f, i) => {
    const names = (frameRoles[f.idx] || []).filter(n => !isAutoNamed(n));
    if (names && names.length > 0) {
      return `- 第${i + 1}张（第${f.idx}帧）：${names.join('、')}`;
    }
    return `- 第${i + 1}张（第${f.idx}帧）：未检测到人物`;
  });
  // 全部"未检测到人物"时不注入
  if (lines.every(l => l.includes('未检测到人物'))) return '';
  return `\n\n【逐帧角色锚定】\n以下人物由人脸识别系统检测，请在对应帧的描述中强制使用其姓名，严禁使用"男子/女子/青年"等模糊代称：\n${lines.join('\n')}`;
}

/**
 * 🎭 P0.5 自动推导 frameRoles：从 roles[].faces[].frame_index 反推 VLM 帧到人物的映射
 *
 * 时间对齐原理：
 * - step1 人脸检测专用抽帧使用 1fps（1 帧/秒），face.frame_index 表示该人脸在第 N 秒被检测到
 * - 真实时间戳模式（frameTimesMs 与 totalFrameCount 匹配）：face 在第 faceIdx 秒出现 →
 *   落在时间轴 ≤ faceIdx 秒的最近 VLM 帧上（帧时间真实、非均匀，如 OP/ED 裁剪后）
 * - 估算模式（无真实时间戳）：VLM 帧间隔为 estimatedInterval（秒），VLM 第 i 帧对应 i * estimatedInterval，
 *   映射为 floor(faceIdx / estimatedInterval)
 *
 * 边界处理：
 * - estimatedInterval <= 0 或非有限数 → 返回 null（不推导）
 * - face.frame_index 缺失或非数字 → 跳过该 face
 * - 同一 VLM 帧上多个人物 → 去重合并为数组
 * - VLM 帧索引超过 totalFrameCount - 1 → 截断到最后一帧
 * - face 早于第一帧（真实时间戳模式）→ 锚定到第 0 帧
 *
 * @param roles step1 识别出的人物角色列表（每个 role 含 faces 数组，face 含 frame_index）
 * @param totalFrameCount VLM 分析的总帧数
 * @param estimatedInterval VLM 帧之间的估算时间间隔（秒），仅在无真实时间戳时使用
 * @param frameTimesMs 帧真实时间戳（源坐标，毫秒，与 VLM 帧顺序对齐）；可选
 * @returns frameIdx → 人物名称列表的映射；无有效 face.frame_index 时返回 null
 */
export function deriveFrameRolesFromFaces(
  roles: Array<{ id: string; name: string; faces?: any[] }>,
  totalFrameCount: number,
  estimatedInterval: number,
  frameTimesMs?: number[],
): Record<number, string[]> | null {
  if (!roles || roles.length === 0 || totalFrameCount <= 0) return null;
  const useRealTimes = Array.isArray(frameTimesMs) && frameTimesMs.length === totalFrameCount;
  if (!useRealTimes && (!Number.isFinite(estimatedInterval) || estimatedInterval <= 0)) return null;

  const result: Record<number, string[]> = {};
  let hasAnyValidFace = false;

  for (const role of roles) {
    if (!role.name || !Array.isArray(role.faces) || role.faces.length === 0) continue;
    for (const face of role.faces) {
      const faceIdx = typeof face?.frame_index === 'number' ? face.frame_index
        : (typeof face?.frameIndex === 'number' ? face.frameIndex : undefined);
      if (faceIdx === undefined || !Number.isFinite(faceIdx) || faceIdx < 0) continue;
      hasAnyValidFace = true;

      let vlmFrameIdx: number;
      if (useRealTimes) {
        // 🎬 真实时间戳模式：face 在第 faceIdx 秒出现（@1fps）→ 落在时间轴 ≤ faceIdx 秒的最近帧
        const faceTimeMs = faceIdx * 1000;
        vlmFrameIdx = -1;
        for (let i = 0; i < frameTimesMs!.length; i++) {
          if (frameTimesMs![i] <= faceTimeMs) {
            vlmFrameIdx = i;
          } else {
            break; // frameTimesMs 单调递增，后续帧时间更大
          }
        }
        if (vlmFrameIdx < 0) vlmFrameIdx = 0; // face 早于第一帧，锚定到第 0 帧
      } else {
        // 估算模式：face 帧（1fps）对应时间点 faceIdx 秒，映射到 VLM 帧索引
        vlmFrameIdx = Math.floor(faceIdx / estimatedInterval);
      }
      vlmFrameIdx = Math.min(vlmFrameIdx, totalFrameCount - 1);
      if (vlmFrameIdx < 0) continue;

      if (!result[vlmFrameIdx]) result[vlmFrameIdx] = [];
      // 去重：同一帧上同一人物只出现一次
      if (!result[vlmFrameIdx].includes(role.name)) {
        result[vlmFrameIdx].push(role.name);
      }
    }
  }

  return hasAnyValidFace ? result : null;
}

/**
 * 🎬 全片剧情故事线合成：将各帧的 action 按时序串联，生成连贯的剧情脉络
 * 供 step3 感知"开场-发展-冲突-转折"的整体剧情，避免逐帧碎片化
 * 🎥 附带运镜与氛围，让 step3 能感知镜头节奏变化
 * @param frameJsonItems 每帧 VLM 结构化输出（含 narrativeAction/subject/shotType/cameraMovement/visualAtmosphere/dramaticConflict）
 * @returns 全片剧情脉络文本；无有效数据时返回空字符串
 */
export function buildStoryLineFromFrames(frameJsonItems: (any | null)[]): string {
  if (!frameJsonItems || frameJsonItems.length === 0) return '';
  const events: string[] = [];
  for (let i = 0; i < frameJsonItems.length; i++) {
    const item = frameJsonItems[i];
    if (!item || typeof item !== 'object') continue;
    const action = item.narrativeAction || item.action_event || '';
    if (!action) continue;
    const subject = item.subject ? `${item.subject}：` : '';
    const shotType = item.shotType ? item.shotType : '';
    // 静态"固定"镜头不冗余标注，保持 storyLine 简洁；运镜并进景别方括号内（[特写/移]），避免裸 `/移` 冲刷下游
    const camera = item.cameraMovement && item.cameraMovement !== '固定' ? item.cameraMovement : '';
    const shotTag = [shotType, camera].filter(Boolean).join('/');
    const shotPrefix = shotTag ? `[${shotTag}]` : '';
    const atmosphere = item.visualAtmosphere ? `(${item.visualAtmosphere})` : '';
    const conflict = item.dramaticConflict ? ` 看点：${item.dramaticConflict}` : '';
    events.push(`镜头${i + 1}${shotPrefix}${atmosphere}: ${subject}${action}${conflict}`);
  }
  if (events.length === 0) return '';
  return `全片视觉剧情脉络（按时间顺序）：\n${events.join('\n')}`;
}

/**
 * P4 空镜判定归一化（2026-10-23）：VLM materialType 校正 + 描述派生兜底
 *
 * 背景（实测 760 帧）：v9 全量重跑后仍有 33 帧缺失 materialType，且 31 帧把描述里写着
 * 「主体:空镜头」的画面标成 real ⇒ 只靠 prompt 无法保证模型稳定产出/判对。
 * 规则（客观视觉关键字，不看剧情语义）：
 *   ① 显式 empty/effect 原样保留（模型给了明确结论就尊重）；
 *   ② 描述/主体出现强空镜词且不含任何人物词 → empty（覆盖模型误标的 real）；
 *   ③ 描述含黑场/字幕/闪白/纯色/特效 → effect；
 *   ④ 缺失或非法且无上述信号 → real（实拍兜底，绝不产生 undefined）。
 * ⚠️ 「无人机」不算无人（负向前瞻排除），避免空镜误判。
 */
export function normalizeMaterialType(
  value: unknown,
  description?: unknown,
  primarySubject?: unknown,
): 'real' | 'empty' | 'effect' {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'empty' || raw === 'effect') return raw;

  const text = `${String(description ?? '')} ${String(primarySubject ?? '')}`;
  const EFFECT_RE = /(黑场|纯黑画面|纯白画面|闪白|闪黑|字幕|片头|片尾|转场特效|纯色画面|雪花屏)/;
  const EMPTY_RE = /(空镜头?|空镜|无人物|没有人物|画面中无|空无一人|无人(?!机)|仅环境|纯环境|环境空镜|静物特写)/;
  const PERSON_RE = /(人物|男人|女人|男子|女子|少年|老人|孩子|人群|人影|剪影|背影|主角|角色|行人)/;
  /** 否定式人物措辞先剥离，否则「无人物」里的「人物」会把空镜反判成 real。 */
  const personText = text.replace(/(无|没有|不含|不见)\s*(任何)?\s*(人物|人影)/g, ' ');

  if (EFFECT_RE.test(text)) return 'effect';
  if (EMPTY_RE.test(text) && !PERSON_RE.test(personText)) return 'empty';
  return 'real';
}

export class VisionExtractStrategy extends BaseNodeStrategy<VisionExtractInput, VisionExtractOutput> {
  public readonly nodeType = 'vision-extract';

  /**
   * 🧹 帧 JSON 契约键集合（§20 第4步）：键名归一化的比对基准，须与 VLM schema 的 properties 保持一致。
   * 改 schema 时同步改这里，否则新键会被当作"未知键"统计。
   */
  private static readonly FRAME_CONTRACT_KEYS: readonly string[] = [
    'scene', 'subject', 'primarySubject', 'secondarySubjects', 'interaction', 'shotStyle', 'eyelineDirection',
    'characters', 'narrativeAction', 'emotionalState', 'shotType', 'cameraMovement',
    'dramaticConflict', 'visualAtmosphere', 'spatialRelation', 'keyProps', 'costume',
    'weatherEnv', 'keywords',
    /** 🎭 2026-09-18 新增契约键：**整段/父镜头全体出场人物**（聚合层字段，非 VLM 逐帧 schema）。
     *  切片级 characters 改为"逐帧窗口"口径后，父镜头并集单独落在此键；
     *  按"新增字段必须同步契约键"的规则登记，避免它出现时被统计成未知键（错就错，不丢原始数据）。 */
    'charactersSceneLevel',
  ];

  /**
   * 🧹 帧 JSON 键名契约归一化（§20 第4步，2026-09-16）
   *
   * 背景（两轮全量实测证据）：`vlm_frame_cache` 每轮都会出现 2~3 个脏键，形态分两类——
   *   A. **结构漂移**：`visualAt Atmosphere`（键名内插空格）→ 分词后多出一个词元；
   *   B. **词内拼写错**：`narrageAction` / `dramanticConflict` / `visualAtrosphere` / `visualAtmoscape`
   *      → 分词后词元个数不变，但某词元字母错漏。
   * 两类都会让对应契约字段**静默缺失**（v4 轮 narrativeAction/visualAtmosphere 各 664/665）。
   * `safeParseVlmJson` 只做 `JSON.parse`（不猜键名），故在模型边界补两级**确定性**修复：
   *   一级（结构）：脏键词元**包含**某契约键全部词元 → 改名（容忍插入词）；
   *   二级（拼写）：归一化全键的 Levenshtein 相似度 ≥ FUZZY_MIN_SIM，且**唯一**（与次佳差 ≥ FUZZY_MARGIN）、
   *                且目标契约键在该帧缺失 → 改名。
   * 两级都不命中 => 原样保留并计入"未知键"（错就错：不编造值、不丢弃原始数据）。
   *
   * @param item VLM 返回的单帧解析对象
   * @returns item=归一化后的新对象（不改原对象）；repaired=结构改名次数；
   *          repairedFuzzy=拼写改名次数（单独计数便于审计）；unknown=未识别的键名列表
   */
  public static normalizeFrameKeys(item: any): { item: any; repaired: number; repairedFuzzy: number; unknown: string[] } {
    if (!item || typeof item !== 'object') return { item, repaired: 0, repairedFuzzy: 0, unknown: [] };
    /** 键名分词（仅用于比对）：camelCase 边界 + 非字母数字分隔符全部切开后转小写。
     *  例：'visualAtmosphere' → [visual, atmosphere]；'visualAt Atmosphere' → [visual, at, atmosphere]。 */
    const tokenize = (k: unknown): string[] => String(k)
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[^A-Za-z0-9]+/g, ' ')
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    /** 键名归一（相似度用）：仅保留字母数字并小写 */
    const flatten = (k: unknown): string => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
    /** Levenshtein 编辑距离（标准 DP；键名都很短，成本可忽略） */
    const editDistance = (a: string, b: string): number => {
      if (a === b) return 0;
      const prev: number[] = new Array(b.length + 1).fill(0);
      for (let j = 0; j <= b.length; j++) prev[j] = j;
      for (let i = 1; i <= a.length; i++) {
        let diag = prev[0];
        prev[0] = i;
        for (let j = 1; j <= b.length; j++) {
          const tmp = prev[j];
          prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
          diag = tmp;
        }
      }
      return prev[b.length];
    };
    /** 🎯 拼写相似度阈值（实测标定）：本轮 3 个脏键相似度分别 0.94/0.94/0.69，
     *  取 0.65 可全部命中；而合法新增键（如 'mood'）长度 <5 直接跳过，避免误吸。 */
    const FUZZY_MIN_SIM = 0.65;
    /** 唯一性余量：最佳与次佳相似度差 < 该值即视为歧义，不改名 */
    const FUZZY_MARGIN = 0.15;
    /** 契约键 → 词元集合 + 归一化串（两级比对基准） */
    const canonList: { key: string; tokens: string[]; flat: string }[] = VisionExtractStrategy.FRAME_CONTRACT_KEYS
      .map((k) => ({ key: k, tokens: tokenize(k), flat: flatten(k) }));
    const out: any = {};
    const unknown: string[] = [];
    let repaired = 0;
    let repairedFuzzy = 0;
    for (const [k, v] of Object.entries(item)) {
      if (VisionExtractStrategy.FRAME_CONTRACT_KEYS.includes(k)) { out[k] = v; continue; }
      const dirtyTokens = tokenize(k);
      const dirtyFlat = flatten(k);
      /** 一级（结构漂移）：契约键词元**全部**出现在脏键词元中；多键并列命中视为歧义不改名 */
      let hit: string | null = null;
      let hitLen = -1;
      let ambiguous = false;
      for (const c of canonList) {
        if (c.tokens.length === 0 || !c.tokens.every((t) => dirtyTokens.includes(t))) continue;
        if (c.tokens.length > hitLen) { hit = c.key; hitLen = c.tokens.length; ambiguous = false; }
        else if (c.tokens.length === hitLen) { ambiguous = true; }
      }
      if (hit && !ambiguous && out[hit] === undefined) { out[hit] = v; repaired++; continue; }
      /** 二级（词内拼写错）：短键跳过 + 相似度阈值 + 唯一性余量 */
      if (dirtyFlat.length >= 5) {
        const scored = canonList
          .map((c) => ({ key: c.key, sim: 1 - editDistance(dirtyFlat, c.flat) / Math.max(dirtyFlat.length, c.flat.length) }))
          .sort((a, b) => b.sim - a.sim);
        const best = scored[0];
        const second = scored[1];
        if (best && best.sim >= FUZZY_MIN_SIM
          && (!second || best.sim - second.sim >= FUZZY_MARGIN)
          && out[best.key] === undefined) {
          out[best.key] = v;
          repairedFuzzy++;
          continue;
        }
      }
      out[k] = v;
      unknown.push(k);
    }
    return { item: out, repaired, repairedFuzzy, unknown };
  }

  /**
   * GAP 3: downstream 字段规范化 — 空占位词转 undefined（错就错不兜底假值）
   *
   * 背景：VLM 即使被 prompt 禁止输出"无/None"，仍有概率违反；把这些占位字符串传给
   * Step3/Step5 会被当作"有内容的真实值"解析（例如 primarySubject='无' 被 Step3
   * 解析为"画面中有人名叫'无'"，产生严重误导）。
   *
   * 规范化规则（严格白名单）：
   *   ① 字符串字段：命中以下任一 → undefined（错就错，不传假值）
   *     - 空字符串 / 全空白
   *     - 中文占位词：无 / 无人 / 无动作 / 无交互 / 无冲突 / 无人物 / 无表情
   *                  / 无氛围 / 无构图 / 无运镜 / 空 / 未检测
   *     - 英文占位词：none / null / undefined / empty / no / n/a / na
   *                  / no action / no interaction / no emotion / no conflict
   *                  / no atmosphere / no composition（大小写不敏感）
   *   ② 数组字段：空数组 [] / null / undefined → undefined（Step3 空数组会被当"有内容"假值）
   *                 数组非空 → 原样透传（不深入解析元素内部是否为占位词）
   *   ③ 非占位词有意义内容 → 原样透传（不做任何修改猜测）
   *
   * @param jsonItem VLM 返回的单帧解析对象（primarySubject/interaction/...）
   * @param frameAsrText 该帧时间区间对应的 ASR 台词原始字符串（可能为空）
   * @returns FrameDetail.downstream 兼容对象，占位词已被强制 undefined
   */
  public static normalizeDownstreamFields(
    jsonItem: any,
    frameAsrText: string,
  ): FrameDetail['downstream'] {
    /**
     * 规范化单字符串字段：命中占位词 → undefined
     * @param val 待规范化字符串
     * @returns 有效字符串或 undefined
     */
    const normStr = (val: unknown): string | undefined => {
      if (val === null || val === undefined) return undefined;
      if (typeof val !== 'string') return undefined;
      const trimmed = val.trim();
      if (trimmed.length === 0) return undefined;
      const lower = trimmed.toLowerCase();
      // 中文占位词（完整匹配，不包含匹配避免误伤）
      const cnPlaceholders = new Set([
        '无', '无人', '无动作', '无交互', '无冲突', '无人物', '无表情',
        '无氛围', '无构图', '无运镜', '空', '未检测', '未检测到',
        // §20 第4步（2026-09-16）：新增字段的占位词（VLM 被要求"无关键道具时写无道具"）
        '无道具', '无服装', '无天气', '无环境',
      ]);
      if (cnPlaceholders.has(trimmed)) return undefined;
      // 英文占位词（完整匹配 / 空格拆分词全匹配）
      const enPlaceholders = new Set([
        'none', 'null', 'undefined', 'empty', 'no', 'n/a', 'na',
        'noaction', 'nointeraction', 'noemotion', 'noconflict',
        'noatmosphere', 'nocomposition', 'nomovement',
      ]);
      if (enPlaceholders.has(lower)) return undefined;
      // "No action" / "No interaction" 这类带空格的整句
      const noSpace = lower.replace(/\s+/g, '');
      if (enPlaceholders.has(noSpace)) return undefined;
      return trimmed;
    };

    /**
     * 规范化数组字段：空数组 → undefined，非空原样透传
     * @param val 待规范化数组
     * @returns 非空数组或 undefined
     */
    const normArr = <T>(val: unknown): T[] | undefined => {
      if (val === null || val === undefined) return undefined;
      if (!Array.isArray(val)) return undefined;
      if (val.length === 0) return undefined;
      return val as T[];
    };

    // 🎯 downstream 规范化结果（错就错不兜底假值）
    return {
      action: normStr(jsonItem?.narrativeAction) ?? '',
      emotion: normStr(jsonItem?.emotionalState ?? jsonItem?.emotionTone) ?? '',
      keywords: normArr<string>(jsonItem?.keywords) ?? [],
      shotType: normStr(jsonItem?.shotType),
      cameraMovement: normStr(jsonItem?.cameraMovement),
      dramaticConflict: normStr(jsonItem?.dramaticConflict),
      subject: normStr(jsonItem?.subject),
      // 👥 P0 多人物关系建模：主焦点/陪体/交互动作/场景分类/角色集合
      primarySubject: normStr(jsonItem?.primarySubject),
      // 👀 A域 v7：视线朝向（补丁14 跳轴守卫）结构化透传，全链路原样保留 LEFT|RIGHT|FRONT|NONE
      eyelineDirection: normStr(jsonItem?.eyelineDirection),
      secondarySubjects: normArr<string>(jsonItem?.secondarySubjects),
      interaction: normStr(jsonItem?.interaction),
      shotStyle: normStr(jsonItem?.shotStyle),
      // 🎬 第2步（2026-09-16）：补上此前**未透传**的两个字段——它们只活在 VLM 原始 JSON 里，
      //   导致切片级 spatialRelation / visualAtmosphere 恒为空（实测键都不存在），
      //   美术(影调相容)、导演(构图/空间关系)两个维度的数据源被静默掐断。
      spatialRelation: normStr(jsonItem?.spatialRelation),
      visualAtmosphere: normStr(jsonItem?.visualAtmosphere),
      // 🎬 §20 第1步（2026-09-16）：scene 置景字段透传——此前只活在 VLM 原始 JSON（v4 起 665/665），
      //   切片侧被迫用 description 正则回捞，两套口径并存。透传后由切片侧「原生优先 + 正则兜底」。
      scene: normStr(jsonItem?.scene),
      // 🎬 §20 第4步（2026-09-16）：道具/服装/环境三个新采集字段（v5 prompt 起产出）
      keyProps: normStr(jsonItem?.keyProps),
      costume: normStr(jsonItem?.costume),
      weatherEnv: normStr(jsonItem?.weatherEnv),
      // 🎬 P4（2026-10-22）：素材类型（real/empty/effect）——切片侧取众数落 chunk.materialType，
      //  daemon 据此把真空镜放进 isAbstractCapable 池（显式 empty 优先于「宽景+无主体」派生）。
      //  🔧 2026-10-23：入库前归一化——模型常漏字段或把「主体:空镜头」误标 real，此处用客观关键字校正。
      materialType: normalizeMaterialType(
        normStr(jsonItem?.materialType),
        jsonItem?.scene ?? jsonItem?.description,
        jsonItem?.primarySubject ?? jsonItem?.subject,
      ),
      characters: normArr<string>(jsonItem?.characters),
      asrText: normStr(frameAsrText),
    };
  }

  /**
   * 🎭 Phase 0 新增：从 VLM 输出的自然语言 description 文本中，正则回捞结构化字段（双保险兜底）。
   *
   * 背景：VLM 即使被 Prompt 要求输出 JSON 结构化字段，仍有较高概率违反约定——把【特写】/主体:xxx/情绪:xxx/场景:xxx
   * 这类结构化标签直接写进自然语言 description 里（8月12日真实项目诊断中 47% description 覆盖率的 chunks 全是这种格式）。
   * jsonItem.shotType / jsonItem.characters 就会是 undefined，导致 Step3/Step5 丢掉这些高权重匹配信号。
   *
   * 适用输入格式示例（任一前缀命中即可，多种混合格式并存）：
   *   "【中景】男子搂着女子肩膀大笑 场景:餐厅聚餐 主体:黑衣男子 情绪:开怀大笑，表情愉悦 光影:温馨明亮 看点:欢乐聚餐氛围"
   *   "【特写】一双布满老茧的手  主体：老妇人  氛围：怀旧温暖  关键词：手、老茧、皱纹、岁月痕迹"
   *   "[近景] 张三和李四拥抱在一起  情绪：激动，热泪盈眶  地点：医院门口  关键人物：张三、李四"
   *
   * 提取规则（多来源取并集，不覆盖已有非空真实值——仅填补 undefined/空字符串的"缺口"）：
   *   1. 【...】/[...] 开头括号 → 如果括号内命中景别词白名单，填入 shotType（若不是景别词则放到 keywords 里）
   *   2. 中文冒号/英文冒号前缀字段（全半角兼容）：
   *      - 情绪/氛围/基调 → emotion（取第一个逗号/分号前的核心情绪词，太长截断）
   *      - 主体/核心人物/角色/人物/主角 → characters[]（按"和/与/及、，； "拆分）
   *      - 景别/镜头/镜头类型/镜头语言 → shotType
   *      - 场景/地点/环境/空间 → keywords（场景关键词）
   *      - 看点/冲突/张力/核心信息 → keywords（剧情关键词）
   *      - 光影/光线/色调/氛围/构图 → keywords（氛围关键词）
   *      - 关键词/关键字/标签 → keywords 数组原样拆分
   *
   * @param rawDescription 任意 VLM 输出的 description 文本（可能 null/undefined/空）
   * @returns 提取到的结构化增量对象（所有字段缺省 undefined/falsy，只填成功提取到的值，不产生占位假值）
   */
  public static parseVlmDescriptionToStructured(
    rawDescription: string | null | undefined,
  ): {
    shotType?: string;
    emotion?: string;
    characters?: string[];
    keywords?: string[];
  } {
    if (!rawDescription) return {};
    const desc = String(rawDescription).trim();
    if (desc.length === 0) return {};

    let shotType: string | undefined;
    let emotion: string | undefined;
    const charactersSet = new Set<string>();
    const keywordsSet = new Set<string>();

    /** 景别白名单：命中括号/冒号后才归类为 shotType，否则作为普通 keyword */
    const SHOT_TYPES = new Set([
      '特写', '近景', '中景', '全景', '远景',
      '中近景', '中远景', '大特写', '特写镜头', '大全景', '远景镜头',
      '过肩镜头', '正反打', '反打', '跟拍', '推镜', '拉镜', '主观镜头', '客观镜头',
      '远景', '空镜头',
    ]);

    // ========================================================================
    // Step 1：提取开头的 【...】/[...] 括号内容（同时支持方括号和中文书名号/方头括号）
    // ========================================================================
    const bracketMatch = desc.match(/^[【\[\(（《]([^\]】\)）》]{1,20})[】\]\)）》]/);
    if (bracketMatch && bracketMatch[1]) {
      let tag = bracketMatch[1].trim();
      // 括号里可能是 "中景/近景" 这种并列，或 "3-5 中景"，取最长命中的景别词
      let matchedShot: string | undefined;
      for (const st of SHOT_TYPES) {
        if (tag.includes(st)) {
          if (!matchedShot || st.length > matchedShot.length) matchedShot = st;
        }
      }
      if (matchedShot) {
        shotType = matchedShot;
      } else if (tag.length <= 12) {
        // 不是景别但看起来像短标签（例如"餐厅"/"室外"），扔到 keywords
        keywordsSet.add(tag);
      }
    }

    // ========================================================================
    // Step 2：按 "字段名:值" 匹配，支持 中文冒号 英文冒号 全角/半角+混合空格
    //   - 兼容：主体:黑衣男子 / 主体：黑衣男子 / 主体 : 黑衣男子
    //   - 值截止：遇到 空格+下一个两字以上中文大写字母开头的"字段名:" 格式为止，或字符串尾
    // ========================================================================
    const fieldPatterns: Array<{ names: string[]; handler: (val: string) => void }> = [
      // —— shotType ——
      {
        names: ['景别', '镜头', '镜头类型', '镜头语言', '镜头景别'],
        handler: (v) => {
          const cleaned = v.trim();
          let matched: string | undefined;
          for (const st of SHOT_TYPES) {
            if (cleaned.includes(st)) {
              if (!matched || st.length > matched.length) matched = st;
            }
          }
          if (matched) shotType = shotType || matched;
        },
      },
      // —— emotion ——
      {
        names: ['情绪', '氛围', '基调', '情感', '表情', '气氛'],
        handler: (v) => {
          let cleaned = v.trim();
          // 只截取第一个主分隔符（逗号/分号/句号/顿号）之前的核心情绪词，过长截断不污染
          const m = cleaned.match(/^([^，,；;。.、]{1,16})/);
          if (m) cleaned = m[1].trim();
          if (cleaned && !/^(无|空|none|未检测)$/i.test(cleaned)) {
            emotion = emotion || cleaned;
          }
        },
      },
      // —— characters ——
      {
        names: ['主体', '核心人物', '角色', '人物', '主角', '关键人物', '核心主体', '主要人物'],
        handler: (v) => {
          const cleaned = v.trim();
          if (!cleaned || /^(无|无人|none|未检测)$/i.test(cleaned)) return;
          // 按常见分隔符切分：和 / 与 / 及 / 、 ， ； , ; 空格。
          // 💥 Phase 0 额外修复：聚合文本（chunk.description）是多个帧用 ； 连接的，
          //    这里必须也把中文分号 ； 作为分隔符，防止 "白衣男子 场景:户外；【全景】车辆" 里的
          //    "白衣男子 场景:户外" 被当成一整个角色名塞进 characters。
          const parts = cleaned.split(/[和与及、，；;；\/\s、]+/).map(s => s.trim()).filter(Boolean);
          /** 非人物词黑名单（颜色+车辆/场景/情绪/动作等组合，命中任一则踢出 characters，丢到 keywords） */
          const isProbablyNotPerson = (name: string): boolean => {
            const notPersonKw = ['车', '车', '道路', '街道', '餐厅', '舞台', '公园', '房间', '客厅', '卧室', '办公室',
              '轿车', '卡车', '摩托', '自行', '飞机', '火车', '船', '建筑', '楼', '风景', '天空', '树', '花', '山', '水',
              '场景', '氛围', '光影', '色调', '构图', '情绪', '看点', '景别', '镜头', '视角', '环境', '关键信息'];
            for (const kw of notPersonKw) if (name.includes(kw)) return true;
            // 过长（>12 字）基本不是人名
            if (name.length > 12) return true;
            // 只含数字/符号不是人名
            if (/^[\d\s\p{P}]+$/u.test(name)) return true;
            return false;
          };
          for (let p of parts) {
            p = p.trim();
            if (!p || /^(无|无人|none|未检测)$/i.test(p)) continue;
            if (p.length < 12) {
              if (isProbablyNotPerson(p)) {
                // 非人名 → 放到 keywords 作为场景/主体关键词，不浪费
                keywordsSet.add(p);
              } else {
                charactersSet.add(p);
              }
            } else if (p.length <= 24) {
              // 超过人名长度阈值但不长的，判定不是人就去 keywords，超长直接忽略避免噪声
              if (isProbablyNotPerson(p)) keywordsSet.add(p);
            }
          }
        },
      },
      // —— keywords: 场景 / 地点 / 环境 / 空间 ——
      {
        names: ['场景', '地点', '环境', '空间', '位置', '区域', '场所'],
        handler: (v) => {
          const cleaned = v.trim();
          if (!cleaned) return;
          // 多个地点用"或/和/、/,"拆分
          const parts = cleaned.split(/[或和与、，；,;\/\s]+/).map(s => s.trim()).filter(Boolean);
          for (const p of parts) {
            if (p.length <= 16) keywordsSet.add(p);
          }
        },
      },
      // —— keywords: 看点 / 冲突 / 张力 / 核心信息 / 戏剧冲突 ——
      {
        names: ['看点', '冲突', '张力', '核心信息', '核心看点', '戏剧冲突', '剧情要点'],
        handler: (v) => {
          const cleaned = v.trim();
          if (!cleaned) return;
          // 💥 Phase 0 修复：聚合文本用 ； 连接多 frame 描述，这里关键词段可能跨句子
          //   所以先按 ；/；/。/？/！ 等句末标点拆成单句，每句再单独处理
          const sentences = cleaned.split(/[；;。.？?！!、]+/).map(s => s.trim()).filter(Boolean);
          for (const sent of sentences) {
            if (sent.length <= 24 && sent.length >= 2) {
              keywordsSet.add(sent);
            } else {
              // 过长则按逗号拆，前 3 条最有信息量
              sent.split(/[，,；;]/).map(s => s.trim()).filter(Boolean).slice(0, 3).forEach(s => {
                if (s.length >= 2 && s.length <= 16) keywordsSet.add(s);
              });
            }
          }
        },
      },
      // —— keywords: 光影 / 色调 / 光线 / 构图 / 氛围 （氛围这里和上面不冲突，取短值）——
      {
        names: ['光影', '色调', '光线', '构图', '光线氛围', '画面色调'],
        handler: (v) => {
          const cleaned = v.trim();
          if (cleaned && cleaned.length <= 16) keywordsSet.add(cleaned);
        },
      },
      // —— keywords: 道具 / 关键道具（登记为已知字段名，同时吃掉值本体）——
      //   ⚠️ 未登记时的真实故障：`道具` 不在 namesUnion 内，不构成取值边界，会被并进上一个字段的值里
      //   （如 `空间:中景 道具:无道具` → 按空白切分后 `道具:无道具` 原样漏进 keywords，
      //   「标签:占位值」这种脏词污染 step5 的关键词匹配信号）。故：① 登记为边界 ② 只取真值 ③ 剔除占位。
      {
        names: ['道具', '关键道具'],
        handler: (v) => {
          const cleaned = v.trim();
          // 占位/否定值不是关键词：无道具 / 无 / 空 / none / 未检测
          if (!cleaned || /^(无道具|无|空|无人物|none|未检测)$/i.test(cleaned)) return;
          const parts = cleaned.split(/[、，,；;\/\s]+/).map(s => s.trim()).filter(Boolean);
          for (const p of parts) {
            if (p.length <= 16) keywordsSet.add(p);
          }
        },
      },
      // —— 视线 / 造型 等标签：仅登记为「取值边界」，本身不进 keywords ——
      //   （视线=LEFT|RIGHT|FRONT 属方向枚举；造型/服装属 costume，均非本函数输出契约的一部分；
      //    登记的唯一目的是防止它们像 `道具` 一样被吞进前一个字段的值）
      {
        names: ['视线', '视线方向', '造型', '服装', '穿着'],
        handler: () => { /* 仅作取值边界 */ },
      },
      // —— keywords: 显式 关键词/关键字/标签 ——
      {
        names: ['关键词', '关键字', '标签', '关键标签'],
        handler: (v) => {
          const cleaned = v.trim();
          if (!cleaned) return;
          const parts = cleaned.split(/[、，,；;\/\s]+/).map(s => s.trim()).filter(Boolean);
          for (const p of parts) {
            if (p.length <= 16) keywordsSet.add(p);
          }
        },
      },
    ];

    // 构造 regex：所有字段名的 OR，后面跟 (:|：) 再跟一个可选空格，最后是非贪婪值
    const namesUnion = fieldPatterns.flatMap(fp => fp.names).map(n => n.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')).join('|');
    const kvRegex = new RegExp(`(${namesUnion})\\s*[:：]\\s*(.+?)(?=\\s*(?:${namesUnion})\\s*[:：]|$)`, 'g');
    let m: RegExpExecArray | null;
    while ((m = kvRegex.exec(desc)) !== null) {
      const fieldName = m[1];
      const value = m[2].trim().replace(/[，,；;。.]+$/g, '').trim(); // 去掉末尾标点
      if (!value) continue;
      for (const fp of fieldPatterns) {
        if (fp.names.includes(fieldName)) {
          fp.handler(value);
          break;
        }
      }
    }

    // ========================================================================
    // Step 3：组装结果（只返回非空值）
    // ========================================================================
    const out: { shotType?: string; emotion?: string; characters?: string[]; keywords?: string[] } = {};
    if (shotType) out.shotType = shotType;
    if (emotion) out.emotion = emotion;
    if (charactersSet.size > 0) out.characters = Array.from(charactersSet);
    if (keywordsSet.size > 0) out.keywords = Array.from(keywordsSet);
    return out;
  }

  /**
   * 🎭 Phase 0：把 parseVlmDescriptionToStructured 的提取结果，合并填补到已有 downstream（或 chunk 对象）上。
   * 原则：只填补"缺口"—— 原对象已有真实值（非空字符串/非空数组）的字段不覆盖，保留高质量的 VLM 原生结构化输出；
   *       只有原生字段为 undefined/空字符串/空数组 时，才用 description 回捞的结果。
   *
   * @param target  要被填补的对象（FrameDetail.downstream 或 chunk 对象）
   * @param desc    用于回捞的原始 VLM description 文本（来自 frame.description 或 chunk.description）
   * @returns       返回传入的 target 引用（原地修改），便于链式调用
   */
  public static fillStructuredFromDescription<
    T extends Record<string, any> & {
      shotType?: string;
      emotion?: string;
      characters?: string[];
      keywords?: string[];
    },
  >(target: T, desc: string | null | undefined): T {
    if (!target) return target;
    const extracted = VisionExtractStrategy.parseVlmDescriptionToStructured(desc);
    // shotType 填补
    if (!String(target.shotType || '').trim() && extracted.shotType) {
      target.shotType = extracted.shotType;
    }
    // emotion 填补（downstream.emotion 也处理一下以防万一，帧级是 downstream.emotion）
    if (!String(target.emotion || '').trim() && extracted.emotion) {
      target.emotion = extracted.emotion;
    }
    // characters 填补（并集到已存在数组上，不直接替换）
    if (extracted.characters && extracted.characters.length > 0) {
      const cur = Array.isArray(target.characters) ? target.characters.filter(Boolean) : [];
      const merged = new Set<string>();
      for (const r of cur) if (typeof r === 'string' && r.trim()) merged.add(r.trim());
      for (const r of extracted.characters) if (r && r.trim()) merged.add(r.trim());
      if (merged.size > 0) target.characters = Array.from(merged);
    }
    // keywords 填补（并集）
    if (extracted.keywords && extracted.keywords.length > 0) {
      const cur = Array.isArray(target.keywords) ? target.keywords.filter(Boolean) : [];
      const merged = new Set<string>();
      for (const k of cur) if (typeof k === 'string' && k.trim()) merged.add(k.trim());
      for (const k of extracted.keywords) if (k && k.trim()) merged.add(k.trim());
      if (merged.size > 0) target.keywords = Array.from(merged);
    }
    // 如果 target 是 FrameDetail.downstream（还带 downstream.emotion / downstream.shotType），
    //   这一步在调用方会先把 extracted 填到 downstream 字段，这里再单独处理 target.top 字段即可。
    return target;
  }

  protected async validate(input: VisionExtractInput): Promise<void> {
    const physicalPath = dehydrateMagicPath(input.mediaPath);
    if (!physicalPath || !fs.existsSync(physicalPath)) throw new Error('视觉提取失败：未找到原始媒体文件');
  }

  /**
   * 执行视觉提取任务
   * 每帧独立VLM分析：场景模式提取的关键帧本身就是场景边界，独立分析最准确
   * 5路并发保证速度，流式推送实现打字机效果
   */
  protected async performTask(
    input: VisionExtractInput, 
    context: ExecutionContext, 
    cacheDir: string,
    onProgress: (p: number, s: string, _results?: any) => void
  ): Promise<VisionExtractOutput> {
    
    /** 解析帧列表：优先使用预抽取帧，否则从视频中提取 */
    const physicalMediaPath = dehydrateMagicPath(input.mediaPath);
    let physicalFrames: string[];
    if (input.framePaths && input.framePaths.length > 0) {
      physicalFrames = input.framePaths
        .map((p: string) => dehydrateMagicPath(p))
        .filter((p: string) => {
          try { return fs.existsSync(p); } catch { return false; }
        });
      if (physicalFrames.length === 0) {
        throw new Error('画面描述失败：未找到已提取的关键帧，请先完成步骤1「素材分析」');
      }
      onProgress(5, `复用步骤1已有帧 ${physicalFrames.length} 张，启动 VLM 逐帧分析...`);
    } else {
      const framesDir = path.join(cacheDir, `${input.mediaId}_frames`);
      const mode = input.framesMode || 'scene';
      const value = input.framesValue || 0.3;
      onProgress(5, '启动物理视神经，正在扫描视频画面...');
      physicalFrames = await VisionProcessor.extractKeyframes(
        physicalMediaPath, framesDir, mode, value,
        (percent) => onProgress(5 + Math.floor(percent * 0.25), `画面解码中: ${percent}%`)
      );

      /** 抽帧降级回退：scene 模式帧数<3 时自动切到 fps 模式 */
      if (mode === 'scene' && physicalFrames.length < 3) {
        AppLogger.warn(LOG_TAGS.MEDIA_ENGINE,
          `[VisionExtract] Scene 模式仅产出 ${physicalFrames.length} 帧，自动降级到 FPS 模式`);
        const fpsFramesDir = path.join(cacheDir, `${input.mediaId}_frames_fps`);
        physicalFrames = await VisionProcessor.extractKeyframes(
          physicalMediaPath, fpsFramesDir, 'fps', 1,
          (percent) => onProgress(5 + Math.floor(percent * 0.25), `降级FPS解码: ${percent}%`)
        );
      }

      if (physicalFrames.length === 0) throw new Error('未能从视频中提取到任何有效画面');
      onProgress(30, `抽取完成，共 ${physicalFrames.length} 个关键帧，启动逐帧 VLM 分析...`);
    }

    /** 从 input.audioResult 或 context.bus 读取 ASR 台词，用于帧-台词时间对齐 */
    let asrLines: { startTime: number; endTime: number; text: string }[] = [];
    try {
      // 🔧 修复：step2 单独执行时 context.bus 无 asr-result，优先从 input.audioResult 读取
      const asrResult = input.audioResult || context.bus.get('asr-result');
      if (asrResult) {
        const rawLines = asrResult.lines || asrResult.asrLines || [];
        asrLines = rawLines.filter((l: any) => (l.originalText || l.text) && !l.isLyric).map((l: any) => {
          // 优先使用毫秒字段，转换为秒；兜底解析字符串
          let startTime: number, endTime: number;
          if (l.startMs !== undefined) {
            startTime = l.startMs / 1000;
          } else if (typeof l.start === 'number') {
            startTime = l.start;
          } else if (typeof l.startTime === 'number') {
            startTime = l.startTime;
          } else {
            const parts = String(l.start || '0').split(':').map(Number);
            startTime = parts.length >= 2 ? parts[0] * 60 + parts[1] : 0;
          }
          if (l.endMs !== undefined) {
            endTime = l.endMs / 1000;
          } else if (typeof l.end === 'number') {
            endTime = l.end;
          } else if (typeof l.endTime === 'number') {
            endTime = l.endTime;
          } else {
            const parts = String(l.end || '0').split(':').map(Number);
            endTime = parts.length >= 2 ? parts[0] * 60 + parts[1] : startTime + 3;
          }
          return { startTime, endTime, text: l.originalText || l.text || '' };
        });
      }
    } catch (e: any) {
      AppLogger.warn(LOG_TAGS.AI_AGENT, `[画面描述] 从 context.bus 读取 ASR 失败: ${e.message}`);
    }

    let allFrames = physicalFrames;
    const totalFrameCount = allFrames.length;

    /** 计算每帧的估算时间点 */
    const estimatedInterval = totalFrameCount > 0 && asrLines.length > 0
      ? (asrLines[asrLines.length - 1].endTime || 7200) / totalFrameCount
      : 4;

    // 🎬 帧真实时间戳（源坐标，毫秒，与 allFrames 顺序对齐）：
    // 优先使用 input.frameTimeMs（步骤1 落库的真实时间轴，长度必须与帧数一致），
    // 缺失/长度不匹配时回退 estimatedInterval 估算并 WARN 提示数据不精确（不掩盖、不兜底）。
    const realFrameTimes = Array.isArray(input.frameTimeMs) ? input.frameTimeMs : undefined;
    const realTimesFinite = !!realFrameTimes && realFrameTimes.length > 0
      && realFrameTimes.every((t: any) => Number.isFinite(Number(t)));
    /** 🛠 P0 修复：此前要求「长度必须完全相等」，否则整批丢弃、全量回退均匀估算时间轴。
     *  实测触发：重抽帧后帧数 665，而上游传入的 frameTimeMs 仍是上一次的 664（差 1 帧），
     *  结果全片真实（非均匀、按场景抽帧）时间轴被丢弃，帧↔切片归位出现秒级偏移。
     *  改为「小差异按序对齐」：长度近似（容差 ≤ max(2, 1%)）时保留真实时间轴——多则截断，
     *  少则尾部按真实平均间隔外推；真实段的非均匀分布不被破坏。差异过大才回退估算（不掩盖）。 */
    const timeLenDiff = realFrameTimes ? Math.abs(realFrameTimes.length - totalFrameCount) : Number.MAX_SAFE_INTEGER;
    const timeLenTolerance = Math.max(2, Math.round(totalFrameCount * 0.01));
    const useRealFrameTimes = realTimesFinite && timeLenDiff <= timeLenTolerance;
    const frameTimesMs: number[] = (() => {
      if (!useRealFrameTimes || !realFrameTimes) {
        return new Array(totalFrameCount).fill(0).map((_, i) => Math.round(i * estimatedInterval * 1000));
      }
      const src = realFrameTimes.map((t: any) => Math.round(Number(t)));
      if (src.length >= totalFrameCount) return src.slice(0, totalFrameCount);
      // 真实时间戳短于帧数：保留真实段，尾部按真实平均间隔外推（避免整批降级）
      const out = [...src];
      const baseIntervalMs = src.length > 1
        ? (src[src.length - 1] - src[0]) / (src.length - 1)
        : estimatedInterval * 1000;
      while (out.length < totalFrameCount) out.push(Math.round(out[out.length - 1] + baseIntervalMs));
      return out;
    })();
    if (useRealFrameTimes) {
      AppLogger.info(LOG_TAGS.AI_AGENT,
        `[画面描述] 🎬 使用帧真实时间戳（源坐标）：${totalFrameCount} 帧，首帧 ${(frameTimesMs[0] / 1000).toFixed(1)}s，末帧 ${(frameTimesMs[totalFrameCount - 1] / 1000).toFixed(1)}s`
        + (timeLenDiff > 0 ? `（长度差 ${timeLenDiff} 帧已按序对齐）` : ''));
    } else if (Array.isArray(input.frameTimeMs)) {
      AppLogger.warn(LOG_TAGS.AI_AGENT,
        `[画面描述] ⚠️ 帧真实时间戳长度(${input.frameTimeMs.length})与帧数(${totalFrameCount})差异过大(>${timeLenTolerance})，回退估算时间轴，asrText 匹配可能不精确`);
    }

    /** 🎬 帧平均时间间隔（秒）：真实时间戳模式按首末帧差值，估算模式用 estimatedInterval */
    const avgIntervalSec = useRealFrameTimes && totalFrameCount > 1
      ? (frameTimesMs[totalFrameCount - 1] - frameTimesMs[0]) / (totalFrameCount - 1) / 1000
      : estimatedInterval;

    /** 🎬 帧 i 的时间区间结束点（秒）：真实时间戳模式下取下一帧时间（非均匀），末帧补平均间隔 */
    const frameEndSecAt = (i: number): number => {
      if (useRealFrameTimes && i < totalFrameCount - 1) return frameTimesMs[i + 1] / 1000;
      return frameTimesMs[i] / 1000 + avgIntervalSec;
    };

    AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] 帧数: ${totalFrameCount}, ASR台词: ${asrLines.length}, 估算间隔: ${estimatedInterval.toFixed(1)}s, 并发: ${CONCURRENT_VLM}`);

    // ========== 🎭 P0.5 自动推导 frameRoles ==========
    // 当 input.frameRoles 未传入但 input.roles[].faces[].frame_index 存在时，
    // 基于 faceFrames@1fps（face 的 frame_index 对应 1 帧/秒）与 VLM 帧 estimatedInterval
    // 的时间对齐，自动构建 frameIdx → 人物名称列表 的映射
    let effectiveFrameRoles = input.frameRoles;
    if (!effectiveFrameRoles && input.roles && input.roles.length > 0 && totalFrameCount > 0) {
      // 🎬 真实时间戳模式下按帧真实时间锚定人物，否则按估算间隔
      const derived = deriveFrameRolesFromFaces(input.roles, totalFrameCount, estimatedInterval, frameTimesMs);
      if (derived) {
        effectiveFrameRoles = derived;
        const anchoredCount = Object.values(derived).filter(arr => arr.length > 0).length;
        AppLogger.info(LOG_TAGS.AI_AGENT,
          `[画面描述] 🎭 P0.5 自动推导 frameRoles 成功：${anchoredCount}/${totalFrameCount} 帧锚定人物（基于 roles.faces.frame_index @1fps → ${useRealFrameTimes ? '帧真实时间戳' : 'VLM 帧 × estimatedInterval'}）`);
      }
    }

    /** 💥 修复：优先使用用户在设置中配置的 VLM 模型，统一走 VlmAdapter 解析渠道 */
    const vlmAdapter = new VlmAdapter(input.modelName);
    const model = vlmAdapter.modelName;

    /** 每帧的描述和JSON数据存储（提前声明，供 P1-1/P1-2 使用，避免 TDZ） */
    const frameDescriptions: string[] = new Array(totalFrameCount).fill('');
    const frameJsonItems: (any | null)[] = new Array(totalFrameCount).fill(null);
    /** 🧹 §20 第4步：键名漂移修复统计（VLM 输出脏键名 → 契约键改名；未知键名单独暴露）。
     *  在缓存查询**之前**声明——L2 缓存回灌路径同样要过 `normalizeFrameKeys`（缓存里可能存着旧脏键）。 */
    const keyRepairStats = { repaired: 0, repairedFuzzy: 0, unknownKeys: new Set<string>(), framesWithDirtyKey: 0 };

    // ========== P1-1: pHash 视觉去重 ==========
    // 计算相邻帧的感知哈希，静态镜头（Hamming 距离 < 5）跳过 VLM，复用前一帧描述
    const pHashResults = PerceptualHasher.batchComputePHash(allFrames);
    /** 需要跳过 VLM 的帧索引集合（静态镜头，复用前一帧描述） */
    const skipFrameIndices = new Set<number>();
    for (let i = 1; i < pHashResults.length; i++) {
      if (PerceptualHasher.isStaticShot(pHashResults[i - 1].hash, pHashResults[i].hash)) {
        skipFrameIndices.add(i);
      }
    }
    if (skipFrameIndices.size > 0) {
      AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] P1-1 pHash 去重：${skipFrameIndices.size} 帧为静态镜头，将复用前一帧描述`);
    }

    // ========== P1-2: L2 SQLite 缓存查询 ==========
    // 按 frame_hash + model_name + prompt_version 查询，命中的帧直接复用缓存结果
    const vlmCache = new VlmFrameCacheRepository();
    const contentHashMap = PerceptualHasher.batchComputeContentHash(allFrames);
    /** framePath → 帧在 allFrames 中的索引 */
    const framePathToIdx = new Map<string, number>();
    allFrames.forEach((p, i) => framePathToIdx.set(p, i));
    const allHashes = Array.from(contentHashMap.values());
    /** ♻️ 忽略缓存：用户勾选「忽略缓存」重跑时，跳过 L2 帧缓存读取，全部帧重新调 VLM */
    const bypassVlmCache = input.bypassCache === true;
    const cachedRecords = bypassVlmCache ? vlmCache.batchGet([], model) : vlmCache.batchGet(allHashes, model);
    if (bypassVlmCache) {
      AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] ♻️ 忽略缓存：跳过 L2 帧缓存，${totalFrameCount} 帧全部强制重算`);
    }
    /** 命中缓存的帧索引集合 */
    const cachedFrameIndices = new Set<number>();
    for (const [framePath, contentHash] of contentHashMap) {
      const idx = framePathToIdx.get(framePath);
      if (idx === undefined) continue;
      const cached = cachedRecords.get(contentHash);
      if (cached) {
        cachedFrameIndices.add(idx);
        // 直接从缓存恢复描述
        try {
          const parsedItem = JSON.parse(cached.resultJson);
          /** 🧹 §20 第4步：缓存回灌同样过键名契约归一化——历史缓存里可能存着脏键
           *  （实测 v5 首轮 3 帧：dramanticConflict / visualAtrosphere / visualAtmoscape），
           *  若不在此处修复，命中缓存的帧会持续丢失对应字段且不再有 VLM 调用机会。 */
          const _cachedKeyNorm = VisionExtractStrategy.normalizeFrameKeys(parsedItem);
          if (_cachedKeyNorm.repaired > 0 || _cachedKeyNorm.repairedFuzzy > 0 || _cachedKeyNorm.unknown.length > 0) {
            keyRepairStats.repaired += _cachedKeyNorm.repaired;
            keyRepairStats.repairedFuzzy += _cachedKeyNorm.repairedFuzzy;
            keyRepairStats.framesWithDirtyKey++;
            _cachedKeyNorm.unknown.forEach((k: string) => keyRepairStats.unknownKeys.add(k));
          }
          frameJsonItems[idx] = _cachedKeyNorm.item;
          frameDescriptions[idx] = cached.description;
        } catch {
          cachedFrameIndices.delete(idx);
        }
      }
    }
    if (cachedFrameIndices.size > 0) {
      AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] P1-2 L2 缓存命中：${cachedFrameIndices.size}/${totalFrameCount} 帧，跳过 VLM 调用`);
    }

    /** LRU Base64 缓存 */
    const MAX_BASE64_IN_MEMORY = 60;
    const base64Cache = new Map<string, string>();
    const getBase64 = (framePath: string): string => {
      if (base64Cache.has(framePath)) {
        const val = base64Cache.get(framePath)!;
        base64Cache.delete(framePath);
        base64Cache.set(framePath, val);
        return val;
      }
      const base64 = fs.readFileSync(framePath, 'base64');
      if (base64Cache.size >= MAX_BASE64_IN_MEMORY) {
        const oldest = base64Cache.keys().next().value;
        if (oldest) base64Cache.delete(oldest);
      }
      base64Cache.set(framePath, base64);
      return base64;
    };

    let completedFrames = 0;
    /** 🔧 逐帧进度单调保护：并发批次下 completedFrames 更新顺序不可控，
     *  用 lastFrameProgress 记录已推送的最大值，后续进度一律 Math.max 保证只增不减、不重复倒退 */
    let lastFrameProgress = 30;
    /** 🔧 fail fast：连续失败计数，成功时清零 */
    let consecutiveFailures = 0;
    /** fail fast 触发后的终止信号 */
    let aborted = false;
    let abortError = '';
    /** 限流批次重试计数（batchIdx → 已重试次数）：重入队不算失败，避免高并发下偶发 429 直接丢帧 */
    const batchRetryCount = new Map<number, number>();
    const framePathsOriginal = input.framePaths || physicalFrames;

    /** 秒 → MM:SS.mm 格式 */
    const formatTimeStr = (sec: number) => {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
    };

    /** 构建单帧的流式推送数据
     *  ⚠️ 字段必须与最终产物 frameDetails（本方法下方 return 处）**同构**：
     *  流式推送会经 usePipelineExecutor 写入前端 store 并可能落库，若此处缺 downstream/characters，
     *  一旦步骤2 中断或未收尾被全覆盖，store 会长期停留"无 downstream 帧"，
     *  导致步骤5 的 shotType/运镜/剧作冲突/美术氛围等结构化字段静默归零（已实测确认）。 */
    const buildPartialFrames = (): FrameDetail[] => {
      const details: FrameDetail[] = [];
      for (let fi = 0; fi < totalFrameCount; fi++) {
        if (!frameDescriptions[fi]) continue;
        const frameTimeSec = frameTimesMs[fi] / 1000;
        const frameEndSec = frameEndSecAt(fi);
        const matchedAsr = asrLines.filter(line =>
          line.startTime <= frameEndSec && line.endTime >= frameTimeSec
        );
        const idx = physicalFrames.indexOf(allFrames[fi]);
        const url = (framePathsOriginal.length > 0 && idx >= 0) ? framePathsOriginal[idx] : allFrames[fi];
        const jsonItem = frameJsonItems[fi];
        const frameAsrText = matchedAsr.map(l => l.text).join(' ');
        /** 与最终产物同口径：占位词归一化 → 再从 description 前缀回捞缺失结构化字段 */
        const downstream = jsonItem
          ? VisionExtractStrategy.normalizeDownstreamFields(jsonItem, frameAsrText)
          : undefined;
        if (downstream && frameDescriptions[fi] && frameDescriptions[fi].trim()) {
          VisionExtractStrategy.fillStructuredFromDescription(downstream, frameDescriptions[fi]);
        }
        /** 顶层 emotion 与最终产物同口径（原生字段 → downstream 回捞值） */
        const topEmotion = (jsonItem?.emotionalState || jsonItem?.emotionTone || '')?.toString().trim()
          || (downstream?.emotion ?? '')?.toString().trim()
          || '';
        details.push({
          url,
          /** 🎬 2026-10-18：补 frameHash —— 流式推送帧必须与最终产物 frameDetails 同构。
           *  此前漏此字段：每批完成即推前端 store 并随项目落库，导致持久化的 vlmFrames
           *  全无帧身份；步骤5 单步重跑只拿到这份 vlmFrames → 帧归属链 0/705 →
           *  P0 无 chunk.frameHashes → P2 帧向量索引 0 帧 → 帧召回返回空集 → 全片 0 匹配。 */
          frameHash: contentHashMap.get(allFrames[fi]) || '',
          description: frameDescriptions[fi],
          asrText: frameAsrText,
          asrTime: matchedAsr.length > 0
            ? `${matchedAsr[0].startTime.toFixed(1)}s-${matchedAsr[matchedAsr.length - 1].endTime.toFixed(1)}s`
            : '',
          timeMs: Math.round(frameTimeSec * 1000),
          timeStr: formatTimeStr(frameTimeSec),
          editing: false,
          confirmed: true,
          emotion: topEmotion,
          downstream,
          characters: effectiveFrameRoles ? (effectiveFrameRoles[fi] || []) : undefined,
        });
      }
      return details;
    };

    // ========== P3: 分层两阶段分析 ==========
    /** Stage 1 全局场景上下文（初始 null，buildGlobalContext 完成后赋值） */
    let globalContext: GlobalSceneContext | null = null;

    /**
     * P3 Stage 1: 构建全局场景摘要
     * 从待分析帧中均匀采样 4 帧代表帧 → 直接发送 4 张图给 VLM 获取全局场景信息
     * （不拼图，避免与 P2 批次拼图逻辑耦合；全局摘要仅 1 次调用 4 帧，拼图收益微小）
     * 获取的全局上下文将注入到 Stage 2 每批次的 prompt，让 VLM 无需重复描述背景
     * @param frames 待分析帧列表
     * @returns 全局场景上下文；构建失败时返回 null（降级为无全局上下文）
     */
    const buildGlobalContext = async (
      frames: { idx: number; path: string }[],
    ): Promise<GlobalSceneContext | null> => {
      if (frames.length === 0) return null;

      try {
        /** 均匀采样 4 帧作为代表帧（覆盖视频不同时间段） */
        const indices = frames.length <= 4
          ? frames.map((_, i) => i)
          : [0, Math.floor(frames.length / 4), Math.floor(frames.length / 2), Math.floor(frames.length * 3 / 4)];
        const sampleFrames = indices.map(i => frames[i]).filter(Boolean);

        /** 全局摘要 prompt：要求返回结构化场景信息 */
        const summaryPrompt = `你是专业的影视画面解析器。请分析以下4张代表帧（来自同一视频的不同时间段），给出全局场景摘要。\n\n请返回 JSON：{"location":"场景地点（如室内办公室/户外街道）","subject":"主体人物特征（如穿黑西装的男子/无人物）","colorTone":"主色调与光影（如暖色调柔和光线）","narrativeTone":"叙事基调（如轻松日常/紧张严肃）"}`;

        /** 直接发送 4 张图（不拼图，与 P2 批次拼图解耦） */
        const messages = [{
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: summaryPrompt },
            ...sampleFrames.map(f => ({
              type: 'image_url' as const,
              image_url: { url: `data:image/jpeg;base64,${getBase64(f.path)}` },
            })),
          ],
        }];

        /** 全局摘要用低 temperature 确保稳定 */
        const summaryFmt = {
          type: 'json_schema' as const,
          json_schema: {
            name: 'global_scene_summary',
            schema: {
              type: 'object',
              properties: {
                location: { type: 'string', description: '场景地点' },
                subject: { type: 'string', description: '主体人物特征' },
                colorTone: { type: 'string', description: '主色调与光影' },
                narrativeTone: { type: 'string', description: '叙事基调' },
              },
              required: ['location', 'subject'],
            },
          },
        };
        const parsed = await vlmAdapter.analyzeJson<any>(messages, 0.3, summaryFmt);

        const ctx: GlobalSceneContext = {
          location: parsed.location || '',
          subject: parsed.subject || '',
          colorTone: parsed.colorTone || '',
          narrativeTone: parsed.narrativeTone || '',
        };

        AppLogger.info(LOG_TAGS.AI_AGENT,
          `[画面描述] P3 全局摘要: 场景=${ctx.location}, 主体=${ctx.subject}, 色调=${ctx.colorTone}`);
        return ctx;
      } catch (e: any) {
        AppLogger.warn(LOG_TAGS.AI_AGENT,
          `[画面描述] P3 全局摘要构建失败，降级为无全局上下文: ${e.message}`);
        return null;
      }
    };

    /**
     * 🚀 批量分块 VLM 分析
     * - P2 拼图模式（2x2/3x3）：先将本批帧拼成单张网格图再发送，节省 Vision Token
     * - 1x1 模式：多图独立发送（按模型最大接收能力打包）
     */
    const processBatch = async (
      batchIdx: number,
      batchFrames: { idx: number; path: string }[],
      layout: MatrixLayout,
    ): Promise<void> => {
      if (batchFrames.length === 0) return;

      /** 获取该批次所有帧的时间区间和对应 ASR 台词 */
      const startIdx = batchFrames[0].idx;
      const endIdx = batchFrames[batchFrames.length - 1].idx;
      const batchStartSec = frameTimesMs[startIdx] / 1000;
      const batchEndSec = frameEndSecAt(endIdx);
      const matchedAsr = asrLines.filter(line =>
        line.startTime <= batchEndSec && line.endTime >= batchStartSec
      );
      const asrText = matchedAsr.map(l => l.text).join(' ');

      /** P0-1：构建精简提示词（防幻觉 + 结构化输出约束）
       * 🎭 注入 roles：让 VLM 知道画面中可能出现的人物名称，描述时直接用名称 */
      const { systemPrompt } = PromptBuilder.buildVisionExtractPrompt(asrText, '', 'vlm_optimized', undefined, input.roles);

      /** 构建帧清单文本：让 VLM 知道每张图的序号、时间及该帧对应台词（台词↔帧映射）。
       *  — 精确配对：只有当「帧时刻」落在某句台词区间（含 ±0.3s 容差）内时才绑定该台词，
       *    而非用帧的时间跨度去覆盖（后者会把相邻台词的标签错配到该帧，造成对应偏差）。
       *    补帧后每句台词中点已有对应帧，故配对几乎一一对应。 */
      const ASR_FRAME_TOL_SEC = 0.3;
      const frameListText = batchFrames.map((f, i) => {
        const fSec = frameTimesMs[f.idx] / 1000;
        const frameAsr = asrLines
          .filter(line => fSec >= line.startTime - ASR_FRAME_TOL_SEC && fSec <= line.endTime + ASR_FRAME_TOL_SEC)
          .map(line => line.text)
          .join(' ');
        const asrSeg = frameAsr ? `｜该帧台词："${frameAsr}"` : '';
        return `第${i + 1}张（视频第${f.idx + 1}帧，时间约${formatTimeStr(fSec)}${asrSeg}）`;
      }).join('\n');
      /** 台词↔帧映射使用指引（拼图/1x1 两条路径共用，避免重复注入） */
      const frameAsrHint = '【台词↔帧映射】下方每张图后标注了该帧时刻对应的台词（该帧落在台词区间内才标注，若无则不标）。'
        + '请结合对应台词理解该帧的剧情语境，但仍严禁复述台词原文、严禁描述画面中不存在的事物。\n';

      // P3: 构建全局上下文注入段（有全局摘要时要求增量描述，减少 Output Token）
      const globalContextPrompt = globalContext
        ? `\n\n【全局场景上下文】\n- 场景: ${globalContext.location}\n- 主体: ${globalContext.subject}\n- 色调: ${globalContext.colorTone}\n- 基调: ${globalContext.narrativeTone}\n\n【增量描述要求】\n- 已知全局背景如上，无需在每帧描述中重复背景信息\n- 只需描述当前帧的具体动作、表情变化和视觉细节`
        : '';

      // 🎭 构建人物名单注入段：让 VLM 在描述时直接使用人物名称
      // 格式示例：【已知人物角色】\n画面中可能出现以下人物，描述时请优先使用其名称：\n- 张三（男，30岁）\n- 李四（女，25岁）
      // 不使用 userPrompt（buildVisionExtractPrompt 返回的 userPrompt 未被消费），独立构建保证拼图/1x1 两条路径都能注入
      const rolesContextPrompt = buildRolesContextPrompt(input.roles);
      // 🎭 P0.5 逐帧角色锚定段：为每帧列出"已检测到的人物"，VLM 无需猜测画面中是谁
      // 当 frameRoles 存在且本批至少一帧有角色时注入，与全局名单互补
      // 使用 effectiveFrameRoles：优先取 input.frameRoles，否则取自动推导结果
      const frameRolesAnchoringPrompt = buildFrameRolesAnchoringPrompt(batchFrames, effectiveFrameRoles);
      // 🎭 人物名称使用指引：仅在有人物名单或帧级锚定时附加，避免无 roles 时出现悬空引用
      const rolesUsageHint = (rolesContextPrompt || frameRolesAnchoringPrompt)
        ? '\n- 若画面中出现【已知人物角色】或【逐帧角色锚定】中的人物，请使用其名称；未在名单中的人物用客观外观描述（如"穿蓝色条纹衬衫的男子"），严禁凭脸猜演员名/角色名'
        : '';

      // P2: 拼图模式 — 先构建网格图（失败则降级为 1x1 多图独立发送）
      let gridResult: { gridPath: string; frameIndices: number[]; layout: MatrixLayout } | null = null;
      if (layout !== '1x1') {
        gridResult = await ContactSheetBuilder.build(batchFrames, layout, cacheDir);
      }

      /** 构建 user content：拼图模式发单张网格图，1x1 模式发多张独立图 */
      const userContent: any[] = [];

      if (gridResult) {
        /** P2 拼图模式：单张网格图，Token 消耗降至 1/N */
        const gridDesc = layout === '2x2'
          ? '2×2 网格图（4 个子图，按 [1][2][3][4] 编号排列）'
          : '3×3 网格图（9 个子图，按 [1]~[9] 编号排列）';
        userContent.push({
          type: 'text',
          text: `${systemPrompt}${globalContextPrompt}${rolesContextPrompt}${frameRolesAnchoringPrompt}\n\n【网格图分析任务】\n这是一张 ${gridDesc}，每个子图按编号对应：\n${frameAsrHint}${frameListText}\n\n【剪辑师准则（Strict Rules）】\n- scene 必须用 2-6 字概括关键场景（如"深夜办公室""车内"）——场景是画面匹配第一抓手，必须写！只禁止无关杂物细节（家具材质/墙壁花纹/衣服款式）\n- narrativeAction 只写戏剧动作（拔枪/按住水杯/猛地抬头）或静态具体状态（人物静坐桌边），禁止环境描写\n- 🔴 占位反例：禁止"无动作"——有人写姿态状态（"男子静坐，双手交叠"），无人写"空镜：空荡走廊，灯光忽明忽暗"\n- emotionalState 写微表情（眼神变化/咬牙/冷笑/脸色阴沉），静态镜头写"面无表情，眼神空洞"等具体状态\n- shotType 必须从 [特写|近景|中景|全景] 中选择\n- 🎥 cameraMovement 必须判断运镜方式：从 [固定|推|拉|摇|移] 中选择，静态镜头写"固定"，禁止"无运镜"\n- 👥 多人物规则（核心）：画面有多个可辨识人物时，必须确定唯一 primarySubject（谁主），secondarySubjects 列陪体（谁次），interaction 写"谁对谁做了什么"（如"张三举枪质问李四"），shotStyle 从 [单人|双人对峙|过肩镜头|群戏|主角+背景人群] 中选\n- 🔴 多人物严禁：禁止分别罗列每个人的穿着外观（"左边黑衣男子，右边戴眼镜女子"是失败描述），必须写人物间的剧情交互；背景路人/群众一律忽略，不写入 secondarySubjects\n- 👥 多人物第 3 条硬约束（interaction 字数）：interaction 交互描述控制在 **15 字以内**（短句禁止啰嗦修饰）——例："张三按李四肩膀"好于"张三走上前轻轻地用右手按住了李四的左肩膀"\n- characters 只写该帧画面中**肉眼可见的人物**：优先用客观外观描述（如"穿蓝色条纹衬衫的男子""短发女子"）；仅在能确定身份时（如与提供的人物名单一致）才使用其姓名\n- 🔴 characters 严禁（违反即错误）：① 严禁写道具/布景/家具/车辆/植物/食物/建筑等**非人物**（如"绿植""窗外路灯""三人围坐沙发""飞机""沙发"）；② 严禁凭脸猜测演员名或角色名（禁止"XX饰演的YY"这类推断，也不许硬套明星名）；无法确定身份就用①中的外观描述\n- 🔴 characters 无人物时输出**空数组 []**（禁止写"无主体人物""无人物"等占位串）\n- subject 写画面核心主体（优先使用已知角色真实姓名，如"张三"；无人用泛称"男子/女子"；空镜写"空镜头"）\n- ⚡ dramaticConflict 写该镜头的剧情看点/张力（如"面临危险""发现秘密""情绪濒临崩溃"；平静镜头写"平静，无冲突"），用于解说钩子提炼\n- visualAtmosphere 仅 2-4 字概括氛围（如"昏暗压抑"），禁止"无氛围"\n- spatialRelation 写人物空间位置/构图（如"主体居中""人物居右"），禁止"无构图"\n- 🔴 严禁输出"无动作/无构图/无氛围/无表情/无/None"等占位词！每个字段必须写肉眼可见的具体内容
- 🎬 keyProps 写画面中关键道具**类别枚举**：必须从 [无道具|武器|文书证件|通信工具|容器载体|工具器械|财物珍宝|其他关键道具] 中选一类（如"武器""文书证件"），无关键道具写"无道具"；严禁写具体道具名，具体道具（如"手枪""旧信封""裂开的牌匾"）写进 scene 或 narrativeAction\n- 👀 eyelineDirection 写主体视线朝向类别枚举：必须从 [LEFT|RIGHT|FRONT|NONE] 中选，仅视线方向清晰可判时写 LEFT/RIGHT/FRONT，视线不可判/空镜/无主体写 NONE（补丁14 跳轴守卫依赖）
- 👗 costume 写主要人物的上装造型（颜色+款式，如"白衬衫""黑色风衣""病号服"）；多人写最突出的一个；空镜/无人物写"无人物"
- 🌦 weatherEnv 写环境介质与时段（如"雨夜街头""室内白天"；可选 晴/阴/雨/雪/雾/夜/黄昏），无法判断写"室内"或"不明"\n- 🎬 materialType 必须从 [real|empty|effect] 中选：real=正常实拍叙事画面；empty=无叙事主体的空镜/纯环境/静物（删掉它剧情不受损）；effect=特效/字幕/黑场/闪白等非实拍素材；有人物在做剧情动作一律写 real\n- keywords 仅保留动作/情绪/道具/人物关键词，剔除环境词\n\n【防幻觉约束】\n- 台词仅供参考，若台词提到的事物在图片中未出现，严禁写入描述\n- 仅描述图片中肉眼可见的内容${rolesUsageHint}\n\n请返回 JSON，格式：{"frames":[{"scene":"关键场景2-6字","subject":"画面核心主体","narrativeAction":"主体核心动作/状态","emotionalState":"微表情情绪","shotType":"特写|近景|中景|全景","cameraMovement":"固定|推|拉|摇|移","primarySubject":"主焦点人物","eyelineDirection":"LEFT|RIGHT|FRONT|NONE","secondarySubjects":["陪体1"],"interaction":"谁对谁做了什么（15字以内）","shotStyle":"单人|双人对峙|过肩镜头|群戏|主角+背景人群","dramaticConflict":"剧情看点/张力","visualAtmosphere":"2-4字氛围","spatialRelation":"构图空间","keyProps":"道具类别枚举:无道具|武器|文书证件|通信工具|容器载体|工具器械|财物珍宝|其他关键道具","costume":"人物上装造型（无人物写无人物）","weatherEnv":"环境介质/时段","materialType":"real|empty|effect","characters":["该帧可见人物的客观外观描述，如穿蓝色条纹衬衫的男子；无人物写 []"],"keywords":["动作或情绪关键词"]}]}\n- frames 数组长度必须等于 ${batchFrames.length}\n- 顺序与网格编号一一对应`,
        });
        userContent.push({
          type: 'image_url',
          image_url: { url: `data:image/jpeg;base64,${getBase64(gridResult.gridPath)}` },
        });
      } else {
        /** 1x1 模式或拼图降级：多图独立发送 */
        userContent.push({
          type: 'text',
          text: `${systemPrompt}${globalContextPrompt}${rolesContextPrompt}${frameRolesAnchoringPrompt}\n\n【批量帧分析任务】\n共 ${batchFrames.length} 张帧图片，按顺序如下：\n${frameAsrHint}${frameListText}\n\n【剪辑师准则（Strict Rules）】\n- scene 必须用 2-6 字概括关键场景（如"深夜办公室""车内"）——场景是画面匹配第一抓手，必须写！只禁止无关杂物细节（家具材质/墙壁花纹/衣服款式）\n- narrativeAction 只写戏剧动作（拔枪/按住水杯/猛地抬头）或静态具体状态（人物静坐桌边），禁止环境描写\n- 🔴 占位反例：禁止"无动作"——有人写姿态状态（"男子静坐，双手交叠"），无人写"空镜：空荡走廊，灯光忽明忽暗"\n- emotionalState 写微表情（眼神变化/咬牙/冷笑/脸色阴沉），静态镜头写"面无表情，眼神空洞"等具体状态\n- shotType 必须从 [特写|近景|中景|全景] 中选择\n- 🎥 cameraMovement 必须判断运镜方式：从 [固定|推|拉|摇|移] 中选择，静态镜头写"固定"，禁止"无运镜"\n- 👥 多人物规则（核心）：画面有多个可辨识人物时，必须确定唯一 primarySubject（谁主），secondarySubjects 列陪体（谁次），interaction 写"谁对谁做了什么"（如"张三举枪质问李四"），shotStyle 从 [单人|双人对峙|过肩镜头|群戏|主角+背景人群] 中选\n- 🔴 多人物严禁：禁止分别罗列每个人的穿着外观（"左边黑衣男子，右边戴眼镜女子"是失败描述），必须写人物间的剧情交互；背景路人/群众一律忽略，不写入 secondarySubjects\n- 👥 多人物第 3 条硬约束（interaction 字数）：interaction 交互描述控制在 **15 字以内**（短句禁止啰嗦修饰）——例："张三按李四肩膀"好于"张三走上前轻轻地用右手按住了李四的左肩膀"\n- characters 只写该帧画面中**肉眼可见的人物**：优先用客观外观描述（如"穿蓝色条纹衬衫的男子""短发女子"）；仅在能确定身份时（如与提供的人物名单一致）才使用其姓名\n- 🔴 characters 严禁（违反即错误）：① 严禁写道具/布景/家具/车辆/植物/食物/建筑等**非人物**（如"绿植""窗外路灯""三人围坐沙发""飞机""沙发"）；② 严禁凭脸猜测演员名或角色名（禁止"XX饰演的YY"这类推断，也不许硬套明星名）；无法确定身份就用①中的外观描述\n- 🔴 characters 无人物时输出**空数组 []**（禁止写"无主体人物""无人物"等占位串）\n- subject 写画面核心主体（优先使用已知角色真实姓名，如"张三"；无人用泛称"男子/女子"；空镜写"空镜头"）\n- ⚡ dramaticConflict 写该镜头的剧情看点/张力（如"面临危险""发现秘密""情绪濒临崩溃"；平静镜头写"平静，无冲突"），用于解说钩子提炼\n- visualAtmosphere 仅 2-4 字概括氛围（如"昏暗压抑"），禁止"无氛围"\n- spatialRelation 写人物空间位置/构图（如"主体居中""人物居右"），禁止"无构图"\n- 🔴 严禁输出"无动作/无构图/无氛围/无表情/无/None"等占位词！每个字段必须写肉眼可见的具体内容\n- 🎬 keyProps 写画面中与剧情相关或主体交互的关键道具/物品（如"裂开的牌匾""手枪""旧信封"），无关键道具写"无道具"\n- 👗 costume 写主要人物的上装造型（颜色+款式，如"白衬衫""黑色风衣"）；多人写最突出的一个；空镜/无人物写"无人物"\n- 🌦 weatherEnv 写环境介质与时段（如"雨夜街头""室内白天"），无法判断写"室内"或"不明"\n- 🎬 materialType 必须从 [real|empty|effect] 中选：real=正常实拍叙事画面；empty=无叙事主体的空镜/纯环境/静物（删掉它剧情不受损）；effect=特效/字幕/黑场/闪白等非实拍素材；有人物在做剧情动作一律写 real\n- keywords 仅保留动作/情绪/道具/人物关键词，剔除环境词\n\n【防幻觉约束】\n- 台词仅供参考，若台词提到的事物在图片中未出现，严禁写入描述\n- 仅描述图片中肉眼可见的内容${rolesUsageHint}\n\n请返回 JSON，格式：{"frames":[{"scene":"关键场景2-6字","subject":"画面核心主体","narrativeAction":"主体核心动作/状态","emotionalState":"微表情情绪","shotType":"特写|近景|中景|全景","cameraMovement":"固定|推|拉|摇|移","primarySubject":"主焦点人物","eyelineDirection":"LEFT|RIGHT|FRONT|NONE","secondarySubjects":["陪体1"],"interaction":"谁对谁做了什么（15字以内）","shotStyle":"单人|双人对峙|过肩镜头|群戏|主角+背景人群","dramaticConflict":"剧情看点/张力","visualAtmosphere":"2-4字氛围","spatialRelation":"构图空间","keyProps":"道具类别枚举:无道具|武器|文书证件|通信工具|容器载体|工具器械|财物珍宝|其他关键道具","costume":"人物上装造型（无人物写无人物）","weatherEnv":"环境介质/时段","materialType":"real|empty|effect","characters":["该帧可见人物的客观外观描述，如穿蓝色条纹衬衫的男子；无人物写 []"],"keywords":["动作或情绪关键词"]}]}\n- frames 数组长度必须等于 ${batchFrames.length}\n- 顺序与图片顺序一一对应`,
        });
        for (const f of batchFrames) {
          userContent.push({
            type: 'image_url',
            image_url: { url: `data:image/jpeg;base64,${getBase64(f.path)}` },
          });
        }
      }

      const messages = [
        { role: 'user', content: userContent },
      ];

      /** P0-1：JSON Schema 强制结构化输出，消除格式解析失败
       * 🎬 shotType：剪辑师准则新增字段，输出特写/近景/中景/全景，供 step3 蒸馏【特写】前缀 */
      const responseFormat = {
        type: 'json_schema' as const,
        json_schema: {
          name: 'vision_frame_analysis',
          schema: {
            type: 'object',
            properties: {
              frames: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                      // 🎬 拉片式场景：交代物理空间+关键陈设/道具布局，不再压缩成2-6字（2-6字会丢掉"牌匾"这类关键空间物品）
                      scene: { type: 'string', description: '场景空间：交代画面所在的物理空间与关键陈设/道具布局，如"昏暗室内，桌面中央放着一面裂开的牌匾，背景墙斑驳"或"车内副驾驶座，挡风玻璃映着雨夜街灯"。不啰嗦材质/花纹/衣料，但空间与关键物品必须说清楚，禁止只用2-6字概括，禁止"无"' },
                      subject: { type: 'string', description: '画面核心主体（优先用已知角色真实姓名，如"张三"；无人用泛称，空镜写"空镜头"）' },
                      // 👥 P0 多人物关系建模：主焦点/陪体/交互/场景分类/角色集合
                      primarySubject: { type: 'string', description: '画面绝对单焦点（剪辑 R4 单焦点门禁判定谁最重要）：优先用已知角色真实姓名，如"张三"；单人画面同 subject；主体为物件/无人物时空镜头写具体物件或"空镜头"' },
                      eyelineDirection: { type: 'string', description: '主体视线朝向（补丁14 跳轴守卫）：LEFT|RIGHT|FRONT|NONE，仅视线清晰可判时写方向，视线不可判/空镜/无主体写 NONE', enum: ['LEFT', 'RIGHT', 'FRONT', 'NONE'] },
                      secondarySubjects: { type: 'array', items: { type: 'string' }, description: '多人物陪体列表：辅助/次要人物（如 ["李四"]）；背景路人/群众禁止入此列' },
                      interaction: { type: 'string', description: '人物间交互动作：谁对谁做了什么（15字内动词主导，如"张三举枪质问角落里的李四"；单人画面写该人物对道具/对象的动作）' },
                      shotStyle: { type: 'string', description: '多人物场景分类：单人|双人对峙|过肩镜头|群戏|主角+背景人群', enum: ['单人', '双人对峙', '过肩镜头', '群戏', '主角+背景人群'] },
                      characters: { type: 'array', items: { type: 'string' }, description: '仅该帧画面中肉眼可见的人物：用客观外观描述（如"穿蓝色条纹衬衫的男子"）；仅在能确定身份时（如与提供的人物名单一致）才用姓名。严禁写道具/布景/家具/车辆/植物/食物等非人物；严禁凭脸猜测演员名或角色名（禁止"XX饰演的YY"）；画面中无人物时输出空数组 []' },
                      // 🎬 拉片式动作：必须包含动作对象/交互道具/对手，让观众仅凭此句就知道"对什么做了什么"
                      narrativeAction: { type: 'string', description: '主体核心动作/状态：必须写明动作对象与交互道具/对手（如"手指轻触牌匾上的裂纹仔细端详"而非"手指轻触裂纹"；"张三举枪质问李四"而非"张三举枪"）。禁止"无动作"；禁止只写动作不写对象' },
                      emotionalState: { type: 'string', description: '主体的微表情/情绪（如眼神/咬牙/冷笑；静态写具体状态，禁止"无表情"占位）' },
                      shotType: { type: 'string', description: '镜头语言：特写|近景|中景|全景', enum: ['特写', '近景', '中景', '全景'] },
                      cameraMovement: { type: 'string', description: '运镜方式：固定|推|拉|摇|移', enum: ['固定', '推', '拉', '摇', '移'] },
                      dramaticConflict: { type: 'string', description: '剧情看点/张力（如"面临危险""发现秘密"；平静写"平静，无冲突"）' },
                      visualAtmosphere: { type: 'string', description: '光影/色调/氛围（2-4字概括，禁止"无氛围"占位）' },
                      spatialRelation: { type: 'string', description: '人物空间位置/构图（如"张三前景居主体，李四后景阴影中"；禁止"无构图"占位）' },
                      // 🎬 关键道具字段：独立展示，避免"牌匾/手枪/信封"这类关键物品被压缩进 keywords 后不可见
                      // A域 v7：keyProps 强制为可枚举类别（补丁8/17 实体相交/稀有料判定），具体道具名由 scene/narrativeAction 描述承载
                      keyProps: { type: 'string', description: '关键道具类别枚举（补丁8/17 实体相交判定）：从 [无道具|武器|文书证件|通信工具|容器载体|工具器械|财物珍宝|其他关键道具] 选一类；无关键道具写"无道具"；具体道具名（如"手枪""旧信封""裂开的牌匾"）写进 scene 或 narrativeAction', enum: ['无道具', '武器', '文书证件', '通信工具', '容器载体', '工具器械', '财物珍宝', '其他关键道具'] },
                      // 🎬 §20 第4步（v5）：服装造型 / 环境介质——同场换装与天气影调判据的数据源
                      costume: { type: 'string', description: '画面主要人物的上装造型：颜色+款式（如"白衬衫""黑色风衣""病号服"）；多人写最突出的一个；空镜或无人物写"无人物"' },
                      weatherEnv: { type: 'string', description: '环境介质与时段：晴/阴/雨/雪/雾/夜/黄昏/室内（如"雨夜街头""室内白天"）；无法判断写"室内"或"不明"' },
                      // 🎬 P4（2026-10-22）：素材类型——空镜/B-Roll 的唯一 VLM 生产者，供抽象旁白句取片
                      materialType: { type: 'string', description: '素材类型（P4 空镜判定）：empty=空镜/纯环境/静物等无叙事主体的可用转场画面（删掉它剧情不受损）；effect=特效/字幕/黑场/闪白等非实拍素材；real=正常实拍叙事画面。有人物在做剧情动作一律写 real', enum: ['real', 'empty', 'effect'] },
                      keywords: { type: 'array', items: { type: 'string' }, description: '画面关键词（仅动作/情绪/道具/人物，禁止环境词）' },
                    },
                    required: ['scene', 'subject', 'primarySubject', 'eyelineDirection', 'secondarySubjects', 'interaction', 'shotStyle', 'narrativeAction', 'emotionalState', 'shotType', 'cameraMovement', 'dramaticConflict', 'visualAtmosphere', 'spatialRelation', 'keyProps', 'costume', 'weatherEnv', 'materialType'],
                  },
              },
            },
            required: ['frames'],
          },
        },
      };

      try {
        const parsed = await vlmAdapter.analyzeJson<any>(messages, 0.2, responseFormat);

        /** 从解析结果提取 frames 数组（兼容裸数组 / {frames:[...]} / 单对象三种形态） */
        let parsedItems: any[] = [];
        if (Array.isArray(parsed)) {
          parsedItems = parsed;
        } else if (parsed?.frames && Array.isArray(parsed.frames)) {
          parsedItems = parsed.frames;
        } else if (typeof parsed === 'object') {
          parsedItems = [parsed];
        }

        // 错就错：模型返回帧数不足本批帧数时抛错，拒绝降级解析
        if (parsedItems.length < batchFrames.length) {
          throw new Error(
            `VLM 返回帧数(${parsedItems.length}) < 本批帧数(${batchFrames.length})，模型未按规范输出`,
          );
        }

        /** P0-2：响应式流 — 逐帧写入并立即推送，不等整个批次解析完 */
        for (let i = 0; i < batchFrames.length; i++) {
          const frameIdx = batchFrames[i].idx;
          /** 🧹 §20 第4步：模型边界键名归一化——脏键名改名为契约键，未知键名保留并计数暴露 */
          const _keyNorm = VisionExtractStrategy.normalizeFrameKeys(parsedItems[i]);
          if (_keyNorm.repaired > 0 || _keyNorm.repairedFuzzy > 0 || _keyNorm.unknown.length > 0) {
            keyRepairStats.repaired += _keyNorm.repaired;
            keyRepairStats.repairedFuzzy += _keyNorm.repairedFuzzy;
            keyRepairStats.framesWithDirtyKey++;
            _keyNorm.unknown.forEach((k: string) => keyRepairStats.unknownKeys.add(k));
          }
          parsedItems[i] = _keyNorm.item;
          const parsedItem = parsedItems[i];
          if (!parsedItem || typeof parsedItem !== 'object') {
            throw new Error(`VLM 第 ${i + 1} 帧返回非对象数据，拒绝降级解析`);
          }
          frameJsonItems[frameIdx] = parsedItem;
          /** P0-3：构建 UI 显示描述（🎬 镜头语言前缀 + 场景，让 UI 一眼可见镜头语言与场景） */
          const shotTag = [
            parsedItem.shotType,
            parsedItem.cameraMovement && parsedItem.cameraMovement !== '固定' ? parsedItem.cameraMovement : '',
          ].filter(Boolean).join('/');
          const shotPrefix = shotTag ? `【${shotTag}】` : '';
          const parts = [
            `${shotPrefix}${parsedItem.narrativeAction || ''}`,
            parsedItem.scene ? `场景:${parsedItem.scene}` : '',
            parsedItem.subject ? `主体:${parsedItem.subject}` : '',
            parsedItem.emotionalState ? `情绪:${parsedItem.emotionalState}` : '',
            parsedItem.visualAtmosphere ? `光影:${parsedItem.visualAtmosphere}` : '',
            parsedItem.spatialRelation ? `空间:${parsedItem.spatialRelation}` : '',
            // 🎬 关键道具独立展示：牌匾/手枪/信封等剧情线索必须可见（原 keywords 有但不展示，导致道具丢失）
            parsedItem.keyProps && parsedItem.keyProps !== '无道具' ? `道具:${parsedItem.keyProps}` : '道具:无道具',
            // 👀 A域 v7 方案A：视线朝向显式展示（NONE=不可判/空镜/无主体，隐藏避免刷屏；LEFT/RIGHT/FRONT 固定展示）
            parsedItem.eyelineDirection && parsedItem.eyelineDirection !== 'NONE' ? `视线:${parsedItem.eyelineDirection}` : '',
            // 🎬 §20 第4步：服装造型 / 环境介质独立展示（同场换装、天气影调判据的可见数据源）
            parsedItem.costume ? `造型:${parsedItem.costume}` : '',
            parsedItem.weatherEnv ? `环境:${parsedItem.weatherEnv}` : '',
            parsedItem.dramaticConflict ? `看点:${parsedItem.dramaticConflict}` : '',
          ].filter(Boolean);
          frameDescriptions[frameIdx] = parts.join(' ');

          completedFrames++;
          /** P0-2：每帧解析完立即推送，前端实时渲染打字机效果
           *  🔧 单调保护：并发批次完成顺序不可控，Math.max(已推送最大值, 计算值) 保证只增不减 */
          const frameProgressPct = Math.max(lastFrameProgress, 30 + Math.floor((completedFrames / totalFrameCount) * 65));
          lastFrameProgress = frameProgressPct;
          onProgress(frameProgressPct, `画面分析 ${completedFrames}/${totalFrameCount} 帧`, {
            partialFrames: buildPartialFrames(),
            completedCount: completedFrames,
            totalCount: totalFrameCount,
          });
        }

        AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] 批次 ${batchIdx + 1} 完成，覆盖帧 ${startIdx + 1}-${endIdx + 1}/${totalFrameCount}，JSON: 成功`);

        // P1-2: 批次成功后写入 L2 缓存（异步非阻塞，不影响主流程）
        try {
          const cacheRecords: VlmCacheRecord[] = [];
          for (let i = 0; i < batchFrames.length; i++) {
            const parsedItem = parsedItems[i];
            if (!parsedItem || typeof parsedItem !== 'object') continue;
            const contentHash = contentHashMap.get(batchFrames[i].path);
            if (!contentHash) continue;
            const shotTag = [
              parsedItem.shotType,
              parsedItem.cameraMovement && parsedItem.cameraMovement !== '固定' ? parsedItem.cameraMovement : '',
            ].filter(Boolean).join('/');
            const shotPrefix = shotTag ? `【${shotTag}】` : '';
            const parts = [
              `${shotPrefix}${parsedItem.narrativeAction || ''}`,
              parsedItem.scene ? `场景:${parsedItem.scene}` : '',
              parsedItem.subject ? `主体:${parsedItem.subject}` : '',
              parsedItem.emotionalState ? `情绪:${parsedItem.emotionalState}` : '',
              parsedItem.visualAtmosphere ? `光影:${parsedItem.visualAtmosphere}` : '',
              parsedItem.spatialRelation ? `空间:${parsedItem.spatialRelation}` : '',
              // 🎬 与 UI 实时推送保持一致：关键道具独立展示
              parsedItem.keyProps && parsedItem.keyProps !== '无道具' ? `道具:${parsedItem.keyProps}` : '道具:无道具',
              // 👀 A域 v7 方案A：视线朝向显式展示（NONE=不可判/空镜/无主体，隐藏避免刷屏；LEFT/RIGHT/FRONT 固定展示）
              parsedItem.eyelineDirection && parsedItem.eyelineDirection !== 'NONE' ? `视线:${parsedItem.eyelineDirection}` : '',
              // 🎬 §20 第4步：与 UI 实时推送同构（缓存 description 必须含新字段，否则命中缓存的帧看不到）
              parsedItem.costume ? `造型:${parsedItem.costume}` : '',
              parsedItem.weatherEnv ? `环境:${parsedItem.weatherEnv}` : '',
              parsedItem.dramaticConflict ? `看点:${parsedItem.dramaticConflict}` : '',
            ].filter(Boolean);
            cacheRecords.push({
              frameHash: contentHash,
              modelName: model,
              // 🔧 与 VlmFrameCacheRepository.PROMPT_VERSION 引用同一常量（当前 v9），
              // 避免此前"查询用v2/写入用v3"不一致导致重跑命中旧短场景缓存
              promptVersion: VlmFrameCacheRepository.PROMPT_VERSION,
              resultJson: JSON.stringify(parsedItem),
              description: parts.join(' '),
            });
          }
          if (cacheRecords.length > 0) {
            vlmCache.batchSet(cacheRecords);
          }
        } catch (e: any) {
          AppLogger.warn(LOG_TAGS.AI_AGENT, `[画面描述] P1-2 缓存写入失败: ${e.message}`);
        }

        consecutiveFailures = 0;
      } catch (err: any) {
        AppLogger.error(LOG_TAGS.AI_AGENT, `[画面描述] 批次 ${batchIdx + 1} 异常: ${err.message}`);

        // � 预算耗尽是**非重试型**错误：重试/退避都不会成功，直接终止并给出可执行提示。
        //   （阿里云百炼 BudgetLimitExceeded 的文案里带 429，若按限流处理会白退避 N 轮）
        if (isBudgetExhaustedError(err) && !aborted) {
          aborted = true;
          abortError = '百炼账号预算已耗尽（BudgetLimitExceeded）。已完成批次均已写入 v9 缓存，'
            + '充值/提高额度后重跑步骤2 只会补跑剩余帧，不会重复计费。';
          AppLogger.error(LOG_TAGS.AI_AGENT, `[画面描述] ${abortError}`);
          return;
        }

        // 🔁 真限流（TPM/RPM）：指数退避后把本批**重新入队**，不计入 fail-fast；
        //    高并发下偶发 429 属正常，重试 3 次仍失败才记一次失败。
        const rateLimited = isRateLimitError(err);
        if (rateLimited && !aborted) {
          // 🔧 重试计数按「批内首帧下标」做键：重入队后 batchIdx 会被重算，用它当键会无限重试
          const retryKey = batchFrames[0]?.idx ?? batchIdx;
          const tries = batchRetryCount.get(retryKey) || 0;
          if (tries < MAX_RATE_LIMIT_RETRIES) {
            batchRetryCount.set(retryKey, tries + 1);
            const backoff = Math.min(
              RATE_LIMIT_BACKOFF_MAX_MS,
              RATE_LIMIT_GLOBAL_BACKOFF_MS * Math.pow(2, tries),
            );
            AppLogger.warn(LOG_TAGS.AI_AGENT,
              `[画面描述] 批次 ${batchIdx + 1} 触发限流，退避 ${backoff}ms 后重试（${tries + 1}/${MAX_RATE_LIMIT_RETRIES}）`);
            await sleep(backoff);
            batchQueue.push({ frames: batchFrames, layout });
            return;
          }
          AppLogger.warn(LOG_TAGS.AI_AGENT,
            `[画面描述] 批次 ${batchIdx + 1} 限流重试 ${MAX_RATE_LIMIT_RETRIES} 次仍失败，计入失败`);
        }

        consecutiveFailures++;
        if (consecutiveFailures >= FAIL_FAST_THRESHOLD && !aborted) {
          aborted = true;
          abortError = `连续 ${consecutiveFailures} 批 VLM 调用失败，已终止。最后错误：${err.message}`;
          AppLogger.error(LOG_TAGS.AI_AGENT,
            `[画面描述] 连续 ${consecutiveFailures} 批失败，终止剩余任务。最后错误: ${err.message}`);
        }
      } finally {
        // P2: 清理本批次的拼图临时文件
        if (gridResult) ContactSheetBuilder.cleanup(gridResult.gridPath);
      }

      const progressPct = Math.max(lastFrameProgress, 30 + Math.floor((completedFrames / totalFrameCount) * 65));
      lastFrameProgress = progressPct;
      onProgress(progressPct, `画面分析 ${completedFrames}/${totalFrameCount} 帧...`);
    };

    /** 将所有帧分块（P1-1/P1-2：跳过静态帧和缓存命中帧；P2：按 matrixMode 决定批次大小） */
    const framesToAnalyze: { idx: number; path: string }[] = [];
    for (let i = 0; i < totalFrameCount; i++) {
      // P1-1: pHash 判定为静态镜头的帧，跳过 VLM（描述在 VLM 完成后复用前一帧）
      if (skipFrameIndices.has(i) && i > 0) {
        continue;
      }
      // P1-2: 缓存命中的帧已恢复描述，跳过
      if (cachedFrameIndices.has(i)) {
        continue;
      }
      framesToAnalyze.push({ idx: i, path: allFrames[i] });
    }

    // P2: 解析 matrixMode → effectiveLayout
    const rawMatrixMode = input.matrixMode || 'auto';
    const effectiveLayout: MatrixLayout =
      rawMatrixMode === 'auto'
        ? ContactSheetBuilder.autoSelectLayout(avgIntervalSec)
        : rawMatrixMode;
    const cellCount = ContactSheetBuilder.getCellCount(effectiveLayout);
    /** 拼图模式下每批 cellCount 帧；1x1 模式下每批 MAX_BATCH_IMAGES 帧 */
    const batchStep = effectiveLayout === '1x1' ? MAX_BATCH_IMAGES : cellCount;

    /** 批次结构：frames + 该批次的布局（不足整除时降级为 1x1） */
    interface Batch { frames: { idx: number; path: string }[]; layout: MatrixLayout; }
    const batches: Batch[] = [];
    for (let i = 0; i < framesToAnalyze.length; i += batchStep) {
      const slice = framesToAnalyze.slice(i, i + batchStep);
      // 拼图模式下，不足 cellCount 的最后一批降级为 1x1 独立发送
      const layout: MatrixLayout =
        effectiveLayout !== '1x1' && slice.length < cellCount ? '1x1' : effectiveLayout;
      batches.push({ frames: slice, layout });
    }

    /** 静态帧 + 缓存命中帧提前计入完成数，确保进度计算正确 */
    const skippedCount = totalFrameCount - framesToAnalyze.length;
    completedFrames = skippedCount;
    if (skippedCount > 0) {
      AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] P1 跳过 ${skippedCount} 帧（pHash 静态 ${skipFrameIndices.size} + L2 缓存 ${cachedFrameIndices.size}），实际需分析 ${framesToAnalyze.length} 帧`);
      /** 推送已跳过帧的描述到前端（含缓存命中） */
      if (skippedCount > 0) {
        const skipPct = Math.max(lastFrameProgress, 30 + Math.floor((completedFrames / totalFrameCount) * 65));
        lastFrameProgress = skipPct;
        onProgress(skipPct, `画面分析 ${completedFrames}/${totalFrameCount} 帧（含缓存命中）`, {
          partialFrames: buildPartialFrames(),
          completedCount: completedFrames,
          totalCount: totalFrameCount,
        });
      }
    }

    AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] 批量模式：${framesToAnalyze.length} 帧分为 ${batches.length} 批，布局 ${effectiveLayout}（cell=${cellCount}），并发 ${CONCURRENT_VLM}`);

    // P3 Stage 1: 构建全局场景摘要（在批次分析前执行，注入到后续所有批次）
    // 阈值：待分析帧数 >= 4（一个 2x2 批次）时才构建，帧数少时一次性分析即可
    const GLOBAL_SUMMARY_MIN_FRAMES = 4;
    if (framesToAnalyze.length >= GLOBAL_SUMMARY_MIN_FRAMES) {
      /** 🔧 修复进度倒退：原 28 低于"抽取完成"的 30，且可能低于缓存命中分支已推送值，
       *  统一走单调保护（不低于已推送最大值） */
      const globalSummaryPct = Math.max(lastFrameProgress, 30);
      lastFrameProgress = globalSummaryPct;
      onProgress(globalSummaryPct, '正在构建全局场景摘要...');
      globalContext = await buildGlobalContext(framesToAnalyze);
      // 🔧 关键修复：全局摘要刚完成了一次大输入 VLM 请求，与批次1请求之间强制冷却，
      // 避免在服务商 60s TPM/RPM 滑动窗口内瞬间堆积连续请求
      if (globalContext !== null) {
        AppLogger.debug(LOG_TAGS.AI_AGENT,
          `[画面描述] P3 全局摘要完成，与批次分析间冷却等待 ${GLOBAL_CONTEXT_BATCH_COOLDOWN_MS}ms`);
        await sleep(GLOBAL_CONTEXT_BATCH_COOLDOWN_MS);
      }
    }

    /** 并发调度批次（带错峰延迟，避免瞬间并发把 QPS 打爆） */
    const batchQueue = batches.slice();
    const running: Promise<void>[] = [];
    /** 已启动过的批次计数器（用于错峰递增偏移） */
    let launchedCount = 0;
    while (batchQueue.length > 0 || running.length > 0) {
      if (aborted) break;
      while (batchQueue.length > 0 && running.length < CONCURRENT_VLM && !aborted) {
        const batchIdx = batches.length - batchQueue.length;
        const batch = batchQueue.shift()!;
        // 🔧 批次错峰：第 N 个启动的批次在真正创建请求前等待 N × BATCH_STAGGER_MS
        // 🚀 提速后 BATCH_STAGGER_MS=100ms：6 路并发下第 6 批最多延迟 500ms，
        //    既避免所有并发请求在同一毫秒瞬时打满 QPS，又不拖慢整体进度
        const staggerDelay = launchedCount * BATCH_STAGGER_MS;
        launchedCount++;
        const promise = (async () => {
          if (staggerDelay > 0) await sleep(staggerDelay);
          await processBatch(batchIdx, batch.frames, batch.layout);
        })().then(() => {
          const idx = running.indexOf(promise);
          if (idx >= 0) running.splice(idx, 1);
        });
        running.push(promise);
      }
      if (running.length > 0) {
        await Promise.race(running);
      }
    }

    /** 🔧 fail fast：等待已投递的并发任务完成后，若已终止则抛错 */
    if (running.length > 0) {
      await Promise.allSettled(running);
    }
    if (aborted) {
      throw new Error(`画面描述中止：${abortError}`);
    }

    /** 释放 LRU 缓存 */
    base64Cache.clear();

    /** P1-1: VLM 完成后，对 pHash 静态镜头帧复用前一帧描述和 JSON 数据 */
    for (let i = 1; i < totalFrameCount; i++) {
      if (skipFrameIndices.has(i)) {
        frameDescriptions[i] = frameDescriptions[i - 1] || '';
        frameJsonItems[i] = frameJsonItems[i - 1] || null;
      }
    }

    const validCount = frameDescriptions.filter(d => d.trim()).length;
    AppLogger.info(LOG_TAGS.AI_AGENT, `[画面描述] 全部完成，总帧数: ${totalFrameCount}，有效描述: ${validCount}，覆盖率: ${((validCount / totalFrameCount) * 100).toFixed(1)}%`);

    /** 🧹 §20 第4步 诊断：键名漂移修复明细（0 也要打——否则无法区分"没脏键"与"这段代码没跑"） */
    AppLogger.info(LOG_TAGS.AI_AGENT,
      `[画面描述] 🧹 JSON 键名契约校验：脏键帧=${keyRepairStats.framesWithDirtyKey}/${totalFrameCount} `
      + `结构改名=${keyRepairStats.repaired} 拼写改名=${keyRepairStats.repairedFuzzy} `
      + `未知键=${keyRepairStats.unknownKeys.size > 0 ? [...keyRepairStats.unknownKeys].join('/') : '无'}`);

    /** 构建每帧完整信息 */
    const frameDetails: FrameDetail[] = allFrames.map((fp: string, i: number) => {
      const frameTimeSec = frameTimesMs[i] / 1000;
      const frameEndSec = frameEndSecAt(i);
      const matchedAsr = asrLines.filter(line =>
        line.startTime <= frameEndSec && line.endTime >= frameTimeSec
      );
      const idx = physicalFrames.indexOf(fp);
      const url = (framePathsOriginal.length > 0 && idx >= 0) ? framePathsOriginal[idx] : fp;
      const jsonItem = frameJsonItems[i];

      /** P0-3：提取下游瘦身上下文（action/emotion/keywords/shotType/asrText），供 step3 直接消费
       * 🎬 shotType 透传：step3 用于蒸馏【特写】前缀，让 LLM 一眼看到镜头语言
       * 💬 asrText 透传：该帧时间区间匹配到的 ASR 台词，step3 无需重新按时间戳匹配 */
      const frameAsrText = matchedAsr.map(l => l.text).join(' ');
      /** GAP 3：下游规范化 — VLM 违规输出的"无/None/null/空数组"等占位词一律转 undefined（错就错不兜底假值） */
      let downstream = jsonItem
        ? VisionExtractStrategy.normalizeDownstreamFields(jsonItem, frameAsrText)
        : undefined;
      /** 🔧 Phase 0 双保险（帧级）：若 VLM 违反约定没填结构化字段（shotType/emotion/…），
       *  但 description 自然语言里其实写了 【中景】/主体:/情绪: 这类前缀，
       *  我们用 parseVlmDescriptionToStructured 从文本里正则回捞，填补缺口。
       *  （绝不覆盖已有非空值，只填空，确保原生高置信度结构化输出优先） */
      if (downstream && frameDescriptions[i] && frameDescriptions[i].trim()) {
        VisionExtractStrategy.fillStructuredFromDescription(downstream, frameDescriptions[i]);
      }

      /**
       * 🎭 P0.5 帧级锚定：从 effectiveFrameRoles 取本帧已检测到的人物名称列表
       * effectiveFrameRoles 已在上方自动推导（基于 roles.faces.frame_index @1fps → VLM 帧 × estimatedInterval）
       * 未启用帧级锚定时 effectiveFrameRoles 为 undefined，characters 字段不写入
       */
      const frameCharacters = effectiveFrameRoles ? (effectiveFrameRoles[i] || []) : undefined;

      /** 顶层 emotion 字段兜底：L1316 原来只从 jsonItem 原生取，若 VLM 漏填但我们刚才从 description 填补到 downstream.emotion，
       *  则把该值同步到顶层，供 SemanticAnalyzeStrategy.L157 的帧描述聚合逻辑（它读的是 f.emotion 顶层）读到 */
      const topEmotion = (jsonItem?.emotionalState || jsonItem?.emotionTone || '')?.toString().trim()
        || (downstream?.emotion ?? '')?.toString().trim()
        || '';

      return {
        url,
        /** 🎬 P0（2026-09-30）：帧内容 hash（md5 of 帧图像二进制）随帧落库。
         *  与 vlm_frame_cache 的 frame_hash 同源（同一 contentHashMap），是"帧 → 镜头"归属链的
         *  身份基准：步骤5 聚合时把涵盖帧的 hash 挂到 chunk.frameHashes，帧级召回（P2/P3）据此
         *  回查帧描述与向量。此前只用于缓存查询、**从不落库**，导致帧身份一出步骤2 就丢失。 */
        frameHash: contentHashMap.get(fp) || '',
        description: frameDescriptions[i] || '',
        asrText: matchedAsr.map(l => l.text).join(' '),
        asrTime: matchedAsr.length > 0
          ? `${matchedAsr[0].startTime.toFixed(1)}s-${matchedAsr[matchedAsr.length - 1].endTime.toFixed(1)}s`
          : '',
        timeMs: Math.round(frameTimeSec * 1000),
        timeStr: formatTimeStr(frameTimeSec),
        editing: false,
        confirmed: !!(frameDescriptions[i] && frameDescriptions[i].trim()),
        emotion: topEmotion,
        downstream,
        characters: frameCharacters,
      };
    });

    onProgress(95, '画面感知完成，正在同步系统总线...');

    /** P0-3：构建下游瘦身上下文，供 step3 直接消费，减少 step3 Input Token */
    const downstreamContext = {
      shots: frameDetails.map(f => ({
        ...(f.downstream || { action: '', emotion: '', keywords: [] }),
        // 🎬 帧真实时间戳（源坐标，原视频绝对时间）透传：step3 据此构建真实时间轴 chunk，不再按 ASR 行数均分
        timeMs: f.timeMs,
        // 💬 ASR 台词冗余透传：step3 直接消费，无需再按时间戳匹配
        asrText: f.asrText,
      })),
    };

    /** 🎬 全片剧情故事线：各帧 action 按时序串联，供 step3 感知"开场-发展-冲突-转折"连贯剧情 */
    const storyLine = buildStoryLineFromFrames(frameJsonItems);

    return {
      framesCount: totalFrameCount,
      sceneDescriptions: frameDescriptions.join('\n'),
      framePaths: frameDetails.map(f => f.url),
      frames: frameDetails,
      storyLine,
      downstreamContext,
    };
  }
}
