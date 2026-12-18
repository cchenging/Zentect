// 📁 路径：src/main/engine/strategies/ScriptGenStrategy.ts
import { BaseNodeStrategy, ExecutionContext } from './BaseNodeStrategy';
import { SemanticAnalyzeStrategy } from './SemanticAnalyzeStrategy';
/** 🎬 S2 分镜开单（2026-09-20 用户拍板）：开单从「步骤5 内」提前到「步骤3 完成后自动触发」，
 *  步骤3 产物即母句序列，构造与步骤5 完全同口径的 query 直接开单落盘；
 *  步骤5 时 openOrders 命中缓存只回填 query、不重复调 LLM（省步骤5 时间）。 */
import { StoryboardAgent, resolveStoryboardOpen } from '../storyboard/StoryboardAgent';
import { LLMFactory } from '../adapters/LLMFactory';
import { AppLogger } from '../../core/AppLogger';
import { LexiconFilter } from '../lexicon/LexiconFilter';
import { NetworkPipeline } from '../../core/NetworkPipeline';
import { PERSONAS } from '../prompts/personas';
import { CONSTRAINTS } from '../prompts/constraints';
import { LOG_TAGS } from '@modules/infra/logger/LogConstants';
import { breakLongParagraphs } from '@modules/pipeline/step3-script/frontend/breakLongParagraphs';
// 🎯 匹配单位 SSOT：模式开关（ZENTECT_SCRIPT_MATCH_UNIT）+ 完整句计数 + 诊断读数纯函数
import {
  resolveScriptMatchUnitMode,
  countCompleteSentences,
  summarizeScriptMatchUnits,
} from '../../../shared/utils/scriptMatchUnit';
// SSOT：三档原声策略 ⇔ 密度折减系数 DR 唯一映射表，直接引用契约层单源（与前端档位切换同表）
import { DENSITY_RATIO_BY_AUDIO_STRATEGY, ORIGINAL_AUDIO_RATIO_MAX } from '../../../shared/types/entities/editor';
// ⏱️ 配音时长预估 SSOT（字数 ÷ 有效语速）：与画面时间槽 durationMs 严格区分
import { estimateTtsDurationMs } from '../../../shared/utils/ttsDurationEstimate';
// 🎭 风格包（人格 × 浓度）：只重写语体，叙事结构仍由 STYLE_PROMPTS 结构预设决定
import { buildStylePackDirective, type StylePack } from '../../../shared/types/entities/stylePack';
// 🎙️ 原声引用配额规划（纯函数）：统一成片口径、结构包围、引用窗收敛，不依赖 LLM 自觉
import { planOriginalQuotes, isMusicDominantAsrWindow, type QuoteCandidateShot } from './originalQuotePlanner';
// 🧹 旁白标点归一（破折号/冒号 → 逗号停顿）：产物定稿前统一清洗，避免字幕卡与 TTS 出现悬空标点
import { normalizeNarrationPunctuation } from '../../../shared/utils/scriptPunctuation';
// 🎞️ 体裁档案（用户直选体裁 → 写作策略）+ 通用体检（指标/确定性修复），均为纯函数
import { buildNarrationProfile, buildNarrationDirectives } from './narrationProfile';
import { applyDeterministicFixes, lintNarration } from './narrationLint';
import { selectRepairTargets, buildRepairPrompt, applyRepairResult } from './narrationRepair';

/** 原声段落占比上限开关：全片 `keepOriginalAudio=true` 段落数 / 总段落数 的上限（0~1）。 */
export const ORIGINAL_RATIO_MAX_ENV = 'ZENTECT_ORIGINAL_RATIO_MAX';
/** 缺省上限：取契约层 SSOT（20%），页面说明与引擎硬修正同源。实测历史异常（原声 53%）主要来自 prompt 主动鼓励「过渡镜头一律留原声」。 */
export const DEFAULT_ORIGINAL_RATIO_MAX = ORIGINAL_AUDIO_RATIO_MAX;

/**
 * 函数级中文注释：读原声占比上限 `ZENTECT_ORIGINAL_RATIO_MAX`（0~1 小数）。
 * 未设/非法/越界一律回退缺省 20%；显式 1 表示不限制（纯解说档本就不会标原声）。
 *
 * @returns 原声段落占比上限（0~1）
 */
export function resolveOriginalRatioMax(): number {
  try {
    const proc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process;
    const raw = String(proc?.env ? proc.env[ORIGINAL_RATIO_MAX_ENV] : '').trim();
    if (!raw) return DEFAULT_ORIGINAL_RATIO_MAX;
    const val = Number(raw);
    if (!Number.isFinite(val) || val < 0 || val > 1) return DEFAULT_ORIGINAL_RATIO_MAX;
    return val;
  } catch {
    return DEFAULT_ORIGINAL_RATIO_MAX;
  }
}

/**
 * 函数级中文注释：统计原声段落占比（诊断/告警口径）。
 * 分母为全部产出段落（原声段 + 解说段），分子为 `keepOriginalAudio=true` 的段落数。
 *
 * @param shots 产出分镜/段落数组
 * @returns 总段数、原声段数、原声占比（total=0 时占比记 0）
 */
export function summarizeOriginalAudio(
  shots: Array<{ keepOriginalAudio?: boolean }>,
): { total: number; original: number; ratio: number } {
  const total = Array.isArray(shots) ? shots.length : 0;
  const original = total > 0 ? shots.filter((s) => s?.keepOriginalAudio === true).length : 0;
  return { total, original, ratio: total > 0 ? original / total : 0 };
}

export interface ScriptGenInput {
  modelName?: string;
  customPrompt?: string;
  /** 用户选择的文案风格 */
  scriptStyle?: string;
  /** 🎭 风格包（人格 × 浓度）：只重写语体，与 scriptStyle 的结构预设正交 */
  stylePack?: StylePack;
  /** 融合方案的解说控制参数（替代旧版 R/S/T/P） */
  pipelineParams?: import('../../../shared/types/entities/editor').PipelineParams;
  /** 用户选择的语速（字/秒） */
  speechRate?: number;
  /** 上游视觉结果 */
  visionResult?: any;
  /** 上游听觉/ASR 结果 */
  audioResult?: any;
  /**
   * 🎭 step1 识别出的人物角色列表，注入到 step3 prompt 中
   * 让 LLM 生成解说词时使用统一人物名称，避免"男子/女子"等模糊代称
   * 元素结构：{ id, name, representative?, mergedRoles? }
   */
  roles?: Array<{ id: string; name: string; representative?: any; mergedRoles?: any[] }>;
}

export interface LexiconMark {
  word: string;
  level: 'high' | 'medium' | 'low';
  replaced: boolean;
}

export interface GeneratedShot {
  /** ✅ 身份键统一：出生处唯一主键（seg_N 全局唯一），消费点一律读 id 做编辑/时间轴定位；
   *  与 shotId 同值并存，shotId 仅供兼容遗留消费点过渡，不再作为主身份键 */
  id: string;
  shotId: string;
  text: string;
  cleanText: string;
  flagged: boolean;
  replaced: boolean;
  lexiconMarks: LexiconMark[];
  duration: number;
  emotion?: string;
  /** 判别联合标记（对齐契约层 ScriptParagraph.type）：narration=解说段 / original_audio=原声保留段，与 keepOriginalAudio 双口径并存过渡 */
  type?: 'narration' | 'original_audio';
  /** 原声段落标记：文案生成按原声策略标记"留原声"的段落（keep_key/original_main），下游 TTS 跳过合成、匹配锁定原片时间段 */
  keepOriginalAudio?: boolean;
  /** 🎭 P1 角色组合匹配：本段解说词对应的视频片段中出现的人物名集合（来自 step2 VLM 角色锚定），透传到步骤5 Query 端做角色契合匹配 */
  characters?: string[];
  /** 🎯 P3 画面意图：本段解说词"应配什么画面"的画面语言描述（主体/动作/场景/景别/氛围），
   *  步骤5 以此为匹配查询依据，与切片描述做文本↔文本语义匹配（替代解说词文本↔画面的跨空间错位） */
  visualIntent?: string;
  /** 🎯 P3 时间轴锚定：本段解说词对应的画面时间起点（ms），来自步骤2 微切分 chunk，供步骤5 锚定切片 */
  startMs?: number;
  /** 🎯 P3 时间轴锚定：本段解说词对应的画面时长（ms） */
  durationMs?: number;
  /** ⏱️ 配音时长预估（ms）：最终文案定稿后按「可读字数 ÷ (语速 × 0.85)」统一回填，
   *  与 durationMs（画面时间槽）严格区分；步骤4 校验真实配音偏差、步骤5 配音缺失时回退时间槽 */
  ttsEstDurationMs?: number;
  /** 🎬 决策 #6：抽象旁白标记。True = 本段为**无具体人物/动作/事件**的评论/感叹/隐喻/格言/时间流逝类
   *  抽象抒情（判定口径：删掉此句不影响剧情信息），步骤5 匹配时语义主分改由景别分级抽象分取代
   *  （空镜/远景优先），并跳过关键词/情绪路由。
   *  ⚠️ 该字段必须贯通 LLM → parsed → 断句子句 → parsedShots → matchQueries，
   *  任一环丢弃都会让抽象路由静默失效（历史缺陷：全链路从未传递，路由形同虚设）。 */
  isAbstractNarration?: boolean;
  /** 🎯 匹配单位：本段所属「完整句」的稳定 id（sentence 档由断句器写入，legacy 档不产出）。
   *  步骤5 查询端按它把同一完整句的各碎片折叠成一条匹配 query（一个完整句 = 一个匹配单位），
   *  匹配结果再按同一 id 回填到该完整句覆盖的全部碎片/子句（沿用既有 id 映射，不新造映射表）。 */
  matchUnitId?: string;
  /** 🎙️ 原声保留段音频源：步骤3 生成阶段用 ASR 精确锁定原声台词在源片中的时间窗（源坐标）。
   *  缺失（ASR 未命中）时置空，由 Normalizer 按 chunk 时间轴 fallback（近似），不伪造精确值。 */
  audioSource?: {
    sourceStartMs: number;
    sourceEndMs: number;
    transcript: string;
    duckingBgm: boolean;
    /** 逐行台词（含起止时间，源坐标）：导出层按行拆字幕条；行级归属去重按它做排他 */
    asrSubLines?: OriginalOwnershipLine[];
  };
}

/** 风格到 Prompt 指令的映射（重写：去掉废话文学，改为专业解说方向） */
const STYLE_PROMPTS: Record<string, string> = {
  '爆款短视频': '抖音/快手快剪风格：前3秒必须制造强钩子（悬念/冲突/反转），多用短句快切、网感词（"绝了"、"细思极恐"、"降维打击"），节奏紧凑，每句都为拉高完播率服务。适合短时长高密度内容。',
  '深度解说': 'B站长视频风格：硬核分析镜头语言与导演隐喻，剖析人物动机和剧情结构，善用"命运的齿轮"、"戏剧性的转变"等文学化表达，逻辑层层递进，适合15分钟以上的深度内容。',
  '评述视角': '主观点评风格：输出明确观点与价值判断，善用金句提炼和对比论证，带有强烈的个人立场（"这一波操作我给满分"、"这才是真正的XX"），适合UP主个人IP输出。',
  '情感叙事': '感性叙事风格：以细腻笔触描绘画面中的情绪流动，善用比喻和意象（"他的眼神像熄灭的烟头"），在平淡场景中挖掘深层情感共鸣，适合情感类、文艺类内容。',
  '悬疑推理': '悬疑营造风格：用层层设问和伏笔构建悬念，每一句解说都是线索碎片（"注意看他的手"、"这个细节很多人都忽略了"），引导观众在脑中拼凑真相，节奏张弛有度。',
  '硬核科普': '知识科普风格：以严谨客观的语气进行知识性解说，注重事实准确性和逻辑清晰度，适当引用专业术语但保持通俗易懂，适合科技/历史/自然类内容。',
};

/**
 * 函数级中文注释：判断一句文案是否已「完结收尾」（全链路单一真源）。
 * 句号/叹号/问号是标准收尾；中文省略号「…」与连续英文点「...」也是合法的悬置收尾（剧本常见），
 * 不得判为半截句（历史缺陷：单阶段校验认「…」、两阶段校验不认，导致合法悬尾句连续两次被判脏数据、整次生成失败）。
 * 允许结尾追加收尾引号/括号（如「。」「……」）。
 *
 * @param text 待判定文案
 * @returns true=已完结；空串=false
 */
export function isSentenceFinished(text: string): boolean {
  const t = String(text ?? '').trim();
  if (!t) return false;
  return /[。！？!?…](?:["'"”’」』）)】]*)$/.test(t)
    || /\.{2,}(?:["'"”’」』）)】]*)$/.test(t);
}

/**
 * 🎬 叙事骨架 → 提示词块（先规划后写）。
 * 阶段A 原本只产出「剧情是什么」（logline/arc/keyTurns），本函数把新增的 spine（开场钩子/铺垫/转折/高潮/收尾未解问题）
 * 与 beats（按 chunk 排列的节拍表）转成阶段B 可执行的讲述纪律：讲什么、按什么顺序、末段落在哪。
 *
 * @param plotOutline 阶段A 大纲（含 spine/beats）
 * @param chunkIdsInScope 本章 chunkId 集合（两阶段按章裁剪节拍；单阶段不传，全片节拍）
 * @returns 提示词块；大纲无 spine/beats 时返回空串（不注入，保持旧行为）
 */
function buildStoryPlanBlock(plotOutline: any, chunkIdsInScope?: string[]): string {
  const spine = plotOutline?.spine;
  const allBeats: any[] = Array.isArray(plotOutline?.beats) ? plotOutline.beats : [];
  const scope = chunkIdsInScope ? new Set(chunkIdsInScope.map((c) => String(c ?? '').trim()).filter(Boolean)) : null;
  const beats = scope
    ? allBeats.filter((b: any) => {
        const cid = String(b?.chunkId || '').trim();
        if (!cid) return false;
        for (const v of scope) { if (v === cid || v.startsWith(cid) || cid.startsWith(v)) return true; }
        return false;
      })
    : allBeats;
  const hasSpine = spine && typeof spine === 'object' && !Array.isArray(spine);
  if (!hasSpine && beats.length === 0) return '';

  const spineLines: string[] = [];
  const pick = (key: string, label: string): void => {
    const v = String(spine?.[key] ?? '').trim();
    if (v) spineLines.push(`- ${label}：${v}`);
  };
  pick('hook', '开场钩子');
  pick('setup', '铺垫');
  pick('turn', '转折');
  pick('climax', '高潮');
  pick('openQuestion', '收尾未解问题');

  const blocks: string[] = [];
  if (spineLines.length > 0) blocks.push(`【叙事骨架 · 讲述计划】\n${spineLines.join('\n')}`);
  if (beats.length > 0) {
    const lines = beats.map((b: any, i: number) => {
      const cid = String(b?.chunkId || '').trim();
      const beat = String(b?.beat || '').trim();
      const emo = String(b?.emotion || '').trim();
      return `  ${i + 1}. [${cid}] ${beat}${emo ? `（情绪：${emo}）` : ''}`;
    });
    blocks.push(`【节拍分配 · 必须按序推进】\n${lines.join('\n')}`);
  }
  blocks.push(
    '写作纪律：严格按节拍顺序讲，每一拍只讲该拍的新信息，不得提前交代后面的拍、'
    + '也不得复述前面已讲过的信息；第一段必须落在「开场钩子」上，末段必须回扣「收尾未解问题」。',
  );
  return blocks.join('\n\n');
}

/** 将毫秒格式化为 HH:MM:SS.mmm 字符串（用于 ContextChunk.timeRange） */
function formatMsToTime(ms: number): string {
  const totalSec = ms / 1000;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.floor(totalSec % 60);
  const mmm = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(mmm).padStart(3, '0')}`;
}

/**
 * 🎬 视觉噪点过滤与 Key-Action 提纯器
 * 输入：step2 downstream.shot 结构（含 action/emotion/keywords/shotType/asrText）
 * 输出：蒸馏后的 keyAction（带【特写】前缀）+ 噪点过滤后的 keywords
 *
 * 设计原则（遵循项目准则"错就错，不降级"）：
 * - 不对 action 做正则兜底（VLM 已通过 JSON Schema 强制输出 narrativeAction，缺失就是缺失，暴露给 LLM）
 * - 不创造默认值掩盖空字段（action 为空时 keyAction 也为空，LLM 会自然依据 ASR 推理）
 * - keywords 噪点过滤是"设计上的多路径"，不是防御性兜底：剔除环境类词以聚焦戏剧冲突
 *
 * @param shot step2 输出的 downstream.shot 结构
 * @returns 蒸馏后的 keyAction 与过滤后的 keywords
 */
function extractKeyVisualAction(shot: any): {
  keyAction: string;
  emotion?: string;
  atmosphere?: string;
  cameraMovement?: string;
  dramaticConflict?: string;
  subject?: string;
  primarySubject?: string;
  secondarySubjects?: string[];
  interaction?: string;
  shotStyle?: string;
  characters?: string[];
  /** 🎬 场景/道具/服装/天气环境：步骤2 VLM 结构化真实产出，供阶段A 剧情接地推断（结论必须来源于画面，不可凭空编造） */
  scene?: string;
  keyProps?: string;
  costume?: string;
  weatherEnv?: string;
  purifiedKeywords: string[];
} {
  // 1. action 直接取自 VLM 结构化输出（narrativeAction），无需正则清洗
  const rawAction: string = shot?.action || '';

  // 2. 组合镜头语言前缀（如：【特写/推】死死盯住冰鱼），让 LLM 一眼看到镜头调度
  const shotType: string = shot?.shotType || '';
  const shotPrefix = shotType ? `【${shotType}】` : '';
  // 🎥 运镜附在景别后（如：【特写/推】），静态镜头不冗余标注"固定"
  const cameraMovement: string = shot?.cameraMovement || '';
  const cameraSuffix = cameraMovement && cameraMovement !== '固定' ? `/${cameraMovement}` : '';
  const keyAction = `${shotPrefix}${cameraSuffix}${rawAction}`;

  // 3. keywords 噪点过滤：剔除环境/材质/颜色类静态词，仅保留动作/情绪/道具/人物关键词
  // 这是"设计上的多路径"（用户需求明确要求聚焦戏剧冲突），不是防御性兜底
  const ENVIRONMENT_NOISE_PATTERNS = [
    // 环境套话：背景/墙面/地板/家具/材质
    /^(背景|墙面|墙壁|地板|地面|天花板|家具|桌子|椅子|沙发|床|门|窗|窗帘|地毯)/,
    // 颜色与材质：白/黑/红/木/金属/塑料 + 墙/地/桌
    /^(白色|黑色|红色|黄色|蓝色|绿色|灰色|木制|木质|金属|塑料|玻璃)/,
    // 静态场景词：室内/户外/房间/客厅/办公室/街道
    /^(室内|户外|房间|客厅|卧室|厨房|办公室|街道|场景|环境)/,
    // 图像说明套话：画面/镜头/图片
    /^(画面|镜头|图片|图像|视角)/,
  ];
  const rawKeywords: string[] = Array.isArray(shot?.keywords) ? shot.keywords : [];
  const purifiedKeywords = rawKeywords.filter((kw: any) => {
    if (typeof kw !== 'string' || !kw.trim()) return false;
    return !ENVIRONMENT_NOISE_PATTERNS.some(pattern => pattern.test(kw.trim()));
  });

  return {
    keyAction,
    emotion: shot?.emotion || undefined,
    atmosphere: shot?.atmosphere || shot?.lighting || undefined,
    cameraMovement: shot?.cameraMovement || undefined,
    dramaticConflict: shot?.dramaticConflict || undefined,
    subject: shot?.subject || undefined,
    // 👥 P0 多人物关系建模透传：供 LLM 理解主宾关系，避免"房间里两个人"式废话
    primarySubject: shot?.primarySubject || undefined,
    secondarySubjects: Array.isArray(shot?.secondarySubjects) ? shot.secondarySubjects : undefined,
    interaction: shot?.interaction || undefined,
    shotStyle: shot?.shotStyle || undefined,
    characters: Array.isArray(shot?.characters) ? shot.characters : undefined,
    // 🎬 场景/道具/服装/天气环境透传：步骤2 normalizeDownstreamFields 已清洗占位词，此处按原值透传（缺失即 undefined，不造假）
    scene: shot?.scene || undefined,
    keyProps: shot?.keyProps || undefined,
    costume: shot?.costume || undefined,
    weatherEnv: shot?.weatherEnv || undefined,
    purifiedKeywords,
  };
}

/**
 * 🎯 P3 兜底：LLM 漏写 visualIntent 时，基于对应 chunk 的视觉上下文本地拼装
 * 保证步骤5 query 端永远有"画面语言描述"可用（而非回退到解说词跨空间匹配）。
 *
 * 设计原则（错就错不造假）：
 * - 只用视觉分析真实产出的字段（shotType/cameraMovement/keyAction/emotion/atmosphere/characters/keywords）
 * - 不凭空编造动作、情绪；所有字段为空时回退解说词前 20 字 + 标注"【兜底】"
 * - 控制在 20-40 字区间（Netflix 字幕安全框单句≤16字是前端断句器的事，这里控制上限避免 CLIP 截断）
 *
 * @param raw LLM 原始输出（可能缺 visualIntent）
 * @param chunk 对应下标的 contextChunk，含 visualContext（步骤2 downstream + keyAction 提纯） + anchoredCharacters + asrContext
 * @param fallbackText 极端情况下的回退文案（解说词 text，前 20 字截断）
 * @returns 填充好的 visualIntent，保证非空字符串
 */
function ensureVisualIntentFilled(
  raw: { text?: string; emotion?: string; visualIntent?: string },
  chunk: any,
  fallbackText: string,
): string {
  // 已有合法 visualIntent：非空、非占位词 → 直接用
  const existing = String(raw?.visualIntent || '').trim();
  const PLACEHOLDER_RE = /^(无|没有|未指定|未提供|none|null|empty|unknown|n\/a|\/|)$/i;
  if (existing && !PLACEHOLDER_RE.test(existing)) return existing;

  // 基于对应 chunk 的视觉上下文拼装（与步骤2 VLM 输出同源，不会凭空编造画面）
  const vc = chunk?.visualContext || {};
  const parts: string[] = [];

  // 景别 + 运镜前缀（如【特写/推】），给步骤5提供结构化镜头语言锚点
  const shotType = String(vc.shotType || '').trim();
  const camera = String(vc.cameraMovement || '').trim();
  const prefix = (() => {
    if (!shotType && !camera) return '';
    const cam = camera && camera !== '固定' ? `/${camera}` : '';
    return shotType ? `【${shotType}${cam}】` : '';
  })();
  if (prefix) parts.push(prefix);

  // 核心动作（keyAction = 蒸馏后的 narrativeAction，已提纯无环境噪点）
  const keyAction = String(vc.keyAction || '').trim();
  if (keyAction) {
    // keyAction 本身可能带【景别/运镜】前缀，与外部 prefix 重复时取内部更全的那个，或直接拼
    parts.push(keyAction.replace(/^【[^】]*】/, ''));
  }

  // 表情情绪（如：眼神凌厉/面色阴沉）
  const emo = String(raw?.emotion || vc.emotion || '').trim();
  if (emo) parts.push(`情绪：${emo}`);

  // 光影氛围（如：昏暗压抑/柔和光线）
  const atm = String(vc.atmosphere || '').trim();
  if (atm) parts.push(`氛围：${atm}`);

  // 角色锚定：chunk 中明确检测到谁就写谁，让步骤5 角色组合匹配更稳
  const roles: string[] = [];
  if (Array.isArray(chunk?.anchoredCharacters)) {
    for (const r of chunk.anchoredCharacters) if (typeof r === 'string' && r.trim()) roles.push(r.trim());
  }
  if (Array.isArray(vc.characters)) {
    for (const r of vc.characters) if (typeof r === 'string' && r.trim() && !roles.includes(r.trim())) roles.push(r.trim());
  }
  if (roles.length > 0) parts.push(`人物：${roles.join('、')}`);

  // 关键词补位（动作/情绪/道具类，纯视觉关键词）
  const kw: string[] = Array.isArray(vc.keywords) ? vc.keywords.filter((k: any) => typeof k === 'string' && k.trim()).slice(0, 4) : [];
  if (kw.length > 0) parts.push(`关键词：${kw.join('、')}`);

  let result = parts.filter(Boolean).join('，');
  // 控制上限 64 字：给匹配 query 保留更完整的关键道具/动作/角色语义（40 字过短易截断强视觉信号），
  // 同时仍在 CLIP 512-token 安全范围内不浪费算力；【景别】前缀仅作定位锚点、不占正文额度。
  if (result.length > 64) {
    // 先尝试保留【景别】前缀，其余部分 60 字截断
    if (prefix && result.startsWith(prefix)) {
      result = prefix + result.slice(prefix.length).slice(0, 64 - prefix.length);
    } else {
      result = result.slice(0, 64);
    }
  }

  // 极端兜底：视觉上下文全空（例如步骤2 没跑），回退解说词文本前 20 字 + 标注【兜底】
  if (!result) {
    const t = String(fallbackText || raw?.text || '').trim();
    result = t ? `【兜底】${t.slice(0, 20)}` : '【兜底】通用画面';
  }
  return result;
}

/**
 * 🎯 帧 → 结构化镜头派生（2026-10-30）：把步骤2 原始帧（`downstream` 下嵌结构化字段 + 顶层 timeMs）
 * 升维成与 `downstreamContext.shots` **同形状**的扁平镜头（字段提到顶层），供 chunk 时间轴/视觉上下文/锚点共用。
 * 规则（不造假）：仅接受带合法 timeMs 的帧；下游结构化字段原样透传，缺失即空。
 *
 * @param frames 步骤2 原始帧数组（FrameDetail / vlmFrames）
 * @returns 扁平镜头数组（每帧一条；timeMs 非法者剔除）
 */
export function deriveShotsFromFrames(frames: any[]): any[] {
  if (!Array.isArray(frames)) return [];
  const shots: any[] = [];
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    const timeMs = Number(frame.timeMs);
    if (!Number.isFinite(timeMs)) continue;
    const ds = frame.downstream && typeof frame.downstream === 'object' ? frame.downstream : {};
    shots.push({
      ...ds,
      timeMs,
      asrText: String(frame.asrText || ds.asrText || ''),
      description: String(frame.description || ''),
    });
  }
  return shots;
}

/**
 * 🎯 章内 shot → chunk 定位（2026-10-30）。
 *
 * 旧口径 `min(i, n-1)` 在「本章解说镜头数 > chunk 数」时把溢出镜头**全部钳到本章末位 chunk**：
 * 实测末章 5 段解说只对应 2 个 chunk ⇒ 4 段全锚在末位那 3 秒（源坐标 2699.6~2702.6s），
 * 参考帧随之塌缩到片尾（「那支口红」句锚到「手拉车门把手」），步骤5 的时间锚也一起失真。
 *
 * 新口径：镜头数 == chunk 数时保持恒等映射（旧行为逐字节不变）；
 * 镜头数与 chunk 数**不相等**（无论多还是少）时，按本章视觉时长把解说顺序均分铺开，
 * 取「该段覆盖时刻」所在 chunk：
 *  - 镜头 > chunk：锚点不再挤在末位；
 *  - 镜头 < chunk（2026-10-30 二次订正）：旧口径只覆盖本章**开头**那一截 chunk，
 *    实测末章 710s 时长只配到 11 段解说 ⇒ 段落全落在 1991s 起的前 110s，片尾 2000~2700s 无一句解说
 *    （烧烤宴/门禁等结局段整段留白）。铺开后解说按剧情推进覆盖全章，末尾段落自然落到片尾帧。
 *
 * @param shotIndex 本段在本章保留镜头中的序号（0 基）
 * @param shotCount 本章保留镜头总数
 * @param chapterChunks 本章 ContextChunk 序列（须按时间升序，含 startMs/durationMs）
 */
export function allocateChapterShotChunkIndex(
  shotIndex: number,
  shotCount: number,
  chapterChunks: Array<{ startMs?: number; durationMs?: number }>,
): number {
  const n = Array.isArray(chapterChunks) ? chapterChunks.length : 0;
  if (n <= 0) return 0;
  if (shotCount === n) return shotIndex;
  const startMs = Number(chapterChunks[0]?.startMs);
  const spanMs = chapterChunks.reduce((acc, c) => acc + (Number(c?.durationMs) || 0), 0);
  if (!Number.isFinite(startMs) || spanMs <= 0) return Math.min(shotIndex, n - 1);
  /** 第 shotIndex 段覆盖章内 [(i)/m, (i+1)/m] 区间 ⇒ 用区间中点定位所属 chunk */
  const targetMs = startMs + (spanMs * (shotIndex + 0.5)) / shotCount;
  let accMs = startMs;
  for (let i = 0; i < n; i++) {
    accMs += Number(chapterChunks[i]?.durationMs) || 0;
    if (targetMs < accMs) return i;
  }
  return n - 1;
}

/** 🎭 五幕张力曲线（步骤3 爆款文案升级）：按归一化章节进度分配戏剧任务，映射到 chapterGroups 索引。
 * 与「语义切章」互补：切章保证边界对（场景/冲突转折处落刀），五幕保证每一章知道自己在哪一幕、该干什么。 */
const ACT_DEFS: Array<{ start: number; end: number; label: string; directive: string }> = [
  { start: 0.00, end: 0.10, label: '第一幕·黄金钩子', directive: '开篇三秒定生死：必须用后期高光做逆向反差，抛出致命悬念/反常反差，让观众必须看下去，严禁平铺直叙"今天讲…"式报幕。' },
  { start: 0.10, end: 0.40, label: '第二幕·困境升级', directive: '主角入局，小试牛刀却遭规则反噬，筹码不断加注；张力逐段抬升，切忌一次性宣泄。' },
  { start: 0.40, end: 0.70, label: '第三幕·绝望反转', directive: '信任崩塌、跌入谷底、付出惨痛代价，是本片情绪最低点；如遇强冲突原声对白，此处是释放高光的最佳区间。' },
  { start: 0.70, end: 0.90, label: '第四幕·巅峰破局', directive: '极速快切、视听张力拉满，完成复仇/揭秘/终极对决，是全片视听高潮。' },
  { start: 0.90, end: 1.00, label: '第五幕·余韵隐喻', directive: '收束落点：必须回扣开篇抛出的问题，给出明确判断/代价/人性指向（可以是余味，但不能是悬空氛围句）；严禁在此引入新人物、新悬念或"突然断流"。' },
];

/** 📏 字数预算容差（±20%）：LLM 产出天然有起伏，硬卡精确值会逼模型机械均摊/截断句子。
 * 单源口径：两阶段章节兑现阀 `enforceChapterQuota` 与单阶段 prompt 上限共用本常量。 */
const QUOTA_TOLERANCE_RATIO = 1.2;

/** 函数级中文注释：按归一化章节进度把章节归入五幕之一（p < end 即落入该幕，半边开区间 [start, end)）。
 * 边界纪律：首章 k=0 恒入第一幕（钩子位）；末章恒入第五幕（余韵隐喻收尾）——否则 K≤9 时末章 p=(K-1)/K<0.90，
 * 第五幕区间 [0.90,1.00) 永远无人命中，结尾将误判为"破局"而丢失"留白哲理收尾"指令（戏剧弧线断在第四幕）。
 * 其余章节按进度归幕：[0,1) 全分区覆盖，每章恰属一幕、无漏章。 */
function actIndexForChapter(chapterIdx: number, chapterCount: number): number {
  /** 末章兜底：无论 K 多大，最后一章必须在第五幕做余韵隐喻收尾 */
  if (chapterCount > 0 && chapterIdx === chapterCount - 1) return ACT_DEFS.length - 1;
  const p = chapterCount > 0 ? chapterIdx / chapterCount : 0;
  for (let i = 0; i < ACT_DEFS.length; i++) {
    if (p < ACT_DEFS[i].end) return i;
  }
  return ACT_DEFS.length - 1;
}

/** 跨章已写文案回引窗口（章数）：回引当前章之前最近 N 章的实际定稿文案。
 *  历史缺陷：只回引上一章（实测同一支口红的「发现→震惊」隔约 2 章又写一遍，恰好落在窗口外）。 */
export const WRITTEN_RECAP_CHAPTER_WINDOW = 3;
/** 跨章已写文案回引上限（字符）：最近 N 章的末尾部分，够模型识别「前文讲过什么」，
 *  又不把整章塞进 prompt 诱导抄写。 */
export const WRITTEN_RECAP_MAX_CHARS = 600;

/**
 * 函数级中文注释：把最近几章已定稿的段落拼成「已写文案」回引串（跨章语义重复防线，纯函数）。
 * 只取解说段（原声段文本是 ASR 原文、不属于作者创作，回引无意义），从末尾向前累积到上限为止，
 * 保留最近的句子（重复通常出现在章界附近，隔 1~2 章复述也由窗口覆盖）。
 *
 * @param paragraphs 最近几章最终定稿段落（压缩/截断后，非 LLM 草稿）
 * @param maxChars 回引字符上限（默认 WRITTEN_RECAP_MAX_CHARS）
 * @returns 回引文本；空输入/超限为 0 时返回空串
 */
export function formatWrittenRecap(
  paragraphs: Array<{ text?: string; keepOriginalAudio?: boolean }>,
  maxChars = WRITTEN_RECAP_MAX_CHARS,
): string {
  if (!Array.isArray(paragraphs) || maxChars <= 0) return '';
  let acc = '';
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const p = paragraphs[i];
    if (p?.keepOriginalAudio === true) continue;
    const t = String(p?.text ?? '').trim();
    if (!t) continue;
    if (acc.length >= maxChars) break;
    acc = t + acc;
  }
  return acc;
}

/**
 * 函数级中文注释：构造本章 prompt 的「已写文案（仅供查重）」块。
 * 空串返回 ''（单阶段/首章不注入，行为不变）。规则同时禁止逐字复用与换措辞复述，
 * 并明确允许「同一物件再次出现时只补新信息」，避免模型为了不重复而跳过真实新剧情。
 *
 * @param recap formatWrittenRecap 的产物
 * @returns 可直接并入 user prompt 的文本块；无内容时为空串
 */
export function buildWrittenRecapBlock(recap: string): string {
  const text = String(recap ?? '').trim();
  if (!text) return '';
  return `【已写文案（本章之前最近几章的实际产出，仅供查重）】：\n${text}\n`
    + '以上句子已经播过：本章既不得逐字复用，也不得换措辞复述其中的情节、道具发现、情绪反应或结论。'
    + '同一道具的「发现/处置」、同一事件的同一拍、同一情绪反应，全片只能写一次；'
    + '若本章镜头确实再次出现同一物件/同一动作，只能补充前文没讲过的新信息（谁做的、为什么、意味着什么、带来什么新后果），'
    + '不得把「发现→震惊」「质问→不承认」这类节拍再写一遍。';
}

/** 全片语义查重复核：一条「后出现段落」的改写指令 */
export interface SemanticDedupRewrite {
  /** 重复节拍中【先出现】的段落 id（用于强制「只改后出现的那段」，模型写反会被拒） */
  earlierId?: string;
  /** 后出现的段落 id（本次复核输入里给的编号，如 seg_31） */
  laterId: string;
  /** 改写后的完整句（补新信息，不得复述同一拍） */
  rewrittenText: string;
  /** 为什么判为重复（诊断用，不参与校验） */
  reason?: string;
}

/**
 * 函数级中文注释：构造「全片语义查重」复核 prompt（纯函数）。
 * 字符级去重（dedupeAdjacentParagraphs）与相邻章回引都挡不住「隔 1~2 章换措辞再讲同一拍」，
 * 故在章节合并、段落去重之后，把全片解说段按播放顺序一次性交给模型复核，只允许改写后出现的那一段。
 *
 * @param paragraphs 全片段落（按播放顺序；原声段不参与，不会被列出）
 * @returns 复核 user prompt；无可复核解说段时为空串
 */
export function buildSemanticDedupReviewPrompt(
  paragraphs: Array<{ id?: string; text?: string; keepOriginalAudio?: boolean }>,
): string {
  const items = (Array.isArray(paragraphs) ? paragraphs : [])
    .filter((p) => p && p.keepOriginalAudio !== true)
    .map((p) => ({ id: String(p.id ?? '').trim(), text: String(p.text ?? '').trim() }))
    .filter((p) => p.id && p.text)
    .map((p) => `${p.id}｜${p.text}`);
  if (items.length === 0) return '';
  return [
    '以下是本片全部解说段落，按播放顺序编号（id｜文案）：',
    ...items,
    '',
    '任务：找出「语义重复」的段落对——同一情节、同一道具的同一个发现/处置、同一情绪反应或同一结论，被换措辞在后面的段落又讲了一遍。',
    '只允许改写【后出现】的那一段，前一段保持原样；同一拍只保留最早一次。',
    '改写要求：',
    '1. 必须是完整句（以句号/叹号/问号/省略号收尾），不得半截句；',
    '2. 不得逐字复用任何现有段落；',
    '3. 只能补前文没讲过的新信息（后果、新线索、人物动机、关系变化），不得再把同一拍复述一遍；',
    '4. 字数不得超过原段（尽量同长），人物称呼必须与原文一致；',
    '5. 没有语义重复时返回空数组。',
    '',
    '仅输出 JSON：{"duplicates":[{"earlierId":"seg_17","laterId":"seg_31","reason":"与 seg_17 重复","rewrittenText":"改写后的完整句"}]}',
  ].join('\n');
}

/**
 * 函数级中文注释：应用「全片语义查重」的改写指令（纯函数，逐条校验，不合法就保留原文）。
 * 校验口径：① 目标必须是解说段（原声段/空文本段不可改写）；② 必须是完整句；③ 不得超长
 * （时长与配额固定，变长会挤压 TTS/画面）；④ 不得与任何现有段落逐字相同（避免制造新的重复）。
 * 段数、顺序、keepOriginalAudio 等字段一律不动，只替换 text。
 *
 * @param paragraphs 全片段落（与 prompt 输入同序，id 已就绪）
 * @param rewrites 模型返回的改写指令
 * @returns 改写后的段落数组（同长同序）、实际生效 id、被拒指令及原因
 */
export function applySemanticDedupRewrites<
  T extends { id?: string; text: string; keepOriginalAudio?: boolean },
>(
  paragraphs: T[],
  rewrites: SemanticDedupRewrite[],
): { paragraphs: T[]; applied: string[]; rejected: Array<{ id: string; reason: string }> } {
  const out = Array.isArray(paragraphs) ? paragraphs.slice() : [];
  const applied: string[] = [];
  const rejected: Array<{ id: string; reason: string }> = [];
  const normalize = (s: string) => String(s ?? '').replace(/\s+/g, '');
  const indexById = new Map<string, number>();
  const existingTexts = new Set<string>();
  out.forEach((p, idx) => {
    if (!p || p.keepOriginalAudio === true) return;
    const id = String(p.id ?? '').trim();
    const text = normalize(p.text);
    if (!id || !text) return;
    indexById.set(id, idx);
    existingTexts.add(text);
  });

  const appliedIds = new Set<string>();
  for (const r of Array.isArray(rewrites) ? rewrites : []) {
    const id = String(r?.laterId ?? '').trim();
    const targetIdx = indexById.get(id);
    if (targetIdx === undefined) {
      rejected.push({ id, reason: '不是可改写的解说段（原声段/空文本/编号不存在）' });
      continue;
    }
    if (appliedIds.has(id)) {
      rejected.push({ id, reason: '重复的改写指令' });
      continue;
    }
    /** 「只改后出现的那段」硬校验：模型若把 earlier/later 写反，拒绝而不是改掉最早那次。 */
    const earlierId = String(r?.earlierId ?? '').trim();
    if (earlierId) {
      const earlierIdx = indexById.get(earlierId);
      if (earlierIdx === undefined) {
        rejected.push({ id, reason: `earlierId ${earlierId} 不是可比较的解说段` });
        continue;
      }
      if (targetIdx <= earlierIdx) {
        rejected.push({ id, reason: 'not-later：只允许改写后出现的那一段' });
        continue;
      }
    }
    const rewritten = String(r?.rewrittenText ?? '').trim();
    if (!rewritten) {
      rejected.push({ id, reason: '改写文本为空' });
      continue;
    }
    if (!isSentenceFinished(rewritten)) {
      rejected.push({ id, reason: '改写文本不是完整句' });
      continue;
    }
    const originalNorm = normalize(out[targetIdx].text);
    const rewrittenNorm = normalize(rewritten);
    if (rewrittenNorm === originalNorm) {
      rejected.push({ id, reason: '改写文本与原文相同' });
      continue;
    }
    if (rewrittenNorm.length > originalNorm.length) {
      rejected.push({ id, reason: `改写超长（${rewrittenNorm.length} > ${originalNorm.length}）` });
      continue;
    }
    if (existingTexts.has(rewrittenNorm)) {
      rejected.push({ id, reason: '改写文本与现有段落逐字重复' });
      continue;
    }
    existingTexts.delete(originalNorm);
    existingTexts.add(rewrittenNorm);
    out[targetIdx] = { ...out[targetIdx], text: rewritten };
    appliedIds.add(id);
    applied.push(id);
  }

  return { paragraphs: out, applied, rejected };
}

/**
 * 函数级中文注释：相邻重复段落去重（纯函数，修「文案重复念」生产 bug）。
 *
 * 背景：两阶段滑窗逐章生成时，逐章独立调 LLM，跨章衔接只靠"上一章剧情"的少量提示，
 * 挡不住 LLM 跨章/章内逐字复读——同一句解说被原样写进相邻两段（如 seg_9/seg_10/seg_11 三连相同），
 * 下游 TTS 就真的念三遍。故在段落拼接完成后、赋 `seg_${idx}` 全局唯一主键之前做一次全局去重。
 *
 * 定位（2026-09-28）：本函数是**最后一道兜底网**。根因已在生成侧修复——① 衔接提示不再回引
 * 上一章末句原文（改用剧情概要 + 明令禁止逐字复用）；② assertChapterQuality 跨章共享已见集合，
 * 跨章逐字重复命中即抛错走内联重试。本函数继续保留，兜住"校验盲区"（如空文本透明、断句后暴露的重复）。
 *
 * 判定口径（2026-11-02 通用化，不再依赖具体片子的手工改数据）：
 * - **精确重复**：紧邻有效段落去空白后完全相同 ⇒ 只删后出现者、保留首次（原行为不变）；
 * - **近似复述**：去空白 + 去标点后，较短段内容几乎被较长段完整覆盖（LCS 差距 ≤2 字、重合率 ≥85%、
 *   绝对重合 ≥12 字）⇒ 判为「同一句换措辞/加场景前缀后复述」，按下列归属策略删除；
 *   阈值保守，正常叙事承接（如「他推开门。」→「他推开门，看见…」仅重合 4 字）不触发。
 *
 * 近似复述的删除归属（避免把正常承接或单位碎片拆坏）：
 * 1. 两段都是整段 ⇒ 仅当较长者独有内容 ≤8 字（同一句加少量承接词）时才删「被覆盖（较短）」的一方；
 *    独有内容 >8 字说明是「复述 + 另起一段完整新叙事」的承接关系，两段都留，交给断句子句级去重删除重复的那一句；
 * 2. 整段 vs `_sub_` 碎片 ⇒ 删整段（碎片属于更长匹配单位，删它会拆断该单位的 TTS/字幕）；
 *    仅当整段是较长者且其独有内容 >8 字（承载碎片之外的新信息）时保留两段；
 * 3. 两段都是 `_sub_` 碎片 ⇒ 一律不删（分属不同完整句时删除会拆断匹配单位）。
 *
 * 空文本纪律：空文本段落（原声段 keepOriginalAudio 的占位文本 / 空占位段）一律「跳过」——
 * 既不被删除，也不参与比较、不作为比较基准。若把空串也纳入比较，seg_12~seg_16 这类连续空原声段
 * 会因归一化后全为 "" 被误判为「完全相同」而塌缩，直接摧毁原声时间轴。空文本对相邻判定透明（跳过继续）。
 *
 * @param paragraphs 段落数组（只需带 text 字段）
 * @returns paragraphs：去重后的段；keptIndexes：保留段在入参中的原下标
 *          （供调用方同步裁剪与段落一一对应的辅助数组，如 chunkIndexByShot，避免画面锚定错位）
 */
export function dedupeAdjacentParagraphs<T extends { text?: string }>(
  paragraphs: T[],
): { paragraphs: T[]; keptIndexes: number[] } {
  if (!Array.isArray(paragraphs)) return { paragraphs: [], keptIndexes: [] };
  /** 近似复述判定常量（保守阈值，详见函数注释） */
  const NEAR_MIN_LCS = 12;
  const NEAR_LCS_TOLERANCE = 2;
  const NEAR_RATIO = 0.85;
  const WHOLE_MAX_DROP_EXTRA = 8;
  /** 已保留的非空段下标栈：栈顶 = 最近的保留段（空文本不入栈，保持对相邻判定透明） */
  const survivors: number[] = [];
  /** 与 survivors 同下标的「去空白」归一化文本（精确重复判定用） */
  const survivorNorms: string[] = [];
  /** 与 survivors 同下标的「去空白 + 去标点」文本（近似复述判定用） */
  const survivorNear: string[] = [];
  const dropped = new Set<number>();

  const dropText = (text: unknown): string =>
    String(text ?? '').replace(/\s+/g, '').replace(/[\p{P}\p{S}]/gu, '');
  /** 最长公共子序列长度（仅用于「是否几乎整句复述」判定，段落长度有限，O(n*m) 可接受） */
  const lcsLength = (a: string, b: string): number => {
    let prevRow = new Array<number>(b.length + 1).fill(0);
    let curRow = new Array<number>(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        curRow[j] = a[i - 1] === b[j - 1] ? prevRow[j - 1] + 1 : Math.max(prevRow[j], curRow[j - 1]);
      }
      const tmp = prevRow;
      prevRow = curRow;
      curRow = tmp;
      curRow.fill(0);
    }
    return prevRow[b.length];
  };
  /** `_sub_N` 碎片判定：碎片属于一个完整句匹配单位，删除它会拆断该单位的 TTS/字幕 */
  const isFragment = (p: T): boolean => /_sub_\d+$/.test(String((p as { id?: unknown })?.id ?? ''));

  for (let i = 0; i < paragraphs.length; i++) {
    const norm = String(paragraphs[i]?.text ?? '').replace(/\s+/g, '');
    if (!norm) continue; // 空文本：保留但不参与比较、不入栈
    let curDropped = false;
    // 与最近的保留段逐级比较：删掉前一段后继续与更早的保留段比较，支持三连/链式复读
    while (survivors.length > 0) {
      const prevIdx = survivors[survivors.length - 1];
      const prevNorm = survivorNorms[survivors.length - 1];
      if (prevNorm === norm) {
        // 精确重复：保留首次出现，删除后出现者（原行为不变）
        curDropped = true;
        break;
      }
      const prevNear = survivorNear[survivors.length - 1];
      const curNear = dropText(norm);
      const shorterLen = Math.min(prevNear.length, curNear.length);
      if (shorterLen >= NEAR_MIN_LCS) {
        const lcs = lcsLength(prevNear, curNear);
        const matched = lcs >= NEAR_MIN_LCS
          && lcs >= shorterLen - NEAR_LCS_TOLERANCE
          && lcs / shorterLen >= NEAR_RATIO;
        if (matched) {
          const prevShorter = prevNear.length <= curNear.length;
          const prevFrag = isFragment(paragraphs[prevIdx]);
          const curFrag = isFragment(paragraphs[i]);
          let action: 'dropPrev' | 'dropCur' | null = null;
          if (prevFrag && curFrag) {
            // 两段都是碎片：分属不同完整句时删除会拆断匹配单位 ⇒ 不删
            action = null;
          } else if (!prevFrag && !curFrag) {
            // 两整段：独有内容（较长者比 LCS 多出的字）≤ 上限 ⇒ 同一句换了措辞/加了承接词，删被覆盖的较短段；
            // 超过上限 ⇒ 较长者另有完整新叙事（属承接而非复述），两段都保留，重复的那一句留给断句子句级去重处理
            const extra = Math.max(prevNear.length, curNear.length) - lcs;
            action = extra <= WHOLE_MAX_DROP_EXTRA ? (prevShorter ? 'dropPrev' : 'dropCur') : null;
          } else {
            // 整段 vs 碎片：优先删整段（碎片承载更长单位的 TTS/字幕）
            const wholeIsPrev = !prevFrag;
            if (wholeIsPrev === prevShorter) {
              // 整段本身是被覆盖的较短者 ⇒ 信息全在碎片里，安全删除
              action = wholeIsPrev ? 'dropPrev' : 'dropCur';
            } else {
              // 整段是较长者：独有内容 > 上限说明它承载碎片之外的新信息，保留两段
              const extra = Math.max(prevNear.length, curNear.length) - lcs;
              action = extra <= WHOLE_MAX_DROP_EXTRA ? (wholeIsPrev ? 'dropPrev' : 'dropCur') : null;
            }
          }
          if (action === 'dropCur') {
            curDropped = true;
            break;
          }
          if (action === 'dropPrev') {
            dropped.add(prevIdx);
            survivors.pop();
            survivorNorms.pop();
            survivorNear.pop();
            continue; // 继续与更早的保留段比较
          }
        }
      }
      break;
    }
    if (curDropped) {
      dropped.add(i);
    } else {
      survivors.push(i);
      survivorNorms.push(norm);
      survivorNear.push(dropText(norm));
    }
  }

  const keptParagraphs = paragraphs.filter((_, idx) => !dropped.has(idx));
  const keptIndexes = paragraphs.map((_, idx) => idx).filter((idx) => !dropped.has(idx));
  return { paragraphs: keptParagraphs, keptIndexes };
}

/**
 * 函数级中文注释：原声段「同窗同文」去重键（2026-10-23）。
 *
 * @param p 待判定段落
 * @returns 仅原声段且源时间窗合法时返回 `起点|终点|归一化台词`，其余返回 null（不参与去重）
 */
function originalDuplicateKey(p: {
  keepOriginalAudio?: boolean;
  type?: string;
  audioSource?: { sourceStartMs?: unknown; sourceEndMs?: unknown; transcript?: unknown } | null;
}): string | null {
  const isOriginal = p?.keepOriginalAudio === true || p?.type === 'original_audio';
  if (!isOriginal) return null;
  const s = Number(p?.audioSource?.sourceStartMs);
  const e = Number(p?.audioSource?.sourceEndMs);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  const text = String(p?.audioSource?.transcript ?? '').replace(/\s+/g, '');
  return `${Math.round(s)}|${Math.round(e)}|${text}`;
}

/**
 * 函数级中文注释：原声段落「同窗同文」去重（2026-10-23，修「原声重复太多」）。
 *
 * 背景：两阶段滑窗按章独立生成，章间重叠/滑窗回扫会把同一段 ASR 台词原样产出多份
 * （实测 seg_5/6/7 同窗同文三连、同一句台词同窗出现 10 次）。段落级相邻去重发生在
 * 「逐字抄录」之前，当时各份 LLM 文本并不相同，查不出来；抄录后文本归一，重复才暴露
 * ⇒ 必须在逐字抄录之后再查一次「源时间窗 + 归一化台词」。
 *
 * 判定口径：只对原声段、且「源时间窗完全相同 + 归一化台词完全相同」才判重复，只保留首次出现。
 * 不按"同台词不同窗"去重——同一句台词在影片不同时间点复现属正常剧情，误删会破坏叙事。
 *
 * @param paragraphs 段落数组（原声段需带 audioSource）
 * @returns paragraphs：去重后的段；removedIds：被删除段的 id（供日志核对）
 */
export function dedupeDuplicateOriginalSegments<T extends {
  id?: string;
  keepOriginalAudio?: boolean;
  type?: string;
  audioSource?: { sourceStartMs?: unknown; sourceEndMs?: unknown; transcript?: unknown } | null;
}>(paragraphs: T[]): { paragraphs: T[]; removedIds: string[] } {
  if (!Array.isArray(paragraphs)) return { paragraphs: [], removedIds: [] };
  const seen = new Set<string>();
  const kept: T[] = [];
  const removedIds: string[] = [];
  for (const p of paragraphs) {
    const key = originalDuplicateKey(p);
    if (key) {
      if (seen.has(key)) {
        removedIds.push(String(p?.id ?? '?'));
        continue;
      }
      seen.add(key);
    }
    kept.push(p);
  }
  return { paragraphs: kept, removedIds };
}

/** 行级归属去重用的单行台词（源坐标，已由 `_asrSubLines` 裁剪到原声窗内） */
export interface OriginalOwnershipLine {
  text: string;
  startMs: number;
  endMs: number;
}

/** 单个原声段的归属决策：keep=原样 / trim=按剩余行收窄 / drop=整段删除 */
export interface OriginalOwnershipPlan {
  id: string;
  action: 'keep' | 'trim' | 'drop';
  reason: 'not-original' | 'no-lines' | 'first' | 'trimmed' | 'all-claimed' | 'too-short';
  /** trim 时的新源窗起点/终点（源坐标 ms） */
  newStartMs?: number;
  newEndMs?: number;
  /** trim 时保留的台词行 */
  newLines?: OriginalOwnershipLine[];
  /** trim 时的新台词（保留行以「，」连接，与逐字抄录同口径） */
  newTranscript?: string;
}

/** 行级归属默认参数：最短保留 800ms；连续块间隔 1000ms（与 findAsrWindowByTime 同口径） */
const OWNERSHIP_MIN_MS = 800;
const OWNERSHIP_GAP_MS = 1000;

/** 归一化行文本：去空白，避免 ASR 空格差异导致同一行被当成两行 */
function normalizeOwnershipLineText(raw: unknown): string {
  return String(raw ?? '').replace(/\s+/g, '');
}

/** 计算一行与已占用区间并集的交集时长（ms），用于「≥60% 已被占用」判定 */
function overlapWithClaimedMs(
  line: OriginalOwnershipLine,
  claimed: Array<{ start: number; end: number }>,
): number {
  const parts = claimed
    .map((c) => [Math.max(line.startMs, c.start), Math.min(line.endMs, c.end)] as [number, number])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = Number.NaN;
  let curEnd = Number.NaN;
  for (const [s, e] of parts) {
    if (!Number.isFinite(curEnd) || s > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

/**
 * 函数级中文注释：原声段「行级归属」规划（2026-11-16，修「原声段重复镜头」）。
 *
 * 背景：脚本按章滑窗生成时，章间重叠会把同一段 ASR 台词写进相邻两个原声段；
 * 两段各自用 findAsrWindowByTime 收敛到同一块 ASR 行，源时间窗高度重叠
 * （实测 11-05 项目 seg_33/34 重叠 4.2s、seg_35/36 重叠 4.65s），导出按窗切源片即重复镜头。
 * 现有同窗同文去重只认「窗口完全相同 + 台词完全相同」，挡不住包含关系。
 *
 * 口径：
 *  - 只处理原声段；作用域 = 连续原声段游程（遇非原声段重置已占用集合），
 *    避免误删跨场景的同一句台词回顾/复现。
 *  - 行身份 = `startMs + 归一化文本`（不用 endMs：_asrSubLines 会按窗裁剪 end）。
 *  - 一行身份命中已占用行，或 ≥60% 落在已占用区间内，判为已占用。
 *  - 剩余行按间隔 ≤gapMs 合并连续块，取最长块；剩余不足 minMs 则整段删除。
 *
 * @param shots 段落/分镜数组（需带 audioSource.asrSubLines 才可参与归属）
 * @param opts minMs=最短保留时长(默认 800) / gapMs=连续块间隔(默认 1000)
 * @returns 与输入等长的决策数组（按下标一一对应）
 */
export function planOriginalAudioOwnership<T extends {
  id?: string;
  keepOriginalAudio?: boolean;
  type?: string;
  audioSource?: {
    sourceStartMs?: unknown;
    sourceEndMs?: unknown;
    transcript?: unknown;
    asrSubLines?: unknown;
  } | null;
}>(shots: T[], opts?: { minMs?: number; gapMs?: number }): OriginalOwnershipPlan[] {
  if (!Array.isArray(shots)) return [];
  const minMs = Number.isFinite(Number(opts?.minMs)) && Number(opts?.minMs) >= 0
    ? Number(opts?.minMs)
    : OWNERSHIP_MIN_MS;
  const gapMs = Number.isFinite(Number(opts?.gapMs)) && Number(opts?.gapMs) >= 0
    ? Number(opts?.gapMs)
    : OWNERSHIP_GAP_MS;

  const plans: OriginalOwnershipPlan[] = [];
  let claimed: Array<{ key: string; start: number; end: number }> = [];

  for (const shot of shots) {
    const id = String(shot?.id ?? '?');
    const isOriginal = shot?.keepOriginalAudio === true || shot?.type === 'original_audio';
    if (!isOriginal) {
      claimed = [];
      plans.push({ id, action: 'keep', reason: 'not-original' });
      continue;
    }

    const rawLines = Array.isArray(shot?.audioSource?.asrSubLines) ? shot.audioSource!.asrSubLines! : [];
    const lines: OriginalOwnershipLine[] = (rawLines as any[])
      .map((l) => ({
        text: normalizeOwnershipLineText(l?.text),
        startMs: Number(l?.startMs),
        endMs: Number(l?.endMs),
      }))
      .filter((l) => l.text && Number.isFinite(l.startMs) && Number.isFinite(l.endMs) && l.endMs > l.startMs)
      .sort((a, b) => a.startMs - b.startMs);

    if (lines.length === 0) {
      // 无逐行台词（窗口兜底/无 ASR）：无法安全拆分，原样保留且不占用任何行
      plans.push({ id, action: 'keep', reason: 'no-lines' });
      continue;
    }

    const claimedKeys = new Set(claimed.map((c) => c.key));
    const free = lines.filter((l) => {
      if (claimedKeys.has(`${Math.round(l.startMs)}|${l.text}`)) return false;
      const covered = overlapWithClaimedMs(l, claimed);
      return covered < (l.endMs - l.startMs) * 0.6;
    });

    const claim = (arr: OriginalOwnershipLine[]) => {
      for (const l of arr) claimed.push({ key: `${Math.round(l.startMs)}|${l.text}`, start: l.startMs, end: l.endMs });
    };

    if (free.length === lines.length) {
      claim(lines);
      plans.push({ id, action: 'keep', reason: 'first' });
      continue;
    }

    // 剩余行按间隔合并连续块（与 findAsrWindowByTime 同口径），取最长块，等长取最早
    const runs: OriginalOwnershipLine[][] = [];
    for (const line of free) {
      const last = runs[runs.length - 1];
      if (last && line.startMs - last[last.length - 1].endMs <= gapMs) last.push(line);
      else runs.push([line]);
    }
    let best: OriginalOwnershipLine[] | null = null;
    let bestMs = -1;
    for (const run of runs) {
      const span = run[run.length - 1].endMs - run[0].startMs;
      if (span > bestMs) {
        best = run;
        bestMs = span;
      }
    }

    if (!best || bestMs <= 0) {
      plans.push({ id, action: 'drop', reason: 'all-claimed' });
      continue;
    }
    if (bestMs < minMs) {
      plans.push({ id, action: 'drop', reason: 'too-short' });
      continue;
    }

    claim(best);
    plans.push({
      id,
      action: 'trim',
      reason: 'trimmed',
      newStartMs: best[0].startMs,
      newEndMs: best[best.length - 1].endMs,
      newLines: best,
      newTranscript: best.map((l) => l.text).join('，'),
    });
  }

  return plans;
}

/**
 * 函数级中文注释：原声段占用的成片秒数（原声 speed 锁 1.0，源窗不可压缩，1s 原声 = 1s 成片）。
 *
 * @param p 段落或分镜（优先读 audioSource 源时间窗，缺省回退 duration 秒）
 * @returns 占用秒数；两者都非法时返回 0
 */
export function originalWindowSec(p: {
  audioSource?: { sourceStartMs?: unknown; sourceEndMs?: unknown } | null;
  duration?: unknown;
}): number {
  const s = Number(p?.audioSource?.sourceStartMs);
  const e = Number(p?.audioSource?.sourceEndMs);
  if (Number.isFinite(s) && Number.isFinite(e) && e > s) return (e - s) / 1000;
  const d = Number(p?.duration);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

/** 阶段A 剧情大纲「接地校验」结果：ok=false 时 violations 为人类可读违规明细（供反馈重生成） */
export interface OutlineGroundingResult {
  ok: boolean;
  violations: string[];
}

/**
 * 🎯 阶段A 剧情大纲「接地校验」（代码侧硬校验，非 LLM 自评）：
 * 剧情必须建立在画面（ContextChunk 的视觉字段 scene/keyProps/costume/weatherEnv/keyAction）
 * + 台词（asrContext）之上。本函数校验大纲的每个结论能否回溯到「真实存在的 chunk / 角色」，
 * 从结构上杜绝「无源编造」——凡引用不存在的 chunkId 或角色列表之外的人名，一律判违规。
 *
 * 校验项（全部为闭包 / 形态硬约束）：
 *  1. logline 为非空字符串（剧情骨架存在）
 *  2. arc 为非空字符串数组（阶段脉络存在）
 *  3. keyTurns[].chunkId ∈ 实际 chunkId 全集（容 microChunk 前缀命中父 chunk），且 turn 非空
 *  4. characterMotives 的键（角色名）∈ 已识别角色名集合（无角色列表时跳过该项）
 *  5. hasClearEnding 为布尔
 *  6. spine 齐备（hook/setup/turn/openQuestion 非空）且 beats 非空、每个 beat 的 chunkId ∈ 实际 chunkId 全集
 *  7. chapters（两阶段）数量 = 预划分章节数，且 index 从 1 连续、title/summary 非空
 *
 * @param outline 阶段A 解析后的 JSON 对象
 * @param validChunkIds 本片实际存在的 chunkId 全集（含 microChunk 形如 chunk_001_1）
 * @param validRoleNames 已识别角色名集合（空数组 ⇒ 跳过角色项校验）
 * @param expectedChapterCount 两阶段预划分章节数（null ⇒ 单阶段，不校验 chapters）
 */
export function verifyOutlineGrounding(
  outline: any,
  validChunkIds: string[],
  validRoleNames: string[],
  expectedChapterCount: number | null,
): OutlineGroundingResult {
  const violations: string[] = [];
  if (!outline || typeof outline !== 'object' || Array.isArray(outline)) {
    return { ok: false, violations: ['大纲不是 JSON 对象'] };
  }

  // 1. logline：剧情骨架
  if (!String(outline.logline || '').trim()) {
    violations.push('logline 缺失或为空：未给出剧情骨架');
  }

  // 2. arc：剧情阶段脉络
  if (!Array.isArray(outline.arc) || outline.arc.filter((s: any) => String(s ?? '').trim()).length === 0) {
    violations.push('arc 缺失或为空数组：未给出剧情阶段脉络');
  }

  // 3. keyTurns.chunkId 闭包：转折点必须锚定到真实存在的片段
  const keyTurns = Array.isArray(outline.keyTurns) ? outline.keyTurns : [];
  for (let i = 0; i < keyTurns.length; i++) {
    const cid = String(keyTurns[i]?.chunkId || '').trim();
    const turn = String(keyTurns[i]?.turn || '').trim();
    if (!cid) {
      violations.push(`keyTurns[${i}] 缺 chunkId：转折点未锚定片段`);
    } else {
      const matched = validChunkIds.some((v) => v === cid || v.startsWith(cid) || cid.startsWith(v));
      if (!matched) violations.push(`keyTurns[${i}] chunkId "${cid}" 不在片段流中：转折点无源（疑似编造）`);
    }
    if (!turn) violations.push(`keyTurns[${i}] 缺 turn 描述`);
  }

  // 4. characterMotives 角色名闭包：禁止凭空创造角色列表之外的人名
  if (
    Array.isArray(validRoleNames) && validRoleNames.length > 0
    && outline.characterMotives && typeof outline.characterMotives === 'object' && !Array.isArray(outline.characterMotives)
  ) {
    const roleSet = new Set(validRoleNames.map((n) => String(n).trim()).filter(Boolean));
    for (const name of Object.keys(outline.characterMotives)) {
      const key = String(name).trim();
      if (!roleSet.has(key)) violations.push(`characterMotives 出现角色列表之外的角色 "${key}"：疑似凭空创造人物`);
    }
  }

  // 5. hasClearEnding 布尔
  if (typeof outline.hasClearEnding !== 'boolean') {
    violations.push('hasClearEnding 非布尔值：结局判定缺失');
  }

  // 6. spine / beats（叙事骨架 · 先规划后写）：骨架必须成形，节拍必须落到真实片段
  const spine = outline.spine;
  if (!spine || typeof spine !== 'object' || Array.isArray(spine)) {
    violations.push('spine 缺失：未给出叙事骨架（开场钩子/收尾未解问题）');
  } else {
    if (!String(spine.hook ?? '').trim()) violations.push('spine.hook 缺失：未给出开场钩子');
    if (!String(spine.setup ?? '').trim()) violations.push('spine.setup 缺失：未给出铺垫');
    if (!String(spine.turn ?? '').trim()) violations.push('spine.turn 缺失：未给出转折');
    if (!String(spine.openQuestion ?? '').trim()) violations.push('spine.openQuestion 缺失：未给出收尾未解问题');
  }
  const beats = Array.isArray(outline.beats) ? outline.beats : [];
  if (beats.length === 0) {
    violations.push('beats 为空：未给出节拍分配，无法先规划后写');
  }
  for (let i = 0; i < beats.length; i++) {
    const cid = String(beats[i]?.chunkId || '').trim();
    const beat = String(beats[i]?.beat || '').trim();
    if (!cid) {
      violations.push(`beats[${i}] 缺 chunkId：节拍未锚定片段`);
    } else {
      const matched = validChunkIds.some((v) => v === cid || v.startsWith(cid) || cid.startsWith(v));
      if (!matched) violations.push(`beats[${i}] chunkId "${cid}" 不在片段流中：节拍无源（疑似编造）`);
    }
    if (!beat) violations.push(`beats[${i}] 缺 beat 描述：该拍要讲什么未定义`);
  }

  // 7. chapters 形态（两阶段）：数量与编号必须与系统预划分严格对齐
  if (expectedChapterCount !== null) {
    if (!Array.isArray(outline.chapters) || outline.chapters.length !== expectedChapterCount) {
      violations.push(`chapters 数量应为 ${expectedChapterCount}，实际 ${Array.isArray(outline.chapters) ? outline.chapters.length : 0}：章节结构未对齐`);
    } else {
      for (let i = 0; i < outline.chapters.length; i++) {
        const c = outline.chapters[i];
        if (Number(c?.index) !== i + 1) violations.push(`chapters[${i}].index 应为 ${i + 1}，实际 ${c?.index}：编号不连续`);
        if (!String(c?.title ?? '').trim()) violations.push(`chapters[${i}] 缺 title`);
        if (!String(c?.summary ?? '').trim()) violations.push(`chapters[${i}] 缺 summary`);
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

export class ScriptGenStrategy extends BaseNodeStrategy<ScriptGenInput, GeneratedShot[]> {
  readonly nodeType = 'script-gen';

  /** 函数级中文注释：把单条 ASR 行的时间戳统一归一化成「毫秒」，供三处时间判定复用（L387 chunk 时长 / L451 chunk 台词过滤 / L509 子段台词中点判定）。
   * 目的：修复「ASR 的 start/end（秒）→ 直接当毫秒写入 startMs」的单位错位 bug（8 月 19 日项目一句台词都对不上的根因）。
   * 规则：
   *   1. 【真值不覆盖】优先使用 asrLine.startMs / endMs（明确是毫秒），直接四舍五入取整；
   *   2. 否则看 asrLine.start / end（ASR 工具链输出的是秒，number 类型时 ×1000）；
   *   3. 全缺失则用给定 defaultStartMs / defaultEndMs 兜底（由调用方决定默认值）。 */
  private static _asrLineToMs(
    line: any,
    defaultStartMs: number,
    defaultEndMs?: number,
  ): { startMs: number; endMs: number } {
    const startMs: number =
      typeof line?.startMs === 'number'
        ? Math.round(line.startMs)
        : typeof line?.start === 'number'
          ? Math.round(line.start * 1000)
          : Math.round(defaultStartMs);
    const endMs: number =
      typeof line?.endMs === 'number'
        ? Math.round(line.endMs)
        : typeof line?.end === 'number'
          ? Math.round(line.end * 1000)
          : (defaultEndMs != null ? Math.round(defaultEndMs) : startMs + 4000);
    return { startMs, endMs };
  }

  /** 函数级中文注释：由一组 ASR 行计算该片段的台词时间范围 {asrStartMs, asrEndMs}（源毫秒）。
   * 供语义切章的「ASR 空白期加分」使用：相邻 chunk 间存在 >3s 无对白空白即视为天然剪辑呼吸点。
   * 任一行时间戳非法（缺 start/end，仅能靠 default 兜底）→ 返回空对象（无真实范围不给加分，防假信号）。 */
  private static _asrRangeMs(lines: any[]): { asrStartMs?: number; asrEndMs?: number } {
    const linesArr = Array.isArray(lines) ? lines : [];
    if (linesArr.length === 0) return {};
    const hasRealTiming = (l: any) =>
      (typeof l?.startMs === 'number') || (typeof l?.start === 'number') ||
      (typeof l?.endMs === 'number') || (typeof l?.end === 'number');
    if (!linesArr.every(hasRealTiming)) return {};
    let min = Infinity;
    let max = -Infinity;
    for (const l of linesArr) {
      const { startMs, endMs } = ScriptGenStrategy._asrLineToMs(l, 0);
      if (startMs < min) min = startMs;
      if (endMs > max) max = endMs;
    }
    const out: { asrStartMs?: number; asrEndMs?: number } = {};
    if (Number.isFinite(min)) out.asrStartMs = min;
    if (Number.isFinite(max)) out.asrEndMs = max;
    return out;
  }

  /**
   * 原声段「逐行字幕」取词（2026-10-23）：把 ASR 在该原声时间窗内的台词行按时间顺序取出，
   * 每行保留自己的 startMs/endMs（源坐标、已裁剪到窗内），供导出层按行生成字幕条——
   * 字幕随人声出现/消失，而不是一条文本撑满整个原声窗。
   *
   * 口径：只说抄，不改写、不概括、不补旁白——原声段保留的是原片人声，字幕必须与听到的台词逐字一致。
   * ASR 本身可能断字（如"他什么不见电话"），但那是原声给出的唯一文本事实，宁可保留原样也不让 LLM 二次创作。
   *
   * @returns 中文台词行；窗口内无 ASR / 台词非中文 → 返回空数组（外语无法逐字抄录，
   *          由 prompt 约束 LLM 产出忠实中文译句，导出退回单条字幕）。
   */
  private static _asrSubLines(
    lines: any[],
    startMs?: number,
    endMs?: number,
  ): Array<{ text: string; startMs: number; endMs: number }> {
    const linesArr = Array.isArray(lines) ? lines : [];
    const s0 = Number(startMs);
    const e0 = Number(endMs);
    if (linesArr.length === 0 || !Number.isFinite(s0) || !Number.isFinite(e0) || e0 <= s0) return [];
    const picked: Array<{ text: string; startMs: number; endMs: number }> = [];
    for (const line of linesArr) {
      const { startMs: ms, endMs: me } = ScriptGenStrategy._asrLineToMs(line, 0);
      if (!Number.isFinite(ms)) continue;
      const effEnd = Number.isFinite(me) && me > ms ? me : ms + 2000;
      /** 与窗口有交集即取：原声窗由 findAsrWindowByTime 收敛，边界允许半句重叠 */
      if (effEnd <= s0 || ms >= e0) continue;
      const rawText = String(line?.text ?? line?.originalText ?? '').replace(/\s+/g, '');
      if (!rawText) continue;
      /** 单行中文判定：非中文行（外语/纯符号）不抄，避免字幕中外文混排 */
      const han = (rawText.match(/[\u4e00-\u9fa5]/g) || []).length;
      const letters = (rawText.match(/[\p{L}\p{N}]/gu) || []).length;
      if (han < 1 || letters === 0 || han / letters < 0.5) continue;
      /** 裁剪到窗内，保证字幕条不越出原声段 */
      const cs = Math.max(ms, s0);
      const ce = Math.min(effEnd, e0);
      if (ce - cs < 100) continue;
      if (picked.length > 0 && picked[picked.length - 1].text === rawText) continue;
      picked.push({ text: rawText, startMs: cs, endMs: ce });
    }
    picked.sort((a, b) => a.startMs - b.startMs);
    return picked;
  }

  /** 函数级中文注释：文本变化判定——归一化后 Jaccard token 相似度 < 0.5 且双方非空且不同 → 视为剧情信号变化。
   * 防缺失字段给假强度：任一为空直接判不变（不给边界加分）。 */
  private static _textShifted(a: unknown, b: unknown): boolean {
    const sa = typeof a === 'string' ? a.trim().replace(/\s+/g, '') : '';
    const sb = typeof b === 'string' ? b.trim().replace(/\s+/g, '') : '';
    if (!sa || !sb) return false;
    if (sa === sb) return false;
    const tokensA = new Set(sa);
    const tokensB = new Set(sb);
    let inter = 0;
    tokensA.forEach((t) => { if (tokensB.has(t)) inter += 1; });
    const union = tokensA.size + tokensB.size - inter;
    if (union === 0) return false;
    return inter / union < 0.5;
  }

  /** 函数级中文注释：角色集合 Jaccard 距离 = 1 − |∩|/|∪|，用于多人/群戏时主体切换的鲁棒判定。
   * 单值字符串也归一为单元素集合；任一侧为空集返 0（不给强度，防假信号）。 */
  private static _charShiftScore(aArr: unknown, bArr: unknown): number {
    const toSet = (v: unknown): Set<string> => {
      const out = new Set<string>();
      if (Array.isArray(v)) {
        for (const x of v) { const s = String(x).trim(); if (s) out.add(s); }
      } else if (typeof v === 'string' && v.trim()) {
        out.add(v.trim());
      }
      return out;
    };
    const A = toSet(aArr);
    const B = toSet(bArr);
    if (A.size === 0 || B.size === 0) return 0;
    let inter = 0;
    A.forEach((x) => { if (B.has(x)) inter += 1; });
    const union = new Set([...A, ...B]).size;
    if (union === 0) return 0;
    return 1 - inter / union;
  }

  /** 函数级中文注释：相邻 chunk 间的无对白空白秒数（剪辑天然呼吸点）。ASR 时间戳缺失返 0（不给加分）。 */
  private static _asrGapSec(cur: any, nxt: any): number {
    const curEnd = typeof cur?.asrEndMs === 'number' ? cur.asrEndMs : undefined;
    const nxtStart = typeof nxt?.asrStartMs === 'number' ? nxt.asrStartMs : undefined;
    if (curEnd === undefined || nxtStart === undefined) return 0;
    return Math.max(0, (nxtStart - curEnd) / 1000);
  }

  /** 函数级中文注释：剧情语义边界强度 core[i]（相邻 cur→nxt），∈[0,1]，越高越该在此切章。
   * 信号权重：场景 0.50 / 情绪 0.20 / 氛围 0.15 / 主体(集合Jaccard≥0.5) 0.10 / 张力 0.05 / ASR空白>3s +0.10。 */
  private static _boundaryStrength(cur: any, nxt: any): number {
    const vc = (cur?.visualContext) || {};
    const vn = (nxt?.visualContext) || {};
    let s = 0;
    if (ScriptGenStrategy._textShifted(vc.shotStyle, vn.shotStyle)) s += 0.50; // 场景切换（最强转折）
    if (ScriptGenStrategy._textShifted(vc.emotion, vn.emotion)) s += 0.20; // 情绪骤变
    if (ScriptGenStrategy._textShifted(vc.atmosphere, vn.atmosphere)) s += 0.15; // 氛围切换
    if (ScriptGenStrategy._charShiftScore(vc.characters, vn.characters) >= 0.5) s += 0.10; // 主体移位
    if (ScriptGenStrategy._textShifted(vc.dramaticConflict, vn.dramaticConflict)) s += 0.05; // 张力出现
    if (ScriptGenStrategy._asrGapSec(cur, nxt) > 3.0) s += 0.10; // ASR 空白呼吸点
    return Math.min(1.0, s);
  }

  /**
   * 🔧 P1-5 prompt 瘦身：把 contextChunks 精简为 LLM 必需字段，降低输入 token（大项目 300+ chunk 时收益显著）。
   *   - 去除冗余：startMs/durationMs（timeRange 已表达）、visualContext.characters（anchoredCharacters 已含）、
   *     keywords（LLM 不消费，防止长尾噪声词稀释注意力）
   *   - 保留：chunkId（阶段A keyTurns 须引用）、timeRange、durationSec（驱动每段字数）、
   *     角色锚定、原声台词、视觉上下文（keyAction/情绪/氛围/运镜/冲突/主体/交互/场景分类）
   * 纯数据变换，不改变语义信息完整性；阶段A/B 共用，防两处 prompt 漂移。
   */
  private static slimContextChunks(chunks: any[], keyTurns?: Array<{ chunkId?: string; turn?: string }>): any[] {
    // 🎯 剧情坐标注入（2026-09-06）：把阶段A 产出的 keyTurns（转折点）按 chunkId 建立映射，
    //   按时间序遍历 chunks，维护"最近的前置转折点"，给每个 chunk 附加 plotBeat 字段。
    //   LLM 写每段解说时能直接看到"这段在推进哪个转折"，不用自己猜剧情坐标（贴合剧情主线的实质优化）。
    //   容错：chunkId 精确匹配 + 前缀匹配（microChunks 会把 chunk_001 拆成 chunk_001_1，前缀命中父 chunk 的转折点）。
    const turnByChunkId = new Map<string, string>();
    for (const t of (Array.isArray(keyTurns) ? keyTurns : [])) {
      const cid = String(t?.chunkId || '').trim();
      const turn = String(t?.turn || '').trim();
      if (cid && turn) turnByChunkId.set(cid, turn);
    }
    let currentBeat = '';
    return (chunks || []).map((c: any) => {
      const cid = String(c?.chunkId || '');
      if (cid) {
        if (turnByChunkId.has(cid)) {
          currentBeat = turnByChunkId.get(cid)!;
        } else {
          // 前缀匹配容错：chunk_001_1 → 命中 chunk_001 的转折点
          for (const [k, v] of turnByChunkId) {
            if (cid.startsWith(k)) { currentBeat = v; break; }
          }
        }
      }
      const v = c?.visualContext || {};
      return {
        chunkId: c.chunkId,
        // 🎯 剧情坐标：该 chunk 最近的剧情转折点（无转折点时为 undefined，不占 token）
        plotBeat: currentBeat || undefined,
        timeRange: c.timeRange,
        durationSec: c.durationSec,
        anchoredCharacters: Array.isArray(c.anchoredCharacters) && c.anchoredCharacters.length > 0 ? c.anchoredCharacters : undefined,
        asrContext: c.asrContext || undefined,
        visual: {
          keyAction: v.keyAction || undefined,
          emotion: v.emotion || undefined,
          atmosphere: v.atmosphere || undefined,
          cameraMovement: v.cameraMovement || undefined,
          dramaticConflict: v.dramaticConflict || undefined,
          primarySubject: v.primarySubject || undefined,
          secondarySubjects: Array.isArray(v.secondarySubjects) && v.secondarySubjects.length > 0 ? v.secondarySubjects : undefined,
          interaction: v.interaction || undefined,
          shotStyle: v.shotStyle || undefined,
          // 🎬 场景/道具/服装/天气环境：阶段A 剧情接地推断的事实依据（画面 = 剧情唯一来源）
          scene: v.scene || undefined,
          keyProps: v.keyProps || undefined,
          costume: v.costume || undefined,
          weatherEnv: v.weatherEnv || undefined,
        },
      };
    });
  }

  protected async validate(_input: ScriptGenInput): Promise<void> {
  }

  protected async performTask(
    input: ScriptGenInput,
    context: ExecutionContext,
    _cacheDir: string,
    /** 第三参 results 承载章粒度流式推送（partialParagraphs + streamMeta，§五 5.2/5.3-C） */
    onProgress: (p: number, s: string, results?: any) => void
  ): Promise<GeneratedShot[]> {
    // 进度条 0% 起步：确保首个进度事件从 0 开始递增，避免前端进度条直接跳到 10%
    onProgress(0, '开始生成解说文案...');
    // 进度段重排（L1 Strategy 层按耗时权重）：阶段1（准备+剧情理解）仅占 0~15，阶段2（正文生成）20~85
    onProgress(5, '正在收集上游视觉与听觉感知数据...');

    // 读取用户选择的语速（字/秒）：节点入参 → 项目级参数（PipelineEngine 从 metadata.speechRate 载入）→ 默认 4.5
    // 🔧 修复前引擎只传硬编码默认参数，步骤3 的语速/原声档/目标篇幅等选择全部失效。
    const speechRate = input.speechRate || context.pipelineParams?.speechRate || 4.5;

    // 融合方案参数：枚举按钮组 + 连续值协同（替代旧版 R/S/T/P 滑块）
    const DEFAULT_PARAMS: import('../../../shared/types/entities/editor').PipelineParams = {
      narrativePerspective: 'third',
      narrationRatio: 0.8, // 解说占比 0~1：0.8=解说为主、留 20% 给原声
      rhythmMode: 'mixed',
      /** 缺省体裁：剧集（短剧/电视剧为主场景）；电影/科普/纪录片由用户在步骤3 直选覆盖 */
      contentKind: 'series',
      emotionTone: 'neutral',
      hookIntensity: 0.7,
      targetNarrationDurationSec: 0,
      // 🎯 目标成片篇幅：0 = 自动（沿用视频总长推导），定律一 T_target 输入口径见 PipelineParams 注释
      targetDurationSec: 0,
      // 📝 用户创作描述：缺省不注入提示词（旧行为）
      creativeBrief: undefined,
    };
    const params = input.pipelineParams || context.pipelineParams || DEFAULT_PARAMS;
    const hookIntensity = params.hookIntensity ?? 0.7;

    /**
     * SSOT：解说密度折减系数 DR 直接引用契约层唯一映射表 DENSITY_RATIO_BY_AUDIO_STRATEGY
     * （smart_keep 0.80 / pure_narration 0.85 / original_focus 0.35，与前端三选一按钮同表同口径）。
     * legacy 兼容：老工程 pipelineParams 无 audioStrategy 字段时退化为直接采用 narrationRatio
     * （旧口径 n 即填充率；前端切换三档预设时同步写回 narrationRatio 整体提交，两链路不发散）。
     * 允许标记原声段落仍由 narrationRatio < 1 派生（叙述占比语义不变）。
     */
    const narrationRatio = Math.max(0, Math.min(1, params.narrationRatio ?? 0.8));
    // 字数预算系数 = 解说密度折减系数 DR：audioStrategy 三档优先，缺失退化为 narrationRatio；
    // 单段与总量共用同一系数，LLM 逐段写满即等于总量预算，
    // 从源头消除"单段 85% 写满、总量只有 72%"导致的字数失控。
    let densityFillRate =
      (params.audioStrategy !== undefined ? DENSITY_RATIO_BY_AUDIO_STRATEGY[params.audioStrategy] : undefined)
      ?? narrationRatio;

    /**
     * TTS 标点停顿折损系数：按 rhythmMode 差异化取值（之前全局固定 0.85 导致双向失真）
     * - short_fast(短句快切): 频繁逗号/感叹号 → 约 15% 停顿占比 → discountFactor = 0.85
     * - mixed(长短交替): 适度标点 → 约 10% 停顿占比 → discountFactor = 0.90
     * - slow_soothing(长句舒缓): 少标点 + 句号情感节点 → 约 7% 停顿占比 → discountFactor = 0.93
     */
    const DISCOUNT_BY_RHYTHM: Record<string, number> = {
      short_fast: 0.85,
      mixed: 0.90,
      slow_soothing: 0.93,
    };
    const discountFactor = DISCOUNT_BY_RHYTHM[params.rhythmMode] ?? 0.88;

    // ========== 阶段1：ContextChunk 结构化数据组装（时序对齐 + 角色锚定） ==========
    // 收集上游视觉数据（downstreamContext 优先）和 ASR 字幕数据
    const upstreamNodeIds = Array.from(context.bus.keys()).filter(
      id => id !== 'source_root'
    );

    let visualShots: any[] = []; // 结构化视觉片段（含 action/emotion/keywords）
    let sceneDescriptions = '';   // 兼容：原始画面描述长文本
    let asrLines: any[] = [];     // ASR 台词行（含时间戳）
    /** 🎬 全片剧情故事线（各帧 action 时序串联），供剧情理解阶段感知全局剧情 */
    let storyLine = '';

    for (const nodeId of upstreamNodeIds) {
      const busData = context.bus.get(nodeId);
      if (!busData) continue;
      // 优先使用 downstreamContext.shots（5维结构化数据，比长文本省 70% Token）
      if (visualShots.length === 0 && busData.downstreamContext?.shots?.length) {
        visualShots = busData.downstreamContext.shots;
      }
      if (!sceneDescriptions && busData.sceneDescriptions) {
        sceneDescriptions = busData.sceneDescriptions;
      }
      if (!storyLine && busData.storyLine) {
        storyLine = busData.storyLine;
      }
      if (asrLines.length === 0) {
        const rawLines = busData.asrLines || busData.lines || [];
        if (rawLines.length > 0) asrLines = rawLines;
        else if (busData.asrText && typeof busData.asrText === 'string') {
          asrLines = [{ text: busData.asrText, startMs: 0 }];
        }
      }
    }
    // 兼容 input 直接传入的数据
    if (visualShots.length === 0 && input.visionResult?.downstreamContext?.shots?.length) {
      visualShots = input.visionResult.downstreamContext.shots;
    } else if (!sceneDescriptions && input.visionResult?.sceneDescriptions) {
      sceneDescriptions = input.visionResult.sceneDescriptions;
    }
    if (asrLines.length === 0 && input.audioResult?.lines && Array.isArray(input.audioResult.lines)) {
      asrLines = input.audioResult.lines;
    }

    /** 🎯 帧 → 结构化镜头派生（2026-10-30）：步骤3 单节点执行时上游只注入 `visionResult.frames`
     *  （步骤2 原始帧，结构化字段嵌在 downstream 下 + 顶层 timeMs/description），
     *  `downstreamContext.shots` 恒缺失 ⇒ visualShots 恒空 ⇒ 两条链路同时失真：
     *  ① chunk 时间轴退化为「ASR 行数均分估算」——帧数 > ASR 行数时尾部 chunk 全部钳到最后一行台词，
     *     再被短 chunk 合并累加成越界长窗（实测末章 startMs 2695708/2699708、dur 10635/12325，超出片长）；
     *  ② 所有 chunk 的 visualContext 全空，LLM 只能看台词写文案（实测剧情/道具与画面脱节：烧烤、门禁句）。
     *  此处按帧真实 timeMs 派生与 downstreamContext.shots 同形状的镜头，一次修好时间轴 + 视觉上下文 + 锚点。 */
    if (visualShots.length === 0) {
      const derivedShots = deriveShotsFromFrames(
        Array.isArray(input.visionResult?.frames) ? input.visionResult.frames : [],
      );
      if (derivedShots.length > 0) {
        visualShots = derivedShots;
        AppLogger.info(LOG_TAGS.AI_AGENT,
          `[文案生成] 🎯 帧→镜头派生：downstreamContext.shots 缺失，改由 visionResult.frames 派生 `
          + `${derivedShots.length} 个结构化镜头（启用帧真实时间轴 + 帧视觉上下文）`);
      }
    }

    /** 🚫 排除区间（广告/无关片段）：台词与镜头都不参与文案参考 */
    const excludedRanges: any[] = Array.isArray((input as any)?.excludedRanges)
      ? (input as any).excludedRanges
      : [];
    const overlapsExcludedRange = (startMs: number, endMs: number) =>
      excludedRanges.some((r: any) => Number(r.endMs) > startMs && Number(r.startMs) < endMs);
    if (excludedRanges.length > 0) {
      asrLines = asrLines.filter((l: any) => {
        const line = ScriptGenStrategy._asrLineToMs(l, 0);
        return !overlapsExcludedRange(line.startMs, Math.max(line.endMs, line.startMs + 1));
      });
      visualShots = visualShots.filter((s: any) => {
        const startMs = Number(s?.startMs ?? (Number(s?.start) || 0) * 1000);
        const endMs = Number(
          s?.endMs ?? (s?.end != null ? Number(s.end) * 1000 : startMs + (Number(s?.durationMs) || 0)),
        );
        return !overlapsExcludedRange(startMs, Math.max(endMs, startMs + 1));
      });
    }

    // 构建 ContextChunk JSON 数组：将视觉片段与 ASR 台词按时序对齐
    // 每个 chunk 含 chunkId/timeRange/durationMs/anchoredCharacters/asrContext/visualContext
    const contextChunks: any[] = [];
    const totalShots = visualShots.length || (sceneDescriptions ? sceneDescriptions.split('\n').filter((l: string) => l.trim()).length : 0) || 1;

    // 按 ASR 时间戳计算每个 chunk 的近似时长（阶段4：真实时间轴字数预算）
    // 若无 ASR 时间戳，fallback 到每镜 4 秒硬编码
    const hasAsrTimestamps = asrLines.length > 0 && asrLines.some(l => l.startMs !== undefined || l.start !== undefined);

    /** 🎤 文案参考专用 ASR：剔除用户标记的歌词；时间轴边界仍使用原始 asrLines */
    const scriptAsrLines = asrLines.filter((l: any) => !l.isLyric);

    // 🎬 阶段4 真实时间轴检测：downstreamContext.shots 是否携带步骤1 落库的帧真实时间戳（源坐标，原视频绝对时间）。
    // 全部帧都有合法 timeMs 才启用真实时间轴（chunk 直接按帧时间聚合），否则回退 ASR 行数均分估算并 WARN 时间轴不精确。
    const hasRealFrameTimes = visualShots.length > 0
      && visualShots.every((s: any) => s && Number.isFinite(Number(s.timeMs)));
    if (!hasRealFrameTimes && visualShots.length > 0) {
      AppLogger.warn(LOG_TAGS.AI_AGENT, '[文案生成] ⚠️ 帧真实时间戳缺失，chunk 时间轴回退 ASR 行数均分估算，时间点可能不精确');
    } else if (visualShots.length === 0) {
      /** 🔬 P1（2026-09-30）探针补盲：旧条件 `!hasRealFrameTimes && visualShots.length > 0` 在帧源为空时
       *  **静默不告警**，导致"帧时间轴缺失"在日志里查不到（实测步骤3 单节点执行时 visualShots 恒为空）。
       *  此处显式告警，标明 chunk 时间轴已退化为 ASR 估算（锚点帧源另走 anchorFrames，不受此影响）。 */
      AppLogger.warn(LOG_TAGS.AI_AGENT,
        '[文案生成] ⚠️ 未收到 downstreamContext.shots（帧源为空），chunk 时间轴回退 ASR 行数均分估算；参考帧锚点改用 visionResult.frames');
    }

    for (let i = 0; i < totalShots; i++) {
      const shot = visualShots[i] || {};
      // 时间轴（阶段4 真实时间轴重构）：优先使用每帧真实 timeMs（源坐标，原视频绝对时间）。
      // 每帧即为一个 chunk：startMs = 该帧真实时间，durationMs = 到下一帧的间隔。
      // 替代旧的"按 ASR 行数均分"逻辑——其与画面真实时间错位，导致 chunk 时间轴与 ASR/视频切片对不上。
      let chunkStartMs = 0;
      let chunkDurationMs = 4000; // 默认 4 秒
      if (hasRealFrameTimes) {
        chunkStartMs = Math.round(Number(shot.timeMs));
        // 本帧时长 = 下一帧真实时间 - 本帧时间（末帧无下一帧时用 ASR 末尾时间，避免截断片尾）
        if (i + 1 < visualShots.length) {
          chunkDurationMs = Math.max(1000, Math.round(Number(visualShots[i + 1].timeMs)) - chunkStartMs);
        } else if (asrLines.length > 0) {
          const lastAsrEndMs = asrLines.reduce((max: number, l: any) => {
            const endMs = ScriptGenStrategy._asrLineToMs(l, 0).endMs;
            return Number.isFinite(endMs) && endMs > max ? endMs : max;
          }, 0);
          chunkDurationMs = Math.max(1000, lastAsrEndMs - chunkStartMs);
        }
      } else if (hasAsrTimestamps && asrLines.length > 0) {
        // 回退路径（帧无真实时间戳，如旧缓存/旧流程数据）：按 ASR 行数均分估算
        const linesPerChunk = Math.max(1, Math.floor(asrLines.length / totalShots));
        const startLine = asrLines[Math.min(i * linesPerChunk, asrLines.length - 1)];
        const endLine = asrLines[Math.min((i + 1) * linesPerChunk - 1, asrLines.length - 1)];
        // 🔧 修复 Bug A1：ASR 的 start/end 字段是「秒」，之前直接赋给毫秒变量，导致时间戳被压缩 1000 倍（8/19 项目一句都对不上）
        const startParsed = ScriptGenStrategy._asrLineToMs(startLine, 0);
        const DEFAULT_START_MS = startParsed.startMs;
        const endParsed = ScriptGenStrategy._asrLineToMs(endLine, DEFAULT_START_MS, DEFAULT_START_MS + 4000);
        chunkStartMs = startParsed.startMs;
        chunkDurationMs = Math.max(1000, endParsed.endMs - startParsed.startMs); // 至少 1 秒
      }

      // 🎯 角色名对齐：步骤1人脸识别产出权威角色名（input.roles[].name），
      // 步骤2 VLM 输出的角色名可能带后缀/略有出入（如"崔国明（中年）"），
      // 此处统一规范化为步骤1的权威姓名，确保文案与步骤1人脸识别的角色名一致。
      const step1AuthoritativeNames: string[] = (input.roles || [])
        .map((r: any) => (r && r.name ? String(r.name).trim() : ''))
        .filter(Boolean)
        // 自动命名的"角色_N"是机械编号，不参与对齐，VLM 对未命名人物用"男子/女子"泛称即可
        .filter((n: string) => !/^角色_\d+$/.test(n));
      // 归一化辅助：去括号后缀 + 去空白，用于模糊匹配
      const cleanRole = (s: string) => s.replace(/[（(【\[].*?[）)】\]]/g, '').replace(/\s+/g, '');
      // 将 VLM 角色名对齐到步骤1权威姓名；无法匹配时回退 VLM 原名，避免丢角色
      const normalizeRoleName = (v: string): string => {
        const trimmed = v.trim();
        if (!trimmed) return trimmed;
        if (step1AuthoritativeNames.includes(trimmed)) return trimmed;
        const cleanV = cleanRole(trimmed);
        if (!cleanV) return trimmed;
        for (const name of step1AuthoritativeNames) {
          const cleanName = cleanRole(name);
          if (cleanV === cleanName) return name;
          // 双向包含判同：VLM 输出"国明"或"崔国明（中年）"都能命中"崔国明"
          if (cleanV.length >= 2 && (cleanV.includes(cleanName) || cleanName.includes(cleanV))) return name;
        }
        return trimmed;
      };

      // 角色锚定：从 shot.characters / primarySubject / secondarySubjects / subject 提取该片段出现的人物
      // 视觉分析可能只输出 primarySubject（如"崔国明"）而未填 characters，须全部并入，避免 LLM 拿不到角色名而全文用"他"
      const anchoredCharacters: string[] = [];
      // 无效占位值过滤：VLM 可能输出"无/未知/背景/路人/群众"等，需剔除，避免污染角色锚定
      const INVALID_ROLE_PATTERN = /^(无|未知|不清楚|背景|路人|群众|群演|旁白|画外音|观众|unknown|null|none|发现|看到|画面)$/i;
      const collectRole = (v: unknown) => {
        if (typeof v === 'string' && v.trim() && !INVALID_ROLE_PATTERN.test(v.trim())) {
          // 对齐到步骤1人脸识别的权威角色名
          anchoredCharacters.push(normalizeRoleName(v.trim()));
        }
      };
      if (Array.isArray(shot.characters)) {
        shot.characters.forEach(collectRole);
      }
      collectRole(shot.primarySubject);
      if (Array.isArray(shot.secondarySubjects)) {
        shot.secondarySubjects.forEach(collectRole);
      }
      collectRole(shot.subject);
      // 去重且保持顺序
      const seen = new Set<string>();
      const uniqueRoles = anchoredCharacters.filter(r => {
        if (seen.has(r)) return false;
        seen.add(r);
        return true;
      });
      anchoredCharacters.length = 0;
      anchoredCharacters.push(...uniqueRoles);

      // ASR 上下文：优先使用步骤2 已按真实时间匹配好的帧台词（downstreamContext.shots.asrText），
      // 避免 step3 重复按时间戳匹配引入二次错位；缺失时才回退按 chunk 时间轴筛选 ASR 台词
      const shotAsrText = typeof shot?.asrText === 'string' ? shot.asrText.trim() : '';
      /** 有用户标记的歌词行时，不能再直接用步骤2 已拼好的 shot.asrText（其中可能含歌词） */
      const hasLyricMarked = scriptAsrLines.length !== asrLines.length;
      const chunkAsrLines = (!hasLyricMarked && shotAsrText)
        ? []
        : (hasAsrTimestamps
            ? scriptAsrLines.filter(l => {
                // 🔧 修复 Bug A2：ASR 的 l.start 是「秒」，之前直接跟毫秒变量 chunkStartMs 比，漏掉 ×1000（台词永远对不上）
                const lineStartMs = ScriptGenStrategy._asrLineToMs(l, 0).startMs;
                return lineStartMs >= chunkStartMs && lineStartMs < chunkStartMs + chunkDurationMs;
              })
            : scriptAsrLines.slice(i * Math.max(1, Math.floor(scriptAsrLines.length / totalShots)), (i + 1) * Math.max(1, Math.floor(scriptAsrLines.length / totalShots))));
      const asrContext = (!hasLyricMarked ? shotAsrText : '') || chunkAsrLines.map(l => l.text || l.content || '').filter(Boolean).join(' ') || '';

      // 🎬 语义切章 ASR 呼吸点前置：记录本 chunk 覆盖台词的真实时间范围（源毫秒）。
      // shotAsrText 路径（步骤2 已按真实时间匹配）无行级时间戳 → _asrRangeMs 返回 {}，不给加分。
      const { asrStartMs, asrEndMs } = ScriptGenStrategy._asrRangeMs(chunkAsrLines);

      // 🎬 视觉噪点过滤与 Key-Action 提纯：剔除"背景是一面墙"等静态水文
      // 仅保留戏剧动作（带【特写】镜头前缀）+ 微表情 + 噑点过滤后的 keywords
      // 让 LLM 注意力聚焦于戏剧冲突，而非环境描写
      const purifiedVisual = extractKeyVisualAction(shot);

      contextChunks.push({
        chunkId: `chunk_${String(i + 1).padStart(3, '0')}`,
        timeRange: `${formatMsToTime(chunkStartMs)} -> ${formatMsToTime(chunkStartMs + chunkDurationMs)}`,
        startMs: chunkStartMs,
        durationMs: chunkDurationMs,
        durationSec: parseFloat((chunkDurationMs / 1000).toFixed(1)),
        anchoredCharacters,
        /** 🎬 语义切章 ASR 呼吸点：本 chunk 覆盖台词的真实时间范围（源毫秒，便于相邻 chunk 算无对白空白期加分） */
        asrStartMs,
        asrEndMs,
        asrContext: asrContext ? `原声：${asrContext}` : '',
        visualContext: {
          keyAction: purifiedVisual.keyAction,           // 蒸馏后的动作（如：【特写/推】死死盯住冰鱼）
          emotion: purifiedVisual.emotion,                // 表情情绪（如：阴沉/咬牙）
          atmosphere: purifiedVisual.atmosphere,          // 氛围（如：压抑对峙）
          cameraMovement: purifiedVisual.cameraMovement,  // 🎥 运镜（如：推/摇/移）
          dramaticConflict: purifiedVisual.dramaticConflict, // ⚡ 剧情张力/看点（如：发现秘密）
          subject: purifiedVisual.subject,                // 👤 画面核心主体（如：张三）
          // 👥 P0 多人物关系建模：主焦点/陪体/交互/场景分类/角色集合，供 LLM 写主宾明确、有张力的旁白
          primarySubject: purifiedVisual.primarySubject,  // 👥 主焦点（如：张三）
          secondarySubjects: purifiedVisual.secondarySubjects, // 👥 陪体（如：["李四"]）
          interaction: purifiedVisual.interaction,        // 🤝 交互动作（如：张三举枪质问角落里的李四）
          shotStyle: purifiedVisual.shotStyle,            // 🎬 场景分类（如：双人对峙）
          characters: purifiedVisual.characters,          // 🎭 角色集合（供 step3 角色锚定/step5 组合过滤）
          keywords: purifiedVisual.purifiedKeywords,      // 噑点过滤后的关键词
          // 🎬 场景/道具/服装/天气环境：步骤2 真实产出，供阶段A 剧情接地推断（画面是剧情唯一事实依据）
          scene: purifiedVisual.scene,                    // 🎬 场景（如：老旧客厅）
          keyProps: purifiedVisual.keyProps,              // 🎬 关键道具（如：一把生锈的钥匙）
          costume: purifiedVisual.costume,                // 🎬 服装（如：褪色工装）
          weatherEnv: purifiedVisual.weatherEnv,          // 🌦 天气/环境（如：黄昏暴雨）
        },
      });
    }

    // ========== 阶段1.5：微 chunk 切分 — 单 chunk 时间上限 12 秒 ==========
    // step2 输出的 shot 粒度可能很粗(45~72秒)，导致 LLM 生成 100+ 字长段落
    // step3 自己按时间上限切分，每个子 chunk 继承父 visualContext，但 ASR 按各自时间段重新筛选
    // 🔧 P1-5 粒度修正：上限从 5s 提到 12s。此前 5s 上限会把正常镜头（如 8~12s/帧）硬切成 4~5s 碎片，
    //   恰好跳过阶段1.6 的合并门槛（MIN_CHUNK_SEC=4s），产出大量孤立短句解说（用户反馈"文案不顺"）。
    //   12s 上限让常规镜头保持完整叙事单元（每段可写 ~50 字连贯长句，由断句器按字幕安全框切回）。
    const MAX_CHUNK_SEC = 12;
    const microChunks: any[] = [];
    for (const chunk of contextChunks) {
      if (chunk.durationSec <= MAX_CHUNK_SEC) {
        microChunks.push(chunk);
        continue;
      }
      // 按 MAX_CHUNK_SEC 切分长 chunk
      const subCount = Math.ceil(chunk.durationSec / MAX_CHUNK_SEC);
      const subDurationMs = Math.floor(chunk.durationMs / subCount);
      const baseChunkId = chunk.chunkId;
      for (let s = 0; s < subCount; s++) {
        const subStartMs = chunk.startMs + s * subDurationMs;
        const subEndMs = s === subCount - 1 ? chunk.startMs + chunk.durationMs : subStartMs + subDurationMs;
        const subDurationMsActual = subEndMs - subStartMs;
        // 重新筛选该时间段的 ASR 台词：按台词时间中点归属，避免跨越分割点的台词被硬裁剪
        const subAsrLines = hasAsrTimestamps
          ? scriptAsrLines.filter(l => {
              // 🔧 修复 Bug A3：ASR 的 l.start / l.end 是「秒」，之前直接当毫秒算中点，中点永远 < subStartMs，子段拿不到台词
              const line = ScriptGenStrategy._asrLineToMs(l, 0);
              const midPoint = (line.startMs + line.endMs) / 2;
              return midPoint >= subStartMs && midPoint < subEndMs;
            })
          : [];
        const subAsrContext = subAsrLines.map(l => l.text || l.content || '').filter(Boolean).join(' ') || '';
        // 🎬 语义切章 ASR 呼吸点：子 chunk 用筛选到的 subAsrLines 行级时间戳重算台词范围
        const { asrStartMs: subAsrStartMs, asrEndMs: subAsrEndMs } = ScriptGenStrategy._asrRangeMs(subAsrLines);
        microChunks.push({
          chunkId: `${baseChunkId}_${s + 1}`,
          timeRange: `${formatMsToTime(subStartMs)} -> ${formatMsToTime(subEndMs)}`,
          startMs: subStartMs,
          durationMs: subDurationMsActual,
          durationSec: parseFloat((subDurationMsActual / 1000).toFixed(1)),
          anchoredCharacters: chunk.anchoredCharacters,
          asrStartMs: subAsrStartMs,
          asrEndMs: subAsrEndMs,
          asrContext: subAsrContext ? `原声：${subAsrContext}` : '',
          visualContext: chunk.visualContext,
        });
      }
    }
    // 用微 chunk 替换粗 chunk
    contextChunks.length = 0;
    contextChunks.push(...microChunks);

    // ========== 阶段1.6：短 chunk 合并 — 消除碎片，保证每段有足够字数写连贯叙事 ==========
    // 用户反馈：step2 的 shot 时长可能只有 1.2~3 秒，按"每 chunk 一段解说 + 字数硬上限"生成时，
    // 每段只能写 4~15 字，被迫凑成 9~10 字孤立短句，段落间无衔接、无剧情纵深。
    // 方案：把时长 < MIN_CHUNK_SEC(10s) 的连续 chunk 向前合并成更大的叙事单元，
    // 让每段能容纳完整长句/多分句，真正写出"通顺连贯"的解说，再交给断句器按字幕安全框切回。
    // 🔧 P1-5 合并门槛修正：4s → 10s。4s 门槛对微切分产物（4~5s）几乎不生效（恰好 ≥4s 跳过合并），
    //   导致 322 段碎片。10s 门槛把 4~9s 的连续片段并入前段，形成 10s+ 的连贯叙事单元。
    const MIN_CHUNK_SEC = 10;
    if (contextChunks.length > 1) {
      const mergedChunks: any[] = [];
      let unit: any = null; // 当前正在累积的叙事单元
      for (const chunk of contextChunks) {
        if (!unit) {
          unit = { ...chunk };
          mergedChunks.push(unit);
          continue;
        }
        // 当前单元时长未达标 → 并入该 chunk，扩展时间轴并拼接 ASR/关键动作上下文
        if (unit.durationSec < MIN_CHUNK_SEC) {
          unit.durationMs += chunk.durationMs;
          unit.durationSec = parseFloat((unit.durationMs / 1000).toFixed(1));
          unit.timeRange = `${unit.timeRange.split(' -> ')[0]} -> ${chunk.timeRange.split(' -> ')[1]}`;
          if (chunk.asrContext) unit.asrContext = [unit.asrContext, chunk.asrContext].filter(Boolean).join(' ');
          // 语义切章 ASR 呼吸点：合并时 ASR 台词范围取并集（min 起点 / max 终点），空白期判定对合并后单元仍正确
          if (chunk.asrStartMs !== undefined && (unit.asrStartMs === undefined || chunk.asrStartMs < unit.asrStartMs)) unit.asrStartMs = chunk.asrStartMs;
          if (chunk.asrEndMs !== undefined && (unit.asrEndMs === undefined || chunk.asrEndMs > unit.asrEndMs)) unit.asrEndMs = chunk.asrEndMs;
          const prevKey = unit.visualContext?.keyAction || '';
          const curKey = chunk.visualContext?.keyAction || '';
          if (curKey) unit.visualContext = { ...unit.visualContext, keyAction: [prevKey, curKey].filter(Boolean).join('；') };
        } else {
          unit = { ...chunk };
          mergedChunks.push(unit);
        }
      }
      // 末尾若残留 < MIN_CHUNK_SEC 的孤立单元，并入前一段，避免尾部碎片段
      const tail = mergedChunks[mergedChunks.length - 1];
      if (mergedChunks.length > 1 && tail.durationSec < MIN_CHUNK_SEC) {
        mergedChunks.pop();
        const prev = mergedChunks[mergedChunks.length - 1];
        prev.durationMs += tail.durationMs;
        prev.durationSec = parseFloat((prev.durationMs / 1000).toFixed(1));
        prev.timeRange = `${prev.timeRange.split(' -> ')[0]} -> ${tail.timeRange.split(' -> ')[1]}`;
        if (tail.asrContext) prev.asrContext = [prev.asrContext, tail.asrContext].filter(Boolean).join(' ');
        // 语义切章 ASR 呼吸点：尾部并入同样取并集
        if (tail.asrStartMs !== undefined && (prev.asrStartMs === undefined || tail.asrStartMs < prev.asrStartMs)) prev.asrStartMs = tail.asrStartMs;
        if (tail.asrEndMs !== undefined && (prev.asrEndMs === undefined || tail.asrEndMs > prev.asrEndMs)) prev.asrEndMs = tail.asrEndMs;
        const pk = prev.visualContext?.keyAction || '';
        const ck = tail.visualContext?.keyAction || '';
        if (ck) prev.visualContext = { ...prev.visualContext, keyAction: [pk, ck].filter(Boolean).join('；') };
      }
      contextChunks.length = 0;
      contextChunks.push(...mergedChunks);
    }

    // 计算总时长（秒）用于字数预算（阶段4：真实时间轴替代 sceneLineCount*4 硬编码）
    const totalDurationSec = contextChunks.reduce((sum, c) => sum + c.durationSec, 0) || (totalShots * 4);

    // 🔧 P1-5 算法修正（用户澄清语义）：解说占比与目标时长是**两个独立维度，互不覆盖**。
    //   - narrationRatio（解说占比）= 每段解说词的丰满度：每段按 ratio 比例写满（0.85 = 每段写 85% 容量），文案丰富连贯
    //   - targetNarrationDurationSec（目标时长）= 文案总量预算：整个文案总共写多少分钟/多少字
    //   旧实现用 targetSec/视频总时长 覆盖 densityFillRate，导致设 400s 时每段填充率被压到 ~16%
    //   → 每段只能写 5~15 字孤立短句，文案机械（"一个都不顺"的根因）。
    //   现在：densityFillRate 恒等于 narrationRatio（每段保持丰满），targetSec 只作总量软约束：
    //   ① 注入 prompt（优先关键剧情段写满、过渡段留白控制总量）② 生成后总量校验提示。
    /**
     * 总量预算取值链（三层优先级，SSOT 见 PipelineParams.targetDurationSec 注释）：
     * ① targetDurationSec>0（目标成片篇幅 T_target）：定律一标准式 N = ⌊T_target × v × DR × α⌋，
     *    其中 v=speechRate、DR=densityFillRate（audioStrategy 三档打包原声让位）、α=0.85 标点停顿折损；
     *    ⛔ 新定律一路径禁止叠加 rhythmMode 折损表（旧模型遗产），T/v/DR/α 各乘一次即止。
     * ② targetNarrationDurationSec>0（解说净时长软约束，legacy 存量兼容）：保留旧口径
     *    N = ⌊targetSec × v × DR × 节奏折损⌋，老工程行为零跳变。
     * ③ 二者皆无 → null：下游退化为容量估算 floor(T_source × v × DR × discountFactor)。
     */
    const ALPHA_PUNCTUATION_PAUSE = 0.85; // 定律一 α：标点停顿折损系数（与方案 §八验收算例同源）
    const presetDurationSec = typeof params.targetDurationSec === 'number' && params.targetDurationSec > 0
      ? params.targetDurationSec
      : null;
    const legacyTargetSec = typeof params.targetNarrationDurationSec === 'number' && params.targetNarrationDurationSec > 0
      ? params.targetNarrationDurationSec
      : null;
    // 目标总量预算（字数）：定律一 N_total = ⌊T_target × v × DR × α⌋。
    // 🔍 双重扣减审计：presetDurationSec / legacyTargetSec 均为用户纯输入目标时长，此处与全链路均无
    // T_target−T_original_asr 式二次减扣；densityFillRate 已是 DR 本体（或 legacy narrationRatio），下游不得再乘。
    const discountByRhythmForLegacy: Record<string, number> = { short_fast: 0.85, mixed: 0.90, slow_soothing: 0.93 };
    const targetBudgetChars = presetDurationSec !== null
      ? Math.floor(presetDurationSec * speechRate * densityFillRate * ALPHA_PUNCTUATION_PAUSE)
      : legacyTargetSec !== null
        ? Math.floor(legacyTargetSec * speechRate * densityFillRate * (discountByRhythmForLegacy[params.rhythmMode] ?? 0.90))
        : null;
    /** 注入 prompt / 日志的"当前生效目标时长"展示别名：成片篇幅优先，legacy 解说时长兜底 */
    const effectiveTargetSec = presetDurationSec ?? legacyTargetSec;

    // 使用 LLMFactory.createAdapter 自动读取用户配置的模型和 API Key
    const { adapter, modelName, temperature } = LLMFactory.createAdapter('script');

    onProgress(12, '正在组装剧本 Prompt 并设定创作逻辑...');

    // ========== §3.5 两阶段生成基建：触发判定 / 本地章节装箱 / 定律二章节配额 ==========
    /**
     * 两阶段触发判定（§3.5 量化）：原片总时长 > 15 分钟启用两阶段流水线，防长视频
     * "前松后紧"剧情压缩；≤15min 保持单阶段直出，节省耗时与 token。
     * 时长口径取 chunk 合并后的画面真实时间轴总和 totalDurationSec。
     */
    const TWO_PHASE_TRIGGER_SEC = 900;

    /**
     * 章节时序装箱（本地启发式，非 LLM）：
     * 用相邻 chunk 间的「剧情语义边界强度」core[i]（见 _boundaryStrength：场景 0.50 / 情绪 0.20 /
     * 氛围 0.15 / 主体 0.10 / 张力 0.05 / ASR 空白>3s +0.10）做峰值筛选，把原本「时间均值硬切」变为
     * 「按视听语义转折自然划章」，让长视频章节边界落在场景切换/冲突爆发点上，消除机械均分的割裂感。
     *
     * 方案三处微调已纳入：
     *  ① 主体移位用 role 集合 Jaccard 距离（_charShiftScore ≥ 0.5）判定，多人对话小幅漂移不误切；
     *  ② 目标章数自适应：BaselineSec = clamp(T_total/15, 60, 180)，
     *     n_target = clamp(round(T_total / BaselineSec), 6, 24)，长片自然拉长到 2~3 分钟/章，避免撞 softMax=24 过度裁撤；
     *  ③ ASR 无对白空白期(>3s) +0.10，落在剪辑天然呼吸点上。
     *
     * 选择策略：候选峰值按强度降序贪心选中，服从「每章至少 minSpan 个 chunk」的跨度约束；
     * 峰值不足以达目标章数时，再按全边界强度降序补选，仍守跨度约束。
     * 若步骤2 视觉上下文全缺失（所有 core[i]=0），峰值集为空，退化为按跨度均分装箱，
     * 与原「时间均值切章」行为等价的兜底，保持长视频仍可出基本的均匀章节。
     * 配额守恒不依赖章数恒定：分章后 computeChapterQuotas 按各章实际时长占比分摊，Σquota ≡ N_total。
     * @param chunks 微切分+合并后的时序 ContextChunk 数组（有序）
     * @returns 连续章节二维数组（每章至少 1 个 chunk）
     */
    const splitIntoChapters = (chunks: any[]): any[][] => {
      const n = chunks.length;
      if (n <= 1) return [chunks];

      // ② 自适应目标章数（§2 微调）：基准时长随总时长拉长，避免长片撞 softMax 过度裁撤
      const baselineSec = Math.max(60, Math.min(180, totalDurationSec / 15));
      const targetCount = Math.max(6, Math.min(24, Math.round(totalDurationSec / baselineSec)));
      const targetCuts = Math.max(0, Math.min(targetCount - 1, n - 1));
      // 每章至少约"半均宽"个 chunk（下限 2），防止语义切分出碎片空章
      const minSpan = Math.max(2, Math.floor(n / Math.max(1, targetCount) / 2));

      // 边界强度序列 core[i]：相邻 chunk 间剧情语义转折强度（越高越该在此切章）
      const core: number[] = [];
      for (let i = 0; i < n - 1; i++) {
        core.push(ScriptGenStrategy._boundaryStrength(chunks[i], chunks[i + 1]));
      }

      // 候选峰值：局部极大（含等值平台起点）+ 强度达阈值才计，滤除噪声边界
      const cands: Array<{ idx: number; strength: number }> = [];
      for (let i = 0; i < n - 1; i++) {
        const leftOk = i === 0 || core[i] >= core[i - 1];
        const rightOk = i === n - 2 || core[i] > core[i + 1];
        if (leftOk && rightOk && core[i] >= 0.2) {
          cands.push({ idx: i, strength: core[i] });
        }
      }
      cands.sort((a, b) => b.strength - a.strength);

      // 跨度约束判定：切点 cx 与已选切点、以及首尾都须保持 ≥ minSpan 个 chunk 间距
      const cuts: number[] = []; // 升序维护已选切点（切在第 i 与 i+1 个 chunk 之间）
      const canAdd = (cx: number): boolean => {
        if (cx < minSpan - 1) return false;            // 首章宽度不足
        if (n - 1 - cx < minSpan) return false;        // 末章宽度不足
        for (const x of cuts) {
          if (Math.abs(x - cx) < minSpan) return false; // 两切点间距不足
        }
        return true;
      };
      const insertCut = (cx: number): void => {
        let pos = 0;
        while (pos < cuts.length && cuts[pos] < cx) pos++;
        cuts.splice(pos, 0, cx);
      };

      // 阶段1：峰值按强度降序优先选中（最强语义转折优先成为章节边界）
      for (const c of cands) {
        if (cuts.length >= targetCuts) break;
        if (canAdd(c.idx)) insertCut(c.idx);
      }
      // 阶段2：峰值不足以达目标章数时，按全边界强度降序补选（仍守跨度约束）
      if (cuts.length < targetCuts) {
        const allSorted: Array<{ idx: number; strength: number }> = core
          .map((strength, idx) => ({ idx, strength }))
          .sort((a, b) => b.strength - a.strength);
        for (const c of allSorted) {
          if (cuts.length >= targetCuts) break;
          if (cuts.includes(c.idx)) continue;
          if (canAdd(c.idx)) insertCut(c.idx);
        }
      }

      // 按切点升序顺序装箱
      const groups: any[][] = [];
      let cur: any[] = [];
      let cutPtr = 0;
      for (let i = 0; i < n; i++) {
        cur.push(chunks[i]);
        if (cutPtr < cuts.length && i === cuts[cutPtr]) {
          groups.push(cur);
          cur = [];
          cutPtr++;
        }
      }
      if (cur.length > 0) groups.push(cur);
      return groups;
    };

    /**
     * §3.2 定律二章节配额分摊（两阶段 Stage2 quota[k] 的唯一计算方式）：
     * quota[k] = ⌊N_total × T_k / Σ_j T_j⌋，权重为各章覆盖的解说类 chunk 时长占比。
     * Keep_ASR 原声槽位的预留已体现在 N_total 的 DR 三档折减中，此处不做二次扣减；
     * 内置除零 Guard：ΣT_j = 0（极端素材全片高能对白/空片段流）时回退均分垫片，
     * 在可行章节间等分 N_total（与"原声为主 · 解说垫片"产品语义一致，不静默产出空文案）；
     * 取整误差一律沉入末章（尾段 absorb），保证 Σ_k quota[k] ≡ N_total。
     * @param groups 实际章节数组
     * @param totalChars 两阶段全局字数预算 N_total（定律一口径 SSOT）
     * @returns 与 groups 等长的显式配额数组 quota[k]
     */
    const computeChapterQuotas = (groups: any[][], totalChars: number): number[] => {
      const durations = groups.map((g) => g.reduce((s: number, c: any) => s + c.durationSec, 0));
      const totalDur = durations.reduce((a: number, b: number) => a + b, 0);
      if (totalDur <= 0) {
        const even = Math.floor(totalChars / Math.max(1, groups.length));
        const evenQuotas = groups.map(() => even);
        evenQuotas[evenQuotas.length - 1] += totalChars - even * groups.length;
        return evenQuotas;
      }
      const quotas = durations.map((d: number) => Math.floor((totalChars * d) / totalDur));
      quotas[quotas.length - 1] += totalChars - quotas.reduce((a: number, b: number) => a + b, 0);
      return quotas;
    };

    const isTwoPhase = totalDurationSec > TWO_PHASE_TRIGGER_SEC;
    // 两阶段全局预算 N_total SSOT：用户设置目标解说时长时用目标预算（定律一），
    // 未设置时退化为容量估算 floor(T_total × v × DR × α)，与生成后总量校验基准同一表达式
    const phaseTotalBudgetChars = targetBudgetChars !== null
      ? targetBudgetChars
      : Math.floor(totalDurationSec * speechRate * densityFillRate * discountFactor);
    const chapterGroups = isTwoPhase ? splitIntoChapters(contextChunks) : [];
    const chapterQuotas = isTwoPhase ? computeChapterQuotas(chapterGroups, phaseTotalBudgetChars) : [];
    /** 每章首个 chunk 在 contextChunks 中的全局基址下标（供 Stage2 产物回锚时间轴/角色/视觉上下文） */
    const chapterBaseIndexes: number[] = [];
    {
      let cursor = 0;
      for (const g of chapterGroups) {
        chapterBaseIndexes.push(cursor);
        cursor += g.length;
      }
    }
    /** Stage1 回填的章节剧情元信息（标题/概要），缺失或大纲失败时用本地默认值 */
    let chapterMetaList: Array<{ title: string; summary: string } | null> = [];

    if (isTwoPhase) {
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成] 两阶段生成已启用（原片 ${totalDurationSec.toFixed(1)}s > ${TWO_PHASE_TRIGGER_SEC}s）：` +
        `${chapterGroups.length} 章 · 全局预算 ${phaseTotalBudgetChars} 字 · 配额 [${chapterQuotas.join(', ')}]`,
      );
    }

    // ========== 阶段A：剧情理解（剧情驱动解说的前置大纲） ==========
    // 🎬 用户核心诉求：解说应"贴合剧情主线 + 加合理解读"，而非"画面翻译"。
    // 严格口径（用户确认）：剧情必须由「画面 + 台词」推断得到、符合度须 > 95%。
    // 因此本阶段为「生成 → 代码侧接地校验 → LLM 符合度自检」的闭环：任一校验不通过即把违规明细
    // 回灌 prompt 重生成；连续 MAX_OUTLINE_ATTEMPTS 次仍不达标则整条流水线硬失败，
    // 绝不把「无源编造 / 低符合度」的大纲静默喂给阶段B（错就错，不降级、不兜底）。
    let plotOutline: any = null;
    /** 阶段A/B 共用的精简片段流（含 scene/keyProps/costume/weatherEnv），作为剧情接地的事实依据 */
    const outlineSourceJson = JSON.stringify(ScriptGenStrategy.slimContextChunks(contextChunks), null, 2);
    /** 本片实际 chunkId 全集（接地校验：keyTurns 的 chunkId 必须落在其中） */
    const validChunkIds = contextChunks.map((c: any) => String(c?.chunkId || '')).filter(Boolean);
    /** 已识别角色名集合（接地校验：characterMotives 不得出现列表外人名） */
    const validRoleNames = (input.roles || [])
      .filter((r: any) => r && r.name)
      .map((r: any) => String(r.name).trim())
      .filter(Boolean);
    const roleLineFor = (r: any): string =>
      `- ${r.name}${r.representative?.gender !== undefined ? (r.representative.gender === 1 || r.representative.gender === 'M' || r.representative.gender === 'male' ? '（男）' : '（女）') : ''}`;
    const roleLinesForOutline = (input.roles || [])
      .filter((r: any) => r && r.name)
      .map(roleLineFor)
      .join('\n');
    /** 👤 阶段B 系统提示的角色姓名清单：只收真实姓名，过滤步骤1 自动占位编号「角色_N」
     *  （占位名不是可念的人名，强制逐字沿用会让文案出现「角色_3」这种机器编号）。 */
    const canonicalRoleLines = (input.roles || [])
      .filter((r: any) => r && r.name && !/^角色_\d+$/.test(String(r.name).trim()))
      .map(roleLineFor)
      .join('\n');
    const outlineSystemPrompt = `你是一位顶级的影视剧情分析师。你的任务是从片段流中提炼完整剧情主线，供解说创作者撰写"贴合剧情"的解说文案。
你绝不描述画面细节（那是画面翻译，不是剧情理解），只提炼剧情逻辑：发生了什么、为什么、人物想要什么、转折在哪里。

【接地契约 · 最高优先级 —— 违反即判不合格】
1. 你的每一句剧情结论都必须能在「片段流的画面字段（keyAction/scene/keyProps/costume/weatherEnv/emotion/atmosphere）或原声台词（asrContext）」中找到依据，或由可见画面与台词自然推断而来；
2. 编造红线：严禁凭空新增片段流与【角色列表】中都不存在的人物、事件、道具、场景——这才是必须杜绝的"编造"。但人物的身份、职业、关系、动机、情绪、前因后果，只要能从画面或台词自然推出，就应当写明：这正是「剧情理解」的本职（呼应上方"为什么 / 人物想要什么"），不属于编造，不得回避、也不得用画面复述代替；
3. keyTurns 的 chunkId 必须取自片段流中真实出现的 chunkId，把每个转折锚定到具体片段；
4. characterMotives 的键只能使用【角色列表】中出现的人名，无角色时留空对象；
5. 画面与台词冲突时以画面为准；台词缺失时只依据画面推断，绝不编造台词；
6. 粒度保真（严禁"细节升级"）：台词/画面给到什么粒度就写到什么粒度。不得把模糊信息具体化——如台词只说"中奖/抽中"不得补成"银行抽奖"；台词只表现"向人求情"不得补出对方职务（刑警/医生）或"司法程序"；台词只说某人怀孕，不得改换怀孕主体、也不得补"私奔"等未出现情节。宁可表述笼统，也绝不把不确定信息具体化；
7. 角色命名：严格沿用【角色列表】给出的姓名；列表只给代称（如"角色_N"）或只给名未给姓时，可依台词音译补名，但同一角色全篇必须用同一姓名，且不得与台词中的姓名读音冲突。台词里出现同一角色的多个称呼/姓名（别名、昵称、音近名）时，只能择一作为主称，全篇（含后续章节与正文）统一沿用主称，严禁前半段用一个姓名、后半段改用另一个姓名。
8. 章节推进（防跨章重复）：各章 summary 必须写该章独有的新进展，章节之间按时间/因果递增；同一事件、同一道具的同一个「发现/揭示」、同一个情绪反应，全片只能作为一个转折写一次，严禁在相邻章节概要里换措辞重复描述同一拍。若上一章已写「发现被人用过的口红」，下一章就不得再把同一支口红当作新转折，只能写它带来的新后果或新证据。
9. 讲述计划（spine/beats）：spine 是「怎么讲」而不是「讲了什么」，其钩子/转折/收尾必须由片段流中真实发生的事件支撑，不得凭空造冲突；beats 必须按时间顺序覆盖全片 chunk，每一拍只承载一个信息点，同一事件只能占一拍，严禁把同一拍拆成多拍凑数。`;
    /** 阈值与重试上限（用户确认口径：剧情符合度 > 95%） */
    const FIDELITY_THRESHOLD = 0.95;
    const MAX_OUTLINE_ATTEMPTS = 3;
    /** 上一轮违规明细（接地/符合度），回灌下一轮 prompt 定向修正 */
    let judgeFeedback = '';
    let lastOutlineErr = '';

    /**
     * LLM-as-judge：审校阶段A 大纲对「画面 + 台词」的剧情符合度（0~1）。
     * 判定口径：区分「无源编造」与「合理推断」——只有凭空新增的人物/事件/道具/场景（片段流与
     * 角色列表中均不存在）、以及与画面/台词明确相悖的结论才扣分；由画面+台词可自然推出的身份、
     * 动机、前因后果属合理推断，不扣分（不能证伪即不扣分）。
     * ⚠️ 历史教训：旧口径「任何添加（含动机/道具等推断）逐条扣 0.05」与阈值 0.95（至多 1 条违规）
     *   相互对冲，导致 15 章长片几乎不可能达标（实测两份完全不同的大纲均精确停在 35.0%），
     *   闸门恒拦、名师出不了徒。新口径在「不放行编造」与「可达」之间取正。
     * 契约遵循 ILLMProvider：chat() 不抛异常，返回 { success, text?, error? }，须先查 success。
     */
    const judgeOutlineFidelity = async (
      candidate: any,
      sourceJson: string,
      roleLines: string,
    ): Promise<{ fidelity: number; violations: string[] }> => {
      const judgeSystem = `你是一位严谨的影视剧情审校员。你只审查【一个维度】：大纲是否包含「无源编造」（片段流与角色列表中都不存在的人物/事件/道具/场景，或与画面/台词明确相悖的结论）。除这一个维度外，任何其他理由都不得扣分——尤其不得因章节顺序、叙事详略、措辞风格、概括程度而扣分。你的职责是抓编造，不是苛责合理推断，也不是评判叙事组织方式。`;
      const judgeUser = `【唯一事实依据 · 画面描述 + 原声台词（片段流）】：
${sourceJson}

【已识别角色列表】：
${roleLines || '（未识别到角色）'}

【待审剧情大纲】：
${JSON.stringify(candidate, null, 2)}

请判定待审大纲的剧情符合度（0~1）。判分原则：不能证伪即不扣分——只有能明确指出「片段流与角色列表中都不存在」或「与画面/台词明确相悖」时，才计为扣分项。

【计入扣分 · 无源编造】（每处扣 0.05）
- 凭空新增的人物（片段流与角色列表中均无此人的任何出现/指代）；
- 凭空新增的关键事件或道具（画面与台词中均无依据，且非由可见情节自然推出）；
- 凭空新增的场景/地点（画面与台词中均无依据）；
- 与画面内容或原声台词明确相悖的结论（如画面为 A 却断言 B、台词说甲却断言乙）。

【不计扣分 · 合理推断（视为成立）】
- 由画面 + 台词可自然推出的身份、职业、关系、动机、情绪、前因后果；
- 对情节的概括、归纳与措辞润色（如把"几人争执"概括为"关系破裂"）；
- 时间/地点的合理归纳；对人物外观、称呼的概括（如"女子""男演员""明星"）；
- 外文（韩语等）人名的汉字音译与姓氏用字选择：同一读音常对应多个汉字（如 유→柳/刘/俞、양→梁/杨），模型无从查证时按音选用汉字属音译用字差异，**不计为编造**；
- 角色列表仅给代称（如"角色_N"）或仅给名未给姓时，大纲为已存在角色拟定姓名不扣分（该角色须确在片段流或角色列表中出现）。
⚠️ 上述两条的边界：若同一角色在同份大纲中被判为两个不同姓名，或所用姓名读音与台词明确冲突，仍属扣分项。
判断标准：在片段流中找不到"明确矛盾"、也找不到"凭空新增的实体"，即视为成立、不扣分。

【明确排除 · 不得据此扣分】
- spine / beats（叙事骨架与节拍分配）：属于讲述计划与叙事组织，不构成「剧情事实主张」，无论其划分、先后、措辞如何，一律不扣分；
- 章节（chapters）的数量、编号与先后顺序：章节划分与顺序由系统预先给定，作者无权调整，其时间顺序问题不在本次审查范围内，一律不扣分；
- 叙事的详略、措辞、概括程度、呈现风格，以及你认为"可以写得更精确/更完整"的任何地方；
- 情节取舍（大纲未提及片段流中的某些内容）不构成违规。
即：除上述「计入扣分」四条外，不得以任何其他理由扣分；无明确可指证的无源编造时，fidelity 应为 1.00。

严格输出 JSON（不要 Markdown 包裹，不要解释）：
{
  "deductions": [
    { "point": "违规结论（须指明对应哪个 chunkId / 台词）", "evidence": "片段流/台词中缺失或相悖的依据" }
  ]
}
判分规则（机械执行，禁止自由裁量）：
- 分数由系统按「1.00 - 0.05 × 扣分项条数」计算，你**不需要也不允许**输出 fidelity 数值；
- 扣分项为 0 条 ⇒ 分数为 1.00；禁止在 deductions 为空时用任何隐含理由压分；
- 只有上方「计入扣分」四条可写入 deductions。凡属于「不计扣分 · 合理推断」「明确排除 · 不得据此扣分」的核查项，
  一律**不得**写进 deductions——包括你写「不扣」「暂不扣」「视为成立」的任何条目。`;
      const resp = await adapter.chat(
        [
          { role: 'system', content: judgeSystem },
          { role: 'user', content: judgeUser },
        ],
        modelName,
        0.0, // 审校用 0 温，保证判分稳定可复现
        { max_tokens: 1500, response_format: { type: 'json_object' } },
      );
      if (!resp.success) throw new Error(`剧情符合度审校请求失败: ${resp.error || '未知错误'}`);
      if (!resp.text) throw new Error('剧情符合度审校响应为空（可能为推理模型分离输出或后端忙时空返回）');
      const parsedJudge = NetworkPipeline.strictParseJson(resp.text);
      // 🔧 判分权回收（2026-10-22 实测修复）：审校模型会出现「列了 20 条核查项、逐条都写不扣，
      //   却仍返回 fidelity=0.85」的自相矛盾输出（实测 3 次重试全部精确停在 85.0%，重试彻底空转）。
      //   根因是让模型同时负责「找证据」和「算分」两个动作，算分被自由裁量污染。
      //   现在改为：模型只输出扣分项列表，分数由代码按 1 - 0.05 × 条数 机械计算；
      //   并对条目文本做「不扣/不计」兜底过滤（模型仍可能把核查项塞进来）。
      const rawDeductions = Array.isArray((parsedJudge as any)?.deductions)
        ? (parsedJudge as any).deductions
        : null;
      if (rawDeductions) {
        const kept = rawDeductions
          .map((d: any) => ({
            point: String(d?.point ?? (typeof d === 'string' ? d : '')).trim(),
            evidence: String(d?.evidence ?? '').trim(),
          }))
          .filter((d: any) => d.point || d.evidence)
          .filter((d: any) => !/不扣|不予扣分|不计扣|不构成扣分|视为成立/.test(`${d.point}${d.evidence}`));
        const penalty = Math.min(1, kept.length * 0.05);
        return {
          fidelity: Math.max(0, Math.min(1, 1 - penalty)),
          violations: kept.map((d: any) => (d.evidence ? `${d.point}（依据：${d.evidence}）` : d.point)),
        };
      }
      // 兼容旧 schema（部分模型仍返回 fidelity/violations）：无 deductions 时沿用自评分。
      const fidelity = Number((parsedJudge as any)?.fidelity);
      if (!Number.isFinite(fidelity)) throw new Error('剧情符合度审校结果缺少 deductions/fidelity');
      const violations = Array.isArray((parsedJudge as any)?.violations)
        ? (parsedJudge as any).violations.map((v: any) => String(v ?? '').trim()).filter(Boolean)
        : [];
      return { fidelity: Math.max(0, Math.min(1, fidelity)), violations };
    };

    for (let attempt = 1; attempt <= MAX_OUTLINE_ATTEMPTS && !plotOutline; attempt++) {
      /** 🔧 诊断用：本轮原始响应文本缓存，供 catch 告警携带片段（chat 结果在 try 内声明，catch 作用域不可见） */
      let outlineRawText = '';
      try {
        onProgress(15, `正在理解剧情主线（阶段1/2 · 第 ${attempt}/${MAX_OUTLINE_ATTEMPTS} 次）...`);
        const outlineUserPrompt = `【角色列表】：
${roleLinesForOutline || '（未识别到角色，以片段流中的代称为准）'}
${storyLine ? `\n【全片剧情故事线】（步骤2视觉分析按时间顺序串联的画面动作脉络，供你理解全局剧情走向）：
${storyLine}` : ''}
${isTwoPhase ? `
【预划分章节结构】（系统已按时间轴将片段流划分为 ${chapterGroups.length} 个连续章节。你的 chapters 必须严格按此编号与 chunkId 范围对齐：第 N 章的 title/summary 只能描述「章节N」标注的 chunkId 区间内实际发生的事，严禁跨章重排、严禁把后章事件提前或前章事件推后。不得增删章节数）：
${chapterGroups.map((g: any[], i: number) => {
  const head = g[0];
  const tail = g[g.length - 1];
  const asrDigest = g.map((c: any) => c.asrContext || '').filter(Boolean).join(' ').slice(0, 120);
  // 🔧 章节错位修复（2026-10-08）：此前每章只给「台词摘要」，模型看不到该章画面，只能靠剧情想象填
  //   title/summary → 跨章错位（实测把「抵达上海」填进上一章）。补上该章画面摘要，让标题与 chunkId 区间一一锚定。
  const visualDigest = g
    .map((c: any) => [c?.keyAction, c?.scene, c?.keyProps].filter(Boolean).join('，'))
    .filter(Boolean)
    .join(' / ')
    .slice(0, 120);
  return `- 章节${i + 1}（chunk ${head?.chunkId} ~ ${tail?.chunkId}）：\n    画面：${visualDigest || '（无画面描述）'}\n    台词：${asrDigest || '（无台词段）'}`;
}).join('\n')}` : ''}
${judgeFeedback ? `\n【上一轮未通过校验 · 必须逐条修正（不得重复同类错误）】：
${judgeFeedback}\n` : ''}
【视频片段流（含时间轴 / 画面描述 / 原声台词）】：
${outlineSourceJson}

请严格输出 JSON（不要 Markdown 包裹，不要解释）：
{
  "logline": "一句话故事梗概（谁 + 想做什么 + 阻碍 + 结果）",
  "arc": ["开场钩子", "铺垫", "冲突升级", "高潮", "结局"],
  "characterMotives": { "角色名": "该角色的目标与动机（无角色则空对象）" },
  "keyTurns": [{ "chunkId": "片段流中的 chunkId", "turn": "剧情转折点描述" }],
  "hasClearEnding": true/false（本片剧情是否有明确结局：主角目标是否达成或彻底失败、核心冲突是否解决；开放式/留白/悬念结尾填 false）,
  "spine": {
    "hook": "开场钩子：第一段就要抛出的悬念/冲突（20字内，必须能在片段流中找到依据）",
    "setup": "铺垫：交代人物处境与目标（30字内）",
    "turn": "转折：最反直觉的一击（30字内）",
    "climax": "高潮：矛盾正面爆发（30字内，无明显高潮可留空字符串）",
    "openQuestion": "收尾未解问题：末段的落点，指向结局或悬念（30字内）"
  },
  "beats": [
    { "chunkId": "片段流中的 chunkId", "beat": "本拍要讲的信息点（只讲这一件事，20字内）", "emotion": "该拍情绪基调（如 悬疑/心疼/愤怒/释然）" }
    // ……按时间顺序覆盖全片，每拍对应一个或连续多个 chunk；同一事件只出现一拍，不得拆成多拍重复讲
  ]${isTwoPhase ? `,
  "chapters": [
    { "index": 1, "title": "本幕标题（10字内）", "summary": "本幕剧情概要（60字内：发生了什么+人物目标/转折）" }
    // ……逐章列出，chapters 数组长度必须等于 ${chapterGroups.length}，index 从 1 开始连续编号
  ]` : ''}
}`;
        const outlineResponse = await adapter.chat(
          [
            { role: 'system', content: outlineSystemPrompt },
            { role: 'user', content: outlineUserPrompt },
          ],
          modelName,
          0.3, // 大纲生成用低温，保证剧情归纳稳定
          // 🔧 防截断（2026-10-01 实测修复）：两阶段需额外输出 chapters 数组（15 章时 logline+arc+characterMotives+keyTurns+chapters 极易超 2500），
          //   实测 2500 会在 2159 字符处截断 JSON 致解析失败、白白烧掉一次重试；与同文件章节生成口径对齐取 8000。
          { max_tokens: 8000, response_format: { type: 'json_object' } },
        );
        outlineRawText = outlineResponse.text || '';
        // 🔧 修复：chat() 失败时不抛异常而是返回 {success:false,error}；必须先检查 success，
        // 否则 text=undefined 经 `|| ''` 后被误报为 "Unexpected end of JSON input"，真实错误（如 HTTP 503 模型加载中）被吞
        if (!outlineResponse.success) {
          throw new Error(`剧情理解请求失败: ${outlineResponse.error || '未知错误'}`);
        }
        if (!outlineRawText) {
          throw new Error('剧情理解响应 content 为空（可能为推理模型分离输出或后端忙时空返回）');
        }
        const parsedOutline = NetworkPipeline.strictParseJson(outlineRawText);

        // ① 代码侧接地校验：结构闭包（chunkId / 角色名 / 形态），拦截无源编造
        const grounding = verifyOutlineGrounding(
          parsedOutline,
          validChunkIds,
          validRoleNames,
          isTwoPhase ? chapterGroups.length : null,
        );
        if (!grounding.ok) {
          judgeFeedback = `【接地校验未通过】以下结论缺乏画面/台词依据或无源编造，必须逐条修正：\n${grounding.violations.map((v) => `- ${v}`).join('\n')}`;
          throw new Error(`接地校验未通过：${grounding.violations.join('；')}`);
        }

        // ② LLM 语义符合度自检：剧情 ↔ 画面 + 台词，阈值 95%
        const judgment = await judgeOutlineFidelity(parsedOutline, outlineSourceJson, roleLinesForOutline);
        if (judgment.fidelity < FIDELITY_THRESHOLD) {
          // 🩺 盲区补全（2026-10-01）：审校员的扣分明细此前完全不落日志，导致「35% 到底是真编造还是判分坏了」
          //   无法从日志坐实。此处把违规明细与事实源体量一并落盘，供离线复盘。
          AppLogger.warn(
            LOG_TAGS.AI_AGENT,
            `[文案生成] 剧情符合度扣分明细（第 ${attempt} 次 · ${(judgment.fidelity * 100).toFixed(1)}% · 事实源 ${contextChunks.length} chunk/${outlineSourceJson.length} 字符）：`
            + (judgment.violations.length ? `\n${judgment.violations.map((v, i) => `  ${i + 1}. ${v}`).join('\n')}` : '（审校未给出具体条目）'),
          );
          judgeFeedback = `【剧情符合度 ${(judgment.fidelity * 100).toFixed(1)}% < ${(FIDELITY_THRESHOLD * 100).toFixed(0)}%】以下结论与画面/台词不符，必须据实修正：\n${judgment.violations.map((v) => `- ${v}`).join('\n') || '- （审校未给出具体条目，请整体复核每个主张是否可在画面/台词中找到依据）'}`;
          throw new Error(`剧情符合度 ${(judgment.fidelity * 100).toFixed(1)}% 低于阈值 ${(FIDELITY_THRESHOLD * 100).toFixed(0)}%`);
        }

        // 双校验通过：落定大纲 + 回填章节元信息
        plotOutline = parsedOutline;
        AppLogger.info(LOG_TAGS.AI_AGENT, `[文案生成] 剧情理解完成（符合度 ${(judgment.fidelity * 100).toFixed(1)}%）：${parsedOutline.logline}`);
        // 🎬 叙事骨架落盘：spine + beats 是阶段B 的讲述依据，必须可观测（否则「先规划后写」是否生效无从验证）
        {
          const sp = parsedOutline.spine || {};
          const beatList: any[] = Array.isArray(parsedOutline.beats) ? parsedOutline.beats : [];
          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[文案生成] 叙事骨架：钩子=${String(sp.hook || '').slice(0, 40)}｜转折=${String(sp.turn || '').slice(0, 40)}｜`
            + `收尾=${String(sp.openQuestion || '').slice(0, 40)}｜节拍 ${beatList.length} 拍`
            + (beatList.length ? `：${beatList.slice(0, 8).map((b: any, i: number) => `${i + 1}.${String(b?.beat || '').slice(0, 16)}`).join(' / ')}${beatList.length > 8 ? ' …' : ''}` : ''),
          );
        }
        // 两阶段：从大纲产物中提取 chapters 回填章节元信息（标题/概要），供 Stage2 每章注入剧情定位提示
        if (isTwoPhase && Array.isArray(parsedOutline.chapters) && parsedOutline.chapters.length > 0) {
          chapterMetaList = chapterGroups.map((_g: any[], i: number) => {
            const meta = parsedOutline.chapters.find((c: any) => Number(c?.index) === i + 1) || parsedOutline.chapters[i];
            if (!meta) return null;
            return {
              title: String(meta.title || '').trim(),
              summary: String(meta.summary || '').trim(),
            };
          });
          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[文案生成] 章节大纲对齐完成：${chapterMetaList.filter(Boolean).length}/${chapterGroups.length} 章获得剧情概要`,
          );
          /** 🔬 章节错位验证日志（2026-10-09）：章节 title/summary 不落库、原日志只报数量，
           *  错位问题此前无从观测。逐章打印「章号 | chunkId 区间 | 标题」，一眼可核对标题与区间内画面是否一致。 */
          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[文案生成] 章节顺序自检（章节错位修复验证）：\n${chapterGroups
              .map((g: any[], i: number) => {
                const head = g[0];
                const tail = g[g.length - 1];
                const t = chapterMetaList[i]?.title || '（缺失）';
                return `  章节${i + 1} | chunk ${head?.chunkId} ~ ${tail?.chunkId} | ${t}`;
              })
              .join('\n')}`,
          );
        }
      } catch (e: any) {
        // 🔧 诊断增强：失败告警携带原始响应片段（前 200 字符），便于区分空响应/截断/脏数据三类根因
        const snippet = outlineRawText ? `｜响应片段: ${outlineRawText.substring(0, 200)}` : '';
        lastOutlineErr = `${e?.message || String(e)}${snippet}`;
        AppLogger.warn(LOG_TAGS.AI_AGENT, `[文案生成] 剧情理解未通过（第 ${attempt}/${MAX_OUTLINE_ATTEMPTS} 次）：${lastOutlineErr}`);
      }
    }
    if (!plotOutline) {
      throw new Error(`剧情理解失败：连续 ${MAX_OUTLINE_ATTEMPTS} 次未通过「接地校验 + 剧情符合度≥${(FIDELITY_THRESHOLD * 100).toFixed(0)}%」校验（末次：${lastOutlineErr}）。请更换模型或重试。`);
    }

    // ========== System Prompt 参数包 ==========
    // 抽取私有方法 buildSystemPrompt 统一组装：单阶段直接使用；两阶段按章 spread 覆盖
    // （targetSec/targetBudgetChars 置空屏蔽全局总量块，chapterQuotaWords 注入本章定律二配额）
    const promptBaseArgs = {
      plotOutline,
      styleName: input.scriptStyle || '爆款短视频',
      /** 🎭 风格包人格指令：由前端 step3 参数直传（缺省 undefined 时不注入，保持旧行为） */
      stylePack: input.stylePack,
      hookIntensity,
      /** 解说占比 < 100% 即留了原声空间，才允许 LLM 标记原声段落 */
      allowOriginalMark: narrationRatio < 1,
      /** 原声段落占比上限（prompt 约束口径；0~1），防止「过渡镜头一律留原声」把整片做成原声 */
      originalRatioMax: resolveOriginalRatioMax(),
      speechRate,
      densityFillRate,
      discountFactor,
      /** 单阶段=全片时长；两阶段逐章调用时传本章累计时长 */
      totalDurationSec,
      /** 当前生效目标时长（成片篇幅优先、legacy 兜底；两阶段逐章调用时由 spread 置 null 屏蔽全局总量块） */
      targetSec: effectiveTargetSec,
      targetBudgetChars,
      narrationRatio,
      rhythmMode: params.rhythmMode,
      /** 🎞️ 内容体裁（用户直选）：决定结构/结尾/事实边界/人名/原声引用策略 */
      contentKind: params.contentKind,
      /** 角色数量：影响本名预算（群像剧需要更多本名消歧） */
      roleCount: input.roles?.length ?? 0,
      emotionTone: params.emotionTone,
      narrativePerspective: params.narrativePerspective,
      /** 👤 真实角色姓名清单（空串 = 角色库无真实姓名/仅占位编号），注入角色命名一致性硬规则 */
      roleLines: canonicalRoleLines,
      /** 📝 用户创作描述：首页输入框原样带入，作为补充创作要求注入 System Prompt */
      creativeBrief: params.creativeBrief,
      /** 两阶段每章注入的本章配额字数；null 表示单阶段全局模式 */
      chapterQuotaWords: null as number | null,
      /** 🎬 结尾收束（2026-10-23 改为恒注入）：此前只在「单阶段 + 明确结局」时注入，导致开放式/悬念式
       * 结局完全没有收尾指令——末段停在氛围句上，观众反馈"戛然而止、看不懂"。现在按结局类型给出两种口径，
       * 两阶段同样注入（第五幕 actDirective 只定章节气质，收尾硬约束仍需逐条落到末段）。 */
      endingDirective: plotOutline?.hasClearEnding === true
        ? '本片剧情有明确结局。最后 1~2 段解说须完成结局收束：点破结局的因果/代价/主题升华，让观众看到"故事讲完了"的完整闭环；严禁以悬念留白、开放式收尾作结。'
        : '本片为开放式/悬念式结局。最后 1~2 段解说仍须完成叙事收束：回扣开场抛出的问题，给出本片的明确判断、代价或人性落点（例如"这个名字，成了她婚姻里一根拔不出的刺"），让观众知道"这一段讲完了"；允许余味留白，但严禁引入新人物/新悬念，严禁用纯氛围句戛然而止。',
    };
    const systemPrompt = this.buildSystemPrompt(promptBaseArgs);

    // ========== 用户 Prompt 组装与主调用：单阶段全量直出 / 两阶段逐章滑窗 ==========
    /** 角色 ID→名称映射与写作准则块（单阶段与两阶段每章复用） */
    const roleBlock = (() => {
      if (!input.roles || input.roles.length === 0) return '';
      const roleMapLines = input.roles
        .filter(r => r && r.name)
        .map(r => {
          const rep = r.representative || {};
          const attrs: string[] = [];
          if (rep.gender !== undefined) {
            const g = rep.gender;
            attrs.push(g === 1 || g === 'M' || g === 'male' ? '男' : '女');
          }
          if (rep.age) attrs.push(`${rep.age}岁`);
          const attrStr = attrs.length > 0 ? `（${attrs.join('，')}）` : '';
          return `- ${r.id} -> ${r.name}${attrStr}`;
        });
      if (roleMapLines.length === 0) return '';
      return `【全局已知角色列表】：
${roleMapLines.join('\n')}

【角色写作硬性准则】：
1. 当 chunk 的 anchoredCharacters 标明存在某角色 ID 时，文案必须使用对应的真实姓名或代词"他/她"。
2. 严禁凭空创造角色列表之外的人名。
3. 严禁使用"男子/女子/青年/中年人"等模糊代称。
4. 可在真实姓名与合乎情理的身份代词之间智能轮换，避免听觉疲劳。`;
    })();

    /**
     * 定律二兑现阀：章节产物超出配额 +20% 容差时本地截断回填（不静默放水）。
     * 原声段落不计入解说净字数；越界段按句末标点贪心截断保留最长完整句，
     * 其后分镜一律留白交还画面时间轴，防止单章击穿全局预算造成前松后紧。
     */
    const enforceChapterQuota = (
      shots: Array<{ shotId: string; text: string; duration: number; emotion?: string; visualIntent?: string; keepOriginalAudio?: boolean }>,
      quotaWords: number,
    ): typeof shots => {
      if (!(quotaWords > 0)) return shots;
      const upper = Math.ceil(quotaWords * QUOTA_TOLERANCE_RATIO);
      const narrLens = shots.map((s) => (s.keepOriginalAudio === true ? 0 : String(s.text || '').length));
      const total = narrLens.reduce((a, b) => a + b, 0);
      if (total <= upper) return shots;
      const kept: typeof shots = [];
      let acc = 0;
      for (let i = 0; i < shots.length; i++) {
        const s = shots[i];
        const len = narrLens[i];
        if (s.keepOriginalAudio !== true && len > upper - acc) {
          // 本段必然越界：句末标点贪心截断，取最长的不越界完整句前缀
          const budget = upper - acc;
          const txt = String(s.text || '');
          let cutAt = 0;
          for (let j = 0; j < txt.length; j++) {
            const ch = txt[j];
            if ('。！？!?…'.includes(ch)) {
              if (j + 1 <= budget) cutAt = j + 1;
              else break;
            }
          }
          if (cutAt > 0) {
            kept.push({ ...s, text: txt.slice(0, cutAt) });
            acc += cutAt;
            break; // 已尽力收满配额，收尾
          }
          // 🔧 保底修复（2026-10-09）：到此仍一字未留（首段即为超长的完整句 / 无句末标点）时，
          //    保留该段首个完整句（宁可轻微超发），避免整章解说被截空——实测曾出现整章截断至 0 字。
          //    仍严守"不产半句"红线：只取到句末标点为止；无任何标点时整段保留（其本身即完整段）。
          if (kept.length === 0) {
            let firstEnd = 0;
            for (let j = 0; j < txt.length; j++) {
              if ('。！？!?…'.includes(txt[j])) { firstEnd = j + 1; break; }
            }
            const keepTxt = firstEnd > 0 ? txt.slice(0, firstEnd) : txt;
            if (keepTxt.trim()) {
              kept.push({ ...s, text: keepTxt });
              acc += keepTxt.length;
              break;
            }
          }
          // 越界段无完整句可收、且已有保留内容：跳过该段，继续尝试后续段落。
          // 🔧 修复：旧版在此处硬切 txt.slice(0, budget) 制造"…传"/"…嗓"式无标点半句
          // （绕过上游 assert 直接落库），违反"错就错，不降级"——配额不足宁可留白，绝不产半句。
          continue;
        }
        kept.push(s);
        acc += len;
        if (acc >= upper) break;
      }
      AppLogger.warn(
        LOG_TAGS.AI_AGENT,
        `[文案生成] 章节配额兑现阀触发：实际 ${total} 字 > 配额上限 ${upper} 字（quota ${quotaWords}），已截断至 ${acc} 字、尾部 ${shots.length - kept.length} 个分镜留白`,
      );
      return kept;
    };

    /**
     * 定律二兑现阀（压缩重写版，2026-10-26 用户裁决）：
     * 章节超配额时优先让模型「整章压缩重写」——保留本章关键剧情/转折，删次要铺垫，
     * 而不是像 enforceChapterQuota 那样从章首保留到配额用完、把章内高潮整段砍掉
     * （实测：23min 源片 × 180s 目标时每章只留开头 1~2 句，15 章拼起来全是章节开头 ⇒ 碎片化）。
     *
     * 返回数组与入参**等长同序**（被压缩掉的镜头 text 置空），调用方按下标映射 shot→chunk 不会错位；
     * 首次产物不合规（半句 / 过度压缩 / 仍超上限）时把失败原因回填给模型重试一次；
     * 两次均不达标才回退 enforceChapterQuota 本地截断兜底，行为不劣化。
     */
    const compressChapterToQuota = async (
      shots: Array<{ shotId: string; text: string; duration: number; emotion?: string; visualIntent?: string; keepOriginalAudio?: boolean }>,
      quotaWords: number,
      chapterLabel: string,
    ): Promise<typeof shots> => {
      if (!(quotaWords > 0)) return shots;
      const upper = Math.ceil(quotaWords * QUOTA_TOLERANCE_RATIO);
      const narrShotIdx = shots
        .map((s, i) => ({ s, i }))
        .filter(({ s }) => s.keepOriginalAudio !== true && String(s.text || '').trim())
        .map(({ i }) => i);
      const total = narrShotIdx.reduce((acc, i) => acc + String(shots[i].text || '').length, 0);
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[章节配额核对] ${chapterLabel}：原始 ${total} 字 / 解说镜头 ${narrShotIdx.length} / 配额 ${quotaWords} / 上限 ${upper}`,
      );
      if (total <= upper) return shots;

      const payload = narrShotIdx.map((shotIdx, i) => ({
        idx: i,
        text: shots[shotIdx].text,
        durationSec: Number(shots[shotIdx].duration) || 0,
      }));
      const origLens = narrShotIdx.map((shotIdx) => String(shots[shotIdx].text || '').length);
      const systemPrompt = [
        '你是短视频解说主编，负责把「超出字数预算的一章解说」压缩重写。硬性要求：',
        `1. 只输出 JSON 对象 {"paragraphs":[{"idx":0,"text":"..."}]}；idx 为输入条目下标，必须原样返回、不增不删不换号；`,
        `2. 全部 text 的解说净字数合计必须 ≤ ${quotaWords} 字（绝对上限 ${upper} 字）；`,
        '3. 只能删减/改写输入中已有内容，严禁编造新剧情、新人物或新事实；',
        '4. 优先保留本章最关键剧情/冲突/转折/情绪落点，删掉重复铺垫、次要过渡与画面直述；次要镜头可整条留空（text=""）；',
        '5. 每个非空 text 必须是完整句（以。！？…收尾），严禁半句；可合并原句信息，但不得跨镜头续写；',
        '6. 允许精简，但单句不得短于 8 字（原文本身更短时保持原样），严禁压缩成「酒吧遇渣男。」这类电报体。',
      ].join('\n');

      // 最多两次：首次失败后把失败原因回填给模型，要求更激进地删减（2026-10-27 实测小配额章首次
      // 常只压到 27 字、仍超 21 上限，而它其实还能再删一半）
      let lastFailure = '';
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const retryHint = attempt === 1
            ? ''
            : `\n⚠️ 上一次压缩未达标：${lastFailure}。这次必须更激进：只保留本章最关键的一句或两句，其余全部留空，确保合计 ≤ ${quotaWords} 字。`;
          const resp = await adapter.chat(
            [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: `本章配额 ${quotaWords} 字（上限 ${upper} 字），当前 ${total} 字，需压缩至配额内。${retryHint}\n待压缩条目：\n${JSON.stringify(payload, null, 2)}`,
              },
            ],
            modelName,
            temperature,
            { max_tokens: 4000, response_format: { type: 'json_object' } },
          );
          if (!resp.success || !resp.text) throw new Error(resp.error || '压缩响应为空');
          const parsed = NetworkPipeline.strictParseJson(resp.text);
          const list: any[] = Array.isArray(parsed)
            ? parsed
            : [parsed?.paragraphs, parsed?.results, parsed?.items, parsed?.data]
              .find((v) => Array.isArray(v)) || [];
          if (list.length === 0) throw new Error('压缩响应解析不出条目');

          const textByIdx = new Map<number, string>();
          for (const r of list) {
            const idx = Number(r?.idx ?? r?.i ?? r?.index);
            const text = String(r?.text ?? '').trim();
            if (Number.isInteger(idx) && idx >= 0 && idx < narrShotIdx.length) textByIdx.set(idx, text);
          }
          if (textByIdx.size === 0) throw new Error('压缩响应无有效 idx');

          const compressed = shots.slice();
          narrShotIdx.forEach((shotIdx, i) => {
            compressed[shotIdx] = { ...shots[shotIdx], text: textByIdx.get(i) ?? '' };
          });

          // 合规校验（任一不过即进入重试，重试仍不过才回退截断兜底）：
          // ① 非空必须是完整句；② 单句不得短于 min(8, 原文长度) 防过度压缩；
          // ③ 总量必须落进上限；④ 整章不得压得过空（< 配额 50%），避免「27 字 → 7 字」式塌缩。
          let compressedTotal = 0;
          for (let i = 0; i < narrShotIdx.length; i++) {
            const t = String(compressed[narrShotIdx[i]].text || '').trim();
            if (!t) continue;
            if (!isSentenceFinished(t)) {
              throw new Error(`压缩产物非完整句：「${t.slice(0, 20)}」`);
            }
            const minLen = Math.min(8, origLens[i]);
            if (t.length < minLen) {
              throw new Error(`压缩过度（${t.length} 字 < 下限 ${minLen}）：「${t.slice(0, 20)}」`);
            }
            compressedTotal += t.length;
          }
          if (compressedTotal > upper) throw new Error(`压缩后仍超上限：${compressedTotal} > ${upper}`);
          const floor = Math.ceil(quotaWords * 0.5);
          if (compressedTotal > 0 && compressedTotal < floor) {
            throw new Error(`压缩过度：整章仅剩 ${compressedTotal} 字 < 下限 ${floor} 字`);
          }

          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[文案生成] 章节压缩重写${attempt > 1 ? '（重试成功）' : ''}（${chapterLabel}）：${total} 字 → ${compressedTotal} 字（配额 ${quotaWords}，上限 ${upper}）`,
          );
          return compressed;
        } catch (e: any) {
          lastFailure = e?.message || String(e);
          if (attempt === 1) {
            AppLogger.warn(
              LOG_TAGS.AI_AGENT,
              `[文案生成] 章节压缩首次未达标（${chapterLabel}）：${lastFailure}，带反馈重试一次`,
            );
          }
        }
      }
      AppLogger.warn(
        LOG_TAGS.AI_AGENT,
        `[文案生成] 章节压缩重写两次均失败（${chapterLabel}）：${lastFailure}，回退本地截断兜底`,
      );
      return enforceChapterQuota(shots, quotaWords);
    };

    /**
     * 清洗并规范化文案中的 [pause] 控制标签：
     * 1. 将完整合法标签统一为 [pause: Nms]（如 [pause: 400ms] / [pause:400] / [pause: 400 ms]）
     * 2. 剔除未闭合/残缺的标签（如 "[pause: 4"、" [pause:"、" [pause: 300"），避免残标流入 TTS 链路
     */
    const sanitizePauseTags = (text: string): string => {
      if (!text || typeof text !== 'string') return '';
      return text
        // 一次遍历处理 pause 标签：匹配 [pause: ...]（含闭合 ] 或到串尾的残缺片段）
        //  - 完整合法（含数字且闭合）→ 统一规范为 [pause: Nms]
        //  - 残缺/非法（无数字 / 未闭合，如 "[pause: 4"、"[pause:"）→ 剔除
        .replace(/\[pause:[^\]]*\]?/gi, (m) => {
          const norm = /^\[pause:\s*(\d+)\s*(?:ms)?\]$/i.exec(m.trim());
          return norm ? ` [pause: ${norm[1]}ms] ` : '';
        })
        // 收拢可能产生的连续多余空格
        .replace(/\s+/g, ' ')
        .trim();
    };

    /**
     * 相邻草稿迭代消歧：拦截"模型对同一节拍反复打磨写出的多个草稿版本"，仅保留最终演化版本。
     * 两类草稿都会被清除：
     * 1. 严格前缀递增展开：A"牌匾藏进了箱底，可" → B"牌匾藏进了箱底，可崔哥的心里，"
     * 2. 同义改写迭代：A"崔哥刚歇下，就被叫去" → B"崔哥刚歇下，就被人拽" → C"崔哥刚歇下，就被人拽住，耳边传来怒骂。"
     *    （旧版只按"去标点骨架 + startsWith 且更长"的严格前缀判定，漏掉"叫去→人拽"式同义改写草稿，
     *      导致"崔哥刚歇下"连出三句的重复文案落库）
     * 判定口径：当前句未完结（不以句号/叹号/问号收尾）且与下一句清洗文本的最长公共前缀
     * 达到 min(max(4, ⌊minLen×50%⌋)) 即视为草稿迭代——未完结句本就无法通过下游质量校验，
     * 删除草稿只可能变好；已完结句无论共享多长前缀都保留，绝不误删正常叙事承接。
     */
    const deduplicatePrefixIterations = <T extends { text?: string }>(
      shots: T[],
    ): T[] => {
      if (!Array.isArray(shots) || shots.length <= 1) return shots;
      const result: typeof shots = [];
      const clean = (s: string) => s.replace(/[，。！？、；：\s\[\]:0-9ms]/g, '');
      /** 最长公共前缀长度：逐字符比较，中文按码点相等判定即可 */
      const lcpLen = (a: string, b: string): number => {
        let i = 0;
        const m = Math.min(a.length, b.length);
        while (i < m && a[i] === b[i]) i++;
        return i;
      };
      for (let i = 0; i < shots.length; i++) {
        const cur = (shots[i]?.text || '').trim();
        const next = (shots[i + 1]?.text || '').trim();
        if (!cur) continue; // 空文本占位段由下游保留语义，此处剔除
        // 已完结句永不删除：即便被下一句继续展开也保留，防误删正常叙事承接
        if (isSentenceFinished(cur)) {
          result.push(shots[i]);
          continue;
        }
        const cleanCur = clean(cur);
        const cleanNext = clean(next);
        const minLen = Math.min(cleanCur.length, cleanNext.length);
        if (minLen <= 0) {
          result.push(shots[i]);
          continue;
        }
        const common = lcpLen(cleanCur, cleanNext);
        // 未完结 + 与下一句共享足够长的公共前缀 → 当前句是下一句的草稿迭代，跳过（由更完整的下一句承接）
        const isDraft = common >= Math.max(4, Math.floor(minLen * 0.5));
        if (isDraft) continue;
        result.push(shots[i]);
      }
      return result;
    };

    /**
     * 入库前统一规整（在 assertChapterQuality 之前挂载）：
     * 先剔除递增前缀草稿（让 assert 只对"最终保留版本"把关完结性），再清洗残缺 pause 标签。
     */
    const normalizeRawShots = <T extends { text?: string; content?: string }>(shots: T[]): T[] => {
      if (!Array.isArray(shots)) return shots;
      return deduplicatePrefixIterations(shots).map((s) => ({
        ...s,
        // 🧹 标签清洗（2026-10-27 实测泄漏）：模型偶发把内部情绪标记写进正文
        // （如「[tone: shocked]她掏钱想结账走人，…」），会原样流进 TTS/字幕。
        // 只清 tone/emotion/mood/情绪/语气 类标记，[pause: Nms] 等合法控制标签保留。
        text: sanitizePauseTags(s.text || s.content || '')
          .replace(/\[(?:tone|emotion|mood|情绪|语气)\s*[:=：][^\]]*\]/gi, '')
          .trim(),
      }));
    };

    /**
     * 章节产物质量校验（fail-fast，符合"错就错，不降级"原则）：
     * 拦截 LLM 碎片化输出——半截句（以未完结标点收尾 / 过短且无完结标点）与完全重复句。
     * 命中即抛错，由 Stage2 内联重试兜底重生成；连续两次仍碎片则整章硬抛错暴露给用户，
     * 绝不将碎片化解说静默落库（历史根因：文案开头大量"传承未断，可崔国明的脚步，却"式
     * 半截句 + "这句话，像一盆冷水"式复读直接落库，UI 只能看到碎文案而非报错）。
     *
     * 跨章重复（2026-09-28 根因修复）：两阶段滑窗逐章生成时，本函数原本每次调用都新建
     * `seen` ⇒ 只查"章内重复"，抓不到"上一章末句被下一章逐字抄写"的跨章重复（实测
     * seg_9==seg_10==seg_11、seg_6==seg_7_sub_1 直接落库）。现由调用方跨章传入同一 `seen`，
     * 使跨章逐字重复与章内重复同判、同抛错（走内联重试重生成，不静默落库）。
     * @param shots 本章/本批 LLM 原始分镜数组
     * @param seenAcrossChapters 跨章共享的已见文本集合（缺省新建 ⇒ 单阶段/单批行为不变）
     */
    const assertChapterQuality = (
      shots: Array<{ shotId?: string; text?: string; keepOriginalAudio?: boolean }>,
      seenAcrossChapters: Set<string> = new Set<string>(),
    ): void => {
      // 完结标点单一真源（含中文省略号「…」/ 连续英文点「...」这类合法悬置收尾）
      /** 章内 + 章间共用同一已见集合（见上注）；调用方跨章传入即覆盖跨章重复 */
      const seen = seenAcrossChapters;
      for (const shot of shots) {
        // 原声段为 ASR 台词原文，允许口语化半句，不参与碎片判定
        if (shot.keepOriginalAudio === true) continue;
        const t = String(shot.text || '').replace(/\s+/g, '');
        if (!t) continue; // 空文本占位段由下游保留，不判碎片
        // 硬性完结：解说段必须以句号/叹号/问号/省略号收尾。
        // 用户反馈的悬空半句多以汉字悬空（"传承未断，可崔国明的脚步，却"以"却"收尾、
        // "这句话，像一盆冷水，浇在"以"在"收尾），旧版只查"以未完结标点收尾"会漏掉这些
        // 以汉字结尾的句子，故直接要求完结标点，命中即抛错走内联重试，绝不静默落库。
        if (!isSentenceFinished(t)) {
          // 报错同时给头/尾，便于一眼看出是"悬空半句"还是"标点口径误判"（旧版只截头 24 字看不到结尾）
          throw new Error(
            `碎片化半截句（未以句号/叹号/问号/省略号收尾）: "${t.slice(0, 16)}…${t.slice(-12)}"`,
          );
        }
        if (seen.has(t)) {
          throw new Error(`完全重复句（含跨章逐字重复）: "${t.slice(0, 24)}..."`);
        }
        seen.add(t);
      }
    };

    /** 主产物容器：rawShots 为各章/全量分镜顺次拼接的中间形态 */
    let rawShots: Array<{ shotId: string; text: string; duration: number; emotion?: string; visualIntent?: string; keepOriginalAudio?: boolean; isAbstractNarration?: boolean; isFlashback?: boolean }> = [];
    /** 每个 shot 对应 contextChunks 的全局下标（单阶段恒等；两阶段=本章基址+段内序号钳制） */
    const chunkIndexByShot: number[] = [];

    if (!isTwoPhase) {
      // —— 单阶段：全量直出；注入阶段A 的叙事骨架与节拍表（先规划后写） ——
      const storyPlanBlock = buildStoryPlanBlock(plotOutline);
      const userPrompt =
        (storyPlanBlock ? `${storyPlanBlock}\n\n` : '') +
        `【多模态上下文片段流（ContextChunk）】：` +
        '\n\n' +
        `${JSON.stringify(ScriptGenStrategy.slimContextChunks(contextChunks, plotOutline?.keyTurns), null, 2)}` +
        (roleBlock ? '\n\n' + roleBlock : '') +
        `\n\n【附加指令】：${input.customPrompt || '自由发挥'}` +
        '\n\n请直接输出 JSON 数组：';

      onProgress(20, `正在呼叫 [${modelName}] 引擎进行创造性脑暴...`);
      const response = await adapter.chat([
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ], modelName, temperature, { response_format: { type: 'json_object' } });

      // 🔧 修复：chat() 失败时不抛异常而是返回 {success:false,error}；先检查 success，
      // 避免请求失败被伪装成"脏数据"误报，真实错误（如 HTTP 状态/服务端详情）得以透传
      if (!response.success) {
        throw new Error(`主生成请求失败: ${response.error || '未知错误'}`);
      }
      if (!response.text) {
        throw new Error('主生成响应 content 为空（可能为推理模型分离输出或后端忙时空返回）');
      }

      try {
        rawShots = NetworkPipeline.strictParseJson(response.text);
        if (!Array.isArray(rawShots)) {
          throw new Error('大模型未返回预期的数组格式');
        }
        // 入库前规整：先剔除递增前缀草稿（让下方 assert 只对最终保留版本把关完结性），再清洗残缺 pause 标签
        rawShots = normalizeRawShots(rawShots);
      } catch (e) {
        AppLogger.error('ScriptGenStrategy', 'Failed to parse JSON from LLM', { error: String(e) });
        throw new Error(`剧本解析失败，大模型输出了脏数据: ${response.text.substring(0, 50)}...`);
      }
      // 碎片化质量校验独立于 JSON 解析执行：命中半截句/重复句直接透传校验错误（保留根因），
      // 不被上面的"剧本解析失败"重包装掩盖，便于上层识别是"格式脏"还是"内容碎片"后针对性处理
      assertChapterQuality(rawShots);
      for (let i = 0; i < rawShots.length; i++) chunkIndexByShot.push(i);
      /** 单阶段兼容（评审回填 §5.2）：无逐章循环，全量直出后一次性推送全部段落供前端渲染；
       *  进度锚定阶段2 终点 85（而非 100），避免与后续反序列化 90 的进度倒退；
       *  streamMeta 标记为单章完成（§五 5.3-C 当前章进度显示用） */
      onProgress(85, '解说文案生成完成', {
        /** 🔧 流式主键修复（2026-10-09）：此前直推 LLM 原始对象（无 id），前端 breakLongParagraphs
         *  对空 id 回落 `para_${idx}`，逐章追加时 idx 每章从 0 重起 → 跨批撞号 → React 重复 key。
         *  流式推送处即赋唯一主键（与最终 seg_{idx} 同源），前端零改动即可去重。 */
        partialParagraphs: rawShots.map((p: any, i: number) => ({ ...p, id: p.id || `seg_${i}` })),
        streamMeta: { chapterIndex: 1, totalChapters: 1 },
      });
    } else {
      // —— 两阶段滑窗：逐章 Stage2 请求 + 内联重试一次 + ±20% 配额兑现 ——
      /** 黄金3秒高光素材（Step2）：从后半程高潮区章节概要提取冲突，作为第 1 章开篇的逆向反差钩子素材。
       * 数据源唯一取 chapterMetaList（Stage1 产物），禁止 LLM 凭空编造高光，契合"错就错不造假"。
       * 不用硬编码幕索引（actIdx===2||3）：小 K 时幕索引会漂移/取空，改用归一化进度百分比切片（全剧约 45%~85% 为第三/四幕高潮区，与 actIndexForChapter 同用 kk/K 作除数保持一致），
       * 极端筛空时兜底取倒数第 2~3 章概要（仍属后半程，非虚构），保证首章必有高光素材可反推。 */
      const climaxMaterial = (() => {
        const parts: string[] = [];
        for (let kk = 0; kk < chapterGroups.length; kk++) {
          const ratio = chapterGroups.length > 0 ? kk / chapterGroups.length : 0;
          if (ratio >= 0.45 && ratio <= 0.85) {
            const m = chapterMetaList[kk];
            const t = m?.title || '';
            const s = m?.summary || '';
            if (t || s) parts.push(`${t}${s ? `：${s}` : ''}`);
          }
        }
        // 兜底：极端小章数致归一化区间全空时，取末尾倒数第 2~3 章（高潮区，非编造）
        if (parts.length === 0) {
          for (let kk = Math.max(1, chapterGroups.length - 3); kk < chapterGroups.length - 1; kk++) {
            const m = chapterMetaList[kk];
            const t = m?.title || '';
            const s = m?.summary || '';
            if (t || s) parts.push(`${t}${s ? `：${s}` : ''}`);
          }
        }
        return parts.join('\n').slice(0, 300);
      })();
      /** 跨章已见文本（归一化）：两阶段逐章共享，挡住「上一章末句被下一章逐字抄写」的跨章重复。
       *  单阶段路径不传入（整批一次校验），行为不变。 */
      let seenAcrossChapters = new Set<string>();
      /** 最近几章最终定稿文案（按章分桶，压缩/截断后），供下一章 prompt 做「已写文案」查重回引；
       *  通用防线：挡住「同一情节/道具发现换措辞再讲一遍」这类跨章语义重复（逐字重复另由 seenAcrossChapters 拦）。
       *  只保留最近 WRITTEN_RECAP_CHAPTER_WINDOW 章，窗口外的旧章不再回引（避免 prompt 无限膨胀）。 */
      const writtenRecapChapters: Array<Array<{ text?: string; keepOriginalAudio?: boolean }>> = [];
      for (let k = 0; k < chapterGroups.length; k++) {
        const group: any[] = chapterGroups[k];
        const baseIndex = chapterBaseIndexes[k];
        const quotaWords = chapterQuotas[k];
        const meta = chapterMetaList[k];
        /** 本章累计时长：喂给 System Prompt 作"总时长行"的本章口径 */
        const chapterTotalSec = group.reduce((s: number, c: any) => s + c.durationSec, 0);

        /** 🎭 五幕戏剧任务（Step1）：按 k/K 归一化进度归入五幕，注入本章 System Prompt */
        const actIdx = actIndexForChapter(k, chapterGroups.length);
        const actDef = ACT_DEFS[actIdx];
        let actDirective = `【${actDef.label}】${actDef.directive}`;
        // Step2 黄金3秒高光反推：仅首章（第一幕）注入后期高潮素材，把结局反拍成开局
        if (k === 0 && climaxMaterial) {
          actDirective += `\n\n【本剧高光素材 · 用于黄金3秒逆向反推】：\n${climaxMaterial}\n—— 第一幕开篇的悬念/反差钩子必须从上述后期高光中取材（把结局反拍成开局），严禁凭空编造高光、严禁平铺直叙报幕。`;
        }

        const systemPromptK = this.buildSystemPrompt({
          ...promptBaseArgs,
          targetSec: null,
          targetBudgetChars: null,
          totalDurationSec: chapterTotalSec,
          chapterQuotaWords: quotaWords,
          actDirective,
        });

        const parts: string[] = [
          `【本章定位】：第 ${k + 1}/${chapterGroups.length} 章${meta?.title ? `「${meta.title}」` : ''}${meta?.summary ? `。剧情概要：${meta.summary}` : ''}`,
        ];
        if (k > 0) {
          /** 🔧 根因修复（文案重复）：旧版此处回引上一章末句**原文**（「上一章最后一句为「…X」」），
           *  叠加"本章配额小到只剩 1 句话"（实测配额 13~25 字），模型最省力的做法就是把被引用的 X
           *  原样抄成本章首段 ⇒ 同句跨章连出 2~3 遍（实测 seg_9==seg_10==seg_11、seg_6==seg_7_sub_1）。
           *  改为只给上一章「剧情概要」（不回引任何原句）并明令禁止逐字复用；跨章硬校验兜底见
           *  assertChapterQuality 的 seenAcrossChapters（命中即以"完全重复句"抛错走内联重试重生成）。 */
          const prevMeta = chapterMetaList[k - 1];
          const prevBrief = [prevMeta?.title, prevMeta?.summary]
            .filter(Boolean)
            .join('：')
            .slice(0, 200);
          parts.push(
            `【上一章剧情进度】：${prevBrief || '（上一章概要缺失，请据本章 ContextChunk 自洽推进）'}\n`
            + '本章第一段须自然承接上一章的剧情与语气，但【严禁逐字复用上一章的任何句子或其片段】，'
            + '也不得复述上一章已讲过的信息——本章只推进新信息；若语义确有承接，必须换用全新措辞重写。',
          );
          /** 跨章语义重复防线（2026-11-03 扩展窗口）：把最近 2~3 章**实际产出文案**回引给模型查重。
           *  只给"剧情进度概要"挡不住换措辞复述（实测同一支口红的"发现→震惊"在相邻两章各写一遍，
           *  另一处隔约 2 章又写一遍，只回引上一章恰好落在窗口外）；给真实文案后，模型能识别
           *  「这个情节/道具已经讲过」。逐字抄写由 assertChapterQuality 兜底。 */
          const recap = formatWrittenRecap(
            writtenRecapChapters.slice(-WRITTEN_RECAP_CHAPTER_WINDOW).flat(),
            WRITTEN_RECAP_MAX_CHARS,
          );
          const recapBlock = buildWrittenRecapBlock(recap);
          if (recapBlock) parts.push(recapBlock);
        }
        const chapterStoryPlan = buildStoryPlanBlock(plotOutline, group.map((c: any) => String(c?.chunkId || '')));
        if (chapterStoryPlan) parts.push(chapterStoryPlan);
        parts.push(`【多模态上下文片段流（ContextChunk）——仅限本章 chunk ${group[0]?.chunkId ?? ''} ~ ${group[group.length - 1]?.chunkId ?? ''}】：\n\n${JSON.stringify(ScriptGenStrategy.slimContextChunks(group, plotOutline?.keyTurns), null, 2)}`);
        if (roleBlock) parts.push(roleBlock);
        parts.push(`【附加指令】：${input.customPrompt || '自由发挥'}\n\n请直接输出 JSON 数组：`);
        /** 段间以双换行拼合 */
        const userPromptK = parts.join('\n\n');

        const messagesK = [
          { role: 'system', content: systemPromptK },
          { role: 'user', content: userPromptK },
        ];

        /** 本章原始分镜数组；连续两次解析失败则带章号硬抛（错就错，不降级） */
        let chapterRaw: Array<{ shotId: string; text: string; duration: number; emotion?: string; visualIntent?: string; keepOriginalAudio?: boolean; isAbstractNarration?: boolean; isFlashback?: boolean }> | null = null;
        let lastErr = '';
        for (let attempt = 1; attempt <= 2 && !chapterRaw; attempt++) {
          try {
            /** 第二次尝试带上次失败原因作反馈：原实现两次发完全相同 prompt，
             *  模型若稳定产出同一种脏数据（如固定用省略号/引号收尾），重试必然再失败；带反馈可打破这一循环。 */
            const messagesAttempt = attempt === 2 && lastErr
              ? [
                  ...messagesK,
                  {
                    role: 'user',
                    content: `上一版被判为脏数据（${lastErr}）。本次必须修正：每个解说段落都以句号/叹号/问号（或省略号）完整收尾，`
                      + '不得出现半截句，也不得与上一章或本章前文有完全重复/换措辞复述。',
                  },
                ]
              : messagesK;
            const resp = await adapter.chat(messagesAttempt, modelName, temperature, { max_tokens: 8000, response_format: { type: 'json_object' } });
            // 🔧 防截断：3000 在配额大的章节会被 LLM 输出耗尽，JSON 数组被硬截断，
            // 报 "LLM JSON contract damaged: Expected ',' or ']' after array element ... position 6475"，
            // 提到 6000 覆盖 8000~12000 字符；但末章（如 18/18）配额最大、shot 最多，
            // 单批输出仍会在 ~13533 字符处被 6000 tokens 榨干，故进一步提到 8000
            // （≈18000 字符，接近 DeepSeek 等通用 OpenAI 兼容模型 8192 上限；thinking 已禁用不额外占预算）。
            // ⚠️ 若某章单批仍超模型单次输出上限，报错会继续暴露而非静默降级，此时需对超长章做章内拆分。
            // 🔧 修复：chat() 失败不抛异常而是返回 {success:false,error}；先检查 success，
            // 避免"请求失败"被伪装成 "Unexpected end of JSON input"，真实错误经 lastErr 累积进最终硬抛信息
            if (!resp.success) throw new Error(`请求失败: ${resp.error || '未知错误'}`);
            if (!resp.text) throw new Error('响应 content 为空（可能为推理模型分离输出或后端忙时空返回）');
            const parsedChapter = NetworkPipeline.strictParseJson(resp.text);
            if (!Array.isArray(parsedChapter)) throw new Error('非数组输出');
            // 入库前规整：先剔除递增前缀草稿（让下方 assert 只对最终保留版本把关完结性），再清洗残缺 pause 标签
            const normalizedChapter = normalizeRawShots(parsedChapter);
            // 碎片化质量校验：半截句/重复句命中即抛错，走内联重试（最多 2 次），
            // 杜绝"传承未断，可崔国明的脚步，却"式半截句直接落库
            // 跨章校验：先在副本上试算，通过后才把本章文本并入全局已见集合——
            // 被丢弃的失败尝试不污染全局集合，避免误伤重试产物。
            const attemptSeen = new Set(seenAcrossChapters);
            assertChapterQuality(normalizedChapter, attemptSeen);
            chapterRaw = normalizedChapter;
            seenAcrossChapters = attemptSeen;
          } catch (e: any) {
            lastErr = e?.message || String(e);
            AppLogger.warn(LOG_TAGS.AI_AGENT, `[文案生成] 第 ${k + 1} 章 Stage2 请求返回异常（第 ${attempt}/2 次）：${lastErr}`);
          }
        }
        if (!chapterRaw) {
          throw new Error(`两阶段生成失败：第 ${k + 1}/${chapterGroups.length} 章连续两次返回脏数据（${lastErr}）。请更换模型或重试。`);
        }

        /** 本章生成进度 + 章粒度流式推送（§五 5.2）：
         *  第一卡从 20 起可见推进，按章数均匀分配到 85；每章通过质量校验后，
         *  把该章完整段落放入第三参 partialParagraphs 驱动前端增量渲染（不做字符级打字机）；
         *  streamMeta 携带当前章序号/总章数（§五 5.3-C 前端"正在推演第k/N章"进度显示） */
        const N = chapterGroups.length;
        onProgress(
          Math.min(85, 20 + Math.floor(((k + 1) / N) * 65)),
          `正在撰写第 ${k + 1}/${chapterGroups.length} 章「${meta?.title || `章节${k + 1}`}」解说文案...`,
          {
            /** 🔧 流式主键修复：章内位置 i 逐章从 0 重起，必须叠加章号 k 才能跨章唯一 */
            partialParagraphs: chapterRaw.map((p: any, i: number) => ({ ...p, id: p.id || `seg_${k}_${i}` })),
            streamMeta: { chapterIndex: k + 1, totalChapters: N },
          },
        );

        /** ±20% 兑现（压缩优先）：超配额先整章压缩重写（保住章内高潮），失败才回退本地截断；
         *  返回等长同序数组，shot→chunk 映射仍按下标即可正确（钳制到本章末位） */
        let enforced = await compressChapterToQuota(
          chapterRaw,
          quotaWords,
          `第 ${k + 1}/${chapterGroups.length} 章`,
        );
        /** 🛡️ 硬保险（2026-10-27）：压缩/截断链路任一环漏网时，最终产物仍不得越章上限。
         *  实测第 14 章曾整体绕过兑现阀（无压缩/截断日志），导致全片 790 字（+42%，越过 ±20% 容差）。 */
        const enforcedUpper = Math.ceil(quotaWords * QUOTA_TOLERANCE_RATIO);
        const enforcedChars = enforced.reduce(
          (acc, s) => acc + (s.keepOriginalAudio === true ? 0 : String(s.text || '').length),
          0,
        );
        if (enforcedChars > enforcedUpper) {
          AppLogger.warn(
            LOG_TAGS.AI_AGENT,
            `[章节配额核对] 第 ${k + 1}/${chapterGroups.length} 章最终 ${enforcedChars} 字 > 上限 ${enforcedUpper}，强制本地截断兜底`,
          );
          enforced = enforceChapterQuota(enforced, quotaWords);
        }
        /** 跨章语义重复防线：记录本章**最终定稿**文案（压缩/截断后），供后续章节 prompt 查重回引 */
        writtenRecapChapters.push(
          enforced.map((s) => ({ text: String(s.text ?? ''), keepOriginalAudio: s.keepOriginalAudio === true })),
        );
        if (writtenRecapChapters.length > WRITTEN_RECAP_CHAPTER_WINDOW) {
          writtenRecapChapters.splice(0, writtenRecapChapters.length - WRITTEN_RECAP_CHAPTER_WINDOW);
        }
        /** 压缩后留空的解说镜头不产段落；原声段保留（其文本后续由 ASR 原文覆盖） */
        const retainedCount = enforced.filter(
          (s) => s.keepOriginalAudio === true || String(s.text || '').trim(),
        ).length;
        if (retainedCount !== group.length) {
          AppLogger.info(LOG_TAGS.AI_AGENT,
            `[文案生成] 第 ${k + 1}/${chapterGroups.length} 章 shot→chunk 均分定位：`
            + `${retainedCount} 段 / ${group.length} chunk（旧口径${retainedCount > group.length ? '会把溢出段钳到末位 chunk' : '只覆盖章首 chunk、章尾留白'}）`);
        }
        for (let i = 0; i < enforced.length; i++) {
          const s = enforced[i];
          // 压缩后留空的解说镜头不产段落；原声段保留（其文本后续由 ASR 原文覆盖）
          if (s.keepOriginalAudio !== true && !String(s.text || '').trim()) continue;
          rawShots.push(s);
          // 🎯 章内定位：仍按「原始镜头序号」保时间对齐（留白镜头不压缩后续段落的 chunk 位置）；
          //    镜头数与 chunk 数不相等时按视觉时长均分，避免锚点塌缩到末位 chunk / 只盖住章首。
          chunkIndexByShot.push(baseIndex + allocateChapterShotChunkIndex(i, enforced.length, group));
        }
      }
      AppLogger.info(LOG_TAGS.AI_AGENT, `[文案生成] 两阶段滑窗完成：${chapterGroups.length} 章 · 共 ${rawShots.length} 段分镜`);
    }

    // 相邻重复段落去重（修「文案重复念」）：单/两阶段两路产物均已拼接进 rawShots，
    // 此刻赋 seg_{idx} 全局唯一主键之前做一次全局去重——把「相邻且归一化后完全相同」的复读段删掉，
    // 之后的 seg_{idx} 按去重后的下标自然连续重编号。rawShots 与 chunkIndexByShot 按下标一一对应，
    // 删除一段必须同步裁剪对应下标的 chunkIndexByShot，否则全片画面锚定错位（contextChunks 回查张冠李戴）。
    const dedupAdjacent = dedupeAdjacentParagraphs(rawShots);
    if (dedupAdjacent.keptIndexes.length !== rawShots.length) {
      const removedCount = rawShots.length - dedupAdjacent.keptIndexes.length;
      // 先按保留下标把 chunkIndexByShot 重排，再整体替换两数组，始终保持下标一一对应
      const alignedChunkIndexes = dedupAdjacent.keptIndexes.map((keepIdx) => chunkIndexByShot[keepIdx]);
      rawShots = dedupAdjacent.paragraphs;
      chunkIndexByShot.length = 0;
      chunkIndexByShot.push(...alignedChunkIndexes);
      AppLogger.info(LOG_TAGS.AI_AGENT, `[文案生成] 相邻重复段落去重：删除 ${removedCount} 段`);
    }

    /** 🔍 全片语义查重复核（2026-11-03，两阶段专用）：字符级去重只能拦「逐字/近似逐字重复」，
     *  挡不住「隔 1~2 章换措辞把同一拍再讲一遍」（实测同一支口红在 seg_17 与 seg_31/32 各写一次）。
     *  章节合并、段落去重之后，把全片解说段一次性交给模型复核，只改写**后出现**的那一段；
     *  段数与按段时长不变（只换 text），原声段不参与，故不破坏原声标记与 chunk 对齐。
     *  调用失败连续两次则明确告警并保留原文（不静默删改，也不因复核失败拖垮整次生成）。 */
    if (isTwoPhase && rawShots.length > 0) {
      onProgress(88, '正在执行全片语义查重...');
      const reviewItems = rawShots.map((s, idx) => ({
        id: `seg_${idx}`,
        text: String(s.text ?? ''),
        keepOriginalAudio: s.keepOriginalAudio === true,
      }));
      const reviewPrompt = buildSemanticDedupReviewPrompt(reviewItems);
      if (reviewPrompt) {
        let reviewJson: any = null;
        let reviewErr = '';
        for (let attempt = 1; attempt <= 2 && !reviewJson; attempt++) {
          try {
            const resp = await adapter.chat(
              [
                { role: 'system', content: '你是剧本连续性审校。只输出 JSON，不得输出解释或 Markdown。' },
                { role: 'user', content: reviewPrompt },
              ],
              modelName,
              Math.min(temperature, 0.2),
              { max_tokens: 4000, response_format: { type: 'json_object' } },
            );
            if (!resp.success) throw new Error(`请求失败: ${resp.error || '未知错误'}`);
            if (!resp.text) throw new Error('响应 content 为空');
            const parsedReview = NetworkPipeline.strictParseJson(resp.text);
            if (!parsedReview || typeof parsedReview !== 'object' || !Array.isArray(parsedReview.duplicates)) {
              throw new Error('缺少 duplicates 数组');
            }
            reviewJson = parsedReview;
          } catch (e: any) {
            reviewErr = e?.message || String(e);
            AppLogger.warn(
              LOG_TAGS.AI_AGENT,
              `[文案生成] 全片语义查重复核失败（第 ${attempt}/2 次）：${reviewErr}`,
            );
          }
        }
        if (reviewJson) {
          const rewrites: SemanticDedupRewrite[] = (reviewJson.duplicates as any[])
            .map((d) => ({
              earlierId: d?.earlierId === undefined ? undefined : String(d.earlierId).trim(),
              laterId: String(d?.laterId ?? '').trim(),
              rewrittenText: String(d?.rewrittenText ?? '').trim(),
              reason: d?.reason === undefined ? undefined : String(d.reason),
            }));
          const reviewed = applySemanticDedupRewrites(reviewItems, rewrites);
          const appliedIds: string[] = [];
          for (const id of reviewed.applied) {
            const idx = Number(id.replace(/^seg_/, ''));
            if (!Number.isInteger(idx) || idx < 0 || idx >= rawShots.length) continue;
            /** 复核文本与生成文本走同一套标签清洗，避免 [pause]/[tone] 泄漏绕过 normalizeRawShots */
            const cleaned = sanitizePauseTags(String(reviewed.paragraphs[idx].text ?? ''))
              .replace(/\[(?:tone|emotion|mood|情绪|语气)\s*[:=：][^\]]*\]/gi, '')
              .trim();
            // 清洗后仍需是完整句且不超长，否则保留原文（错就错，不留半截句）
            if (!isSentenceFinished(cleaned)) continue;
            if (cleaned.replace(/\s+/g, '').length > String(rawShots[idx].text ?? '').replace(/\s+/g, '').length) continue;
            rawShots[idx] = { ...rawShots[idx], text: cleaned };
            appliedIds.push(id);
          }
          if (appliedIds.length > 0) {
            AppLogger.info(
              LOG_TAGS.AI_AGENT,
              `[文案生成] 全片语义查重：改写 ${appliedIds.length} 段（${appliedIds.join(',')}）`,
            );
          } else {
            AppLogger.info(LOG_TAGS.AI_AGENT, '[文案生成] 全片语义查重：未发现可安全改写的重复节拍');
          }
          if (reviewed.rejected.length > 0) {
            AppLogger.warn(
              LOG_TAGS.AI_AGENT,
              `[文案生成] 全片语义查重：${reviewed.rejected.length} 条改写被拒（${reviewed.rejected
                .map((r) => `${r.id || '空id'}:${r.reason}`)
                .join('；')}）`,
            );
          }
        } else {
          AppLogger.warn(
            LOG_TAGS.AI_AGENT,
            `[文案生成] 全片语义查重复核连续两次失败（${reviewErr}），跳过复核、保留原文`,
          );
        }
      }
    }

    onProgress(90, '正在对生成的剧本进行反序列化...');
    const filledCount = { value: 0 };
    const rawShotsWithVI = rawShots.map((raw, idx) => {
      const originalVI = String(raw?.visualIntent || '').trim();
      const filled = ensureVisualIntentFilled(raw, contextChunks[chunkIndexByShot[idx] ?? idx], raw.text || '');
      if (!originalVI || filled !== originalVI) filledCount.value++;
      return { ...raw, visualIntent: filled };
    });
    if (filledCount.value > 0) {
      AppLogger.info(LOG_TAGS.AI_AGENT,
        `[文案生成] 🎯 P3 visualIntent 兜底填充：${filledCount.value}/${rawShots.length} 段由 chunk 视觉上下文本地拼装（LLM 漏写或写了占位词）`);
    }

    onProgress(93, '正在执行长段落断句与三级敏感词扫描...');

    const lexiconFilter = new LexiconFilter();

    // 画面真实时长优先：LLM 自报的 duration 不受画面约束，常出现超长段落无法匹配画面。
    // 用微切分得到的画面真实时长 contextChunks[idx].durationSec 覆盖 raw.duration，
    // 保证解说时长与画面对齐；contextChunks 按 chunk 下标与 rawShots 一一对应。
    // 注意：不再按 rhythmMode 缩放分镜时长（paceFactor 已移除）——节奏由单句字数上限/句子风格/字数折扣控制，
    // 分镜时长必须等于画面真实时长，否则步骤5 匹配时解说段与画面错位。

    // 先构造带 __order 的中间分镜（__order = chunk 下标，供断句后按原始顺序合并、回查 contextChunks）
    const parsed = rawShotsWithVI.map((raw, idx) => {
      const srcChunk = contextChunks[chunkIndexByShot[idx] ?? idx];
      const baseDuration = srcChunk?.durationSec ?? (raw.duration || 3);
      return {
        __order: idx,
        /** ✅ 唯一主键统一（单一权威源头）：全片全局递增下标 seg_{idx}，出生即唯一，此后全链路透传不改。
         *  LLM 章内编号(raw.shotId=s_01)按章重新计数、跨章必撞号，绝不可充当唯一键——它是重复
         *  key 的根因。此处强制用全局下标生成唯一主键后，断句子句追加 _sub_N 依旧唯一，
         *  自此从来不需要下游任何一层再去做重/追加后缀。 */
        id: `seg_${idx}`,
        text: raw.text || '',
        duration: baseDuration,
        /** 原声段落标记：切分时保护，不拆分（原声定位依赖整段文本锁时间轴，拆分会破坏） */
        keepOriginalAudio: raw.keepOriginalAudio === true,
        /** 🎭 P1 角色组合匹配：本段解说词对应的 chunk 锚定角色（按下标一一对应，子句断句后原样继承） */
        characters: srcChunk?.anchoredCharacters || [],
        /** 🎭 P0 意境维度：段落情绪标签（LLM 生成），断句后子句继承，供步骤5 情绪匹配 */
        emotion: raw.emotion || '',
        /** 🎯 P3 画面意图：已通过 ensureVisualIntentFilled 保证非空，子句继承后供步骤5 语义匹配
         *  （优先取 LLM 原生生成；LLM 漏写/写占位词时由 chunk 视觉上下文本地拼装） */
        visualIntent: raw.visualIntent,
        /** 🎯 P3 时间轴锚定：对应 chunk 的画面时间起点/时长（ms），供步骤5 锚定切片 */
        startMs: srcChunk?.startMs ?? 0,
        durationMs: srcChunk?.durationMs ?? 0,
        /** 🎬 决策 #6：抽象旁白标记（LLM 按契约产出，仅 true 才为真），
         *  断句后由子句继承，最终驱动步骤5 的空镜优先路由 */
        isAbstractNarration: raw.isAbstractNarration === true,
      };
    });

    // 🎯 匹配单位模式（开关 ZENTECT_SCRIPT_MATCH_UNIT，取值 sentence/legacy，缺省 legacy）：
    //   legacy = 每个按标点切出的碎片各算一个匹配单位（线上现状，默认零变化）；
    //   sentence = 一个完整句一个匹配单位（碎片仍作 TTS/字幕承载，仅额外打上 matchUnitId 供步骤5 折叠）。
    const matchUnitMode = resolveScriptMatchUnitMode();

    // 长段落断句：>18 字的文案按标点切成爆款微短句，避免 TTS 超时与画面张冠李戴。
    // 原声段落不参与切分，原样保留（keep_key/original_main 模式下 LLM 标记的 keepOriginalAudio）。
    const broken = breakLongParagraphs(parsed.filter((p) => !p.keepOriginalAudio), { matchUnit: matchUnitMode });
    const originalParagraphs = parsed.filter((p) => p.keepOriginalAudio);

    // 按原始顺序合并：非原声断句子句 + 原声段落，保持与 LLM 输出顺序一致
    const mergedAll = [...broken, ...originalParagraphs].sort((a, b) => {
      const aOrder = (a as any).__order ?? 0;
      const bOrder = (b as any).__order ?? 0;
      return aOrder - bOrder;
    });

    // 断句子句级相邻去重（补一层，修「文案重复念」）：
    //   段落级去重（dedupeAdjacentParagraphs，seg_{idx} 之前）只能挡住"原始段落逐字相同"，
    //   挡不住"母段落被 breakLongParagraphs 切出的首个子句与上一段逐字相同"——典型如
    //   seg_6="电话打不通，接待方人间蒸发，她彻底慌了。" 与 seg_7 的首个子句 seg_7_sub_1 逐字相同
    //   （原始 seg_7 是更长的段落，二者在段落级并不相等，只有断句后才暴露重复）。
    //   故在断句终产物交给下游（TTS/步骤5/落库）之前，复用同一套判定再跑一次。
    //   并行数组确认：此阶段 chunk 相关数据（startMs/durationMs/characters/__order）已在
    //   构造 parsed 时内联进每个子句对象，chunkIndexByShot 不再被引用，无按下标一一对应的并行数组，
    //   故只需裁剪子句列表本身，无错位风险；顺序键 __order 随对象内联，删除不改变相对顺序。
    //   id 不做重排：保留原有 {母句id}_sub_{n} 与 matchUnitId 语义（删首个子句后可能出现 _sub 序号跳号，属预期）。
    const dedupClauses = dedupeAdjacentParagraphs(mergedAll);
    if (dedupClauses.keptIndexes.length !== mergedAll.length) {
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成] 断句子句相邻去重：删除 ${mergedAll.length - dedupClauses.keptIndexes.length} 段`,
      );
    }

    /** 🎙️ 原声段「逐字抄录」计数（诊断用）：copied=用 ASR 原文覆盖 LLM 文本的段数 */
    const verbatimStat = { copied: 0 };
    /** 🎵 被音乐判定剔除的原声段 id（片头曲/插曲/歌词，诊断用） */
    const musicBlockedIds: string[] = [];

    const mappedShots: GeneratedShot[] = dedupClauses.paragraphs.map((p) => {
      /** 🎙️ 原声保留段：生成阶段即锁定原声台词在源片中的时间窗（源坐标），
       *  步骤4 原声试听/导出硬绑定直接可读。音频源以【画面时间窗】为主锁定（见下），文本反查仅作辅助。 */
      const keepOriginalRequested = (p as any).keepOriginalAudio === true;
      /** 🎙️ 原声段音频源：段落画面时间窗（源坐标=原视频绝对时间）本身可直接作音源，无需文本反查；
       *  ASR（findAsrWindowByTime）仅做"让原声更紧凑"的可选收敛——开头去垫声、结尾不拖尾。
       *  收敛不出则直接落回段落画面窗（?? 兜底）：音频窗永不空、零文本匹配，LLM 抄录不准不再影响定位。 */
      const anchorStart = (p as any).startMs;
      const anchorEnd = (p as any).startMs + ((p as any).durationMs || 0);
      const asrWin = keepOriginalRequested
        ? (SemanticAnalyzeStrategy.findAsrWindowByTime(scriptAsrLines, anchorStart, anchorEnd) ?? { sourceStartMs: anchorStart, sourceEndMs: anchorEnd })
        : null;
      /** 🎵 片头曲/插曲/歌词硬排除：ASR 已输出 suspectedMusic 与 musicShare（人声段音乐能量占比），
       *  实测片头曲歌词 musicShare 0.54~0.62、正常对白 0.03~0.29。LLM 只看文本会把歌词误判成
       *  「名场面台词」并标记原声（实测 seg_2 落在片头曲 2:53~2:59）。命中音乐判定即撤销原声标记，
       *  并从成片剔除该段（歌词既不能当台词念，也不值得配解说）。 */
      const musicBlocked = keepOriginalRequested && asrWin
        ? isMusicDominantAsrWindow(
            scriptAsrLines.map((l: any) => {
              const { startMs, endMs } = ScriptGenStrategy._asrLineToMs(l, 0);
              return {
                startMs,
                endMs,
                suspectedMusic: l?.suspectedMusic === true,
                musicShare: Number(l?.musicShare),
              };
            }),
            asrWin.sourceStartMs,
            asrWin.sourceEndMs,
          )
        : false;
      const isOriginalAudio = keepOriginalRequested && !musicBlocked;
      if (musicBlocked) musicBlockedIds.push(String(p.id));
      /** 🎙️ 原声段字幕必须「逐字抄录」该原声窗内的 ASR 台词（2026-10-23）：
       *  LLM 产出的原声 text 实测会串进画面描述（"女主在酒店…摇头否认"）、角色占位符（"角色0"）、
       *  概括改写，导致导出字幕与原片人声对不上。ASR 原文是唯一可信的台词事实 ⇒ 优先覆盖。
       *  窗口内无 ASR / 台词为外语时返回空串，保留 LLM 文本（外语无法逐字抄录，由 prompt 约束产出中文译句）。 */
      const asrSubLines = isOriginalAudio && asrWin
        ? ScriptGenStrategy._asrSubLines(scriptAsrLines, asrWin.sourceStartMs, asrWin.sourceEndMs)
        : [];
      const verbatim = asrSubLines.map((l) => l.text).join('，');
      if (verbatim) verbatimStat.copied++;
      const finalText = verbatim || p.text || '';
      const scanResult = lexiconFilter.scan(finalText);
      return {
        /** ✅ 身份键统一：出生处唯一主键 seg_N 透传为最终产物的 id（前端 Normalizer 断言主键必存在）；shotId 同值并存兼容过渡 */
        id: p.id,
        shotId: p.id,
        text: scanResult.original,
        cleanText: scanResult.cleanText,
        flagged: scanResult.flagged,
        replaced: scanResult.replaced,
        lexiconMarks: scanResult.matches.map(m => ({
          word: m.word,
          level: m.level,
          replaced: m.replaced,
        })),
        duration: p.duration,
        /** 判别联合正向标记：与 keepOriginalAudio 同源推导（b3 落地 ORIGINAL_AUDIO_BRIDGE 后改由 LLM 直接输出 type） */
        type: isOriginalAudio ? 'original_audio' : 'narration',
        /** 原声段落透传：keep_key/original_main 模式下 LLM 标记的 keepOriginalAudio 原样保留 */
        keepOriginalAudio: isOriginalAudio,
        /** 🎭 P1 角色组合匹配：子句继承父段落的锚定角色（断句后每个子句沿用同一 chunk 的角色名单） */
        characters: (p as any).characters || [],
        /** 🎭 P0 意境维度：子句继承父段落的情绪标签 */
        emotion: (p as any).emotion || '',
        /** 🎯 P3 画面意图：子句继承父段落的画面意图描述 */
        visualIntent: (p as any).visualIntent || '',
        /** 🎯 P3 时间轴锚定：子句继承父段落对应 chunk 的时间起点/时长（ms） */
        startMs: (p as any).startMs ?? 0,
        durationMs: (p as any).durationMs ?? 0,
        /** 🎬 决策 #6：抽象旁白标记透传到最终产物，供步骤5 matchQueries 读取并走空镜优先路由 */
        isAbstractNarration: (p as any).isAbstractNarration === true,
        /** 🎯 匹配单位：透传断句器写入的 matchUnitId（sentence 档才有；legacy 档缺省不写，保持产物零变化） */
        ...((p as any).matchUnitId ? { matchUnitId: String((p as any).matchUnitId) } : {}),
        /** 🎙️ 原声保留段音频源：ASR 精确时间窗（源坐标），供步骤4 原声试听与导出硬绑定 */
        audioSource: isOriginalAudio && asrWin
          ? {
              sourceStartMs: asrWin.sourceStartMs,
              sourceEndMs: asrWin.sourceEndMs,
              transcript: finalText,
              /** 逐行台词（含起止时间，源坐标）：导出层按行拆字幕条，字幕随人声出现/消失 */
              ...(asrSubLines.length > 0 ? { asrSubLines } : {}),
              duckingBgm: true,
            }
          : undefined,
        /** 🎵 音乐段剔除标记：映射完成后统一过滤，不进入下游（避免歌词进解说/原声/匹配） */
        ...(musicBlocked ? { __dropForMusic: true } : {}),
      } as GeneratedShot;
    });

    /** 🎵 音乐段（片头曲/插曲/歌词）整段剔除：歌词既不能当原声台词，也不值得配解说；剔除后时间轴自然跳过该段 */
    const parsedShots: GeneratedShot[] = musicBlockedIds.length > 0
      ? mappedShots.filter((s) => (s as any).__dropForMusic !== true)
      : mappedShots;
    if (musicBlockedIds.length > 0) {
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成][原声] 剔除音乐段 ${musicBlockedIds.length} 段（片头曲/插曲/歌词，musicShare 均值≥45% 或 suspectedMusic）：${musicBlockedIds.join('、')}`,
      );
    }

    if (verbatimStat.copied > 0) {
      const originalCount = parsedShots.filter((s) => s.keepOriginalAudio === true).length;
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成][原声] 字幕逐字抄录：${verbatimStat.copied}/${originalCount} 段用原声窗 ASR 原文覆盖 LLM 文本`,
      );
    }

    // 🎙️ 原声段「行级归属」去重（2026-11-16，修「原声段重复镜头」）：
    //   同一 ASR 行只能被一个原声段占用；后来段剔除已占用行后按剩余行重算窗口，
    //   剩余不足 800ms 则整段丢弃。作用域 = 连续原声段游程（遇解说段重置），
    //   避免误删跨场景的同一句台词回顾/复现。
    //   详见 docs/designs/2026-11-16-原声段落行级归属去重设计方案.md
    {
      const plans = planOriginalAudioOwnership(parsedShots);
      const kept: GeneratedShot[] = [];
      const droppedIds: string[] = [];
      const trimmedIds: string[] = [];
      let noLines = 0;
      for (let i = 0; i < parsedShots.length; i++) {
        const shot = parsedShots[i];
        const plan = plans[i];
        if (!plan) {
          kept.push(shot);
          continue;
        }
        if (plan.action === 'drop') {
          droppedIds.push(`${plan.id}:${plan.reason}`);
          continue;
        }
        if (plan.reason === 'no-lines') noLines++;
        if (plan.action === 'trim' && shot.audioSource
          && Number.isFinite(plan.newStartMs) && Number.isFinite(plan.newEndMs)) {
          const before = `${shot.audioSource.sourceStartMs}~${shot.audioSource.sourceEndMs}`;
          shot.audioSource.sourceStartMs = plan.newStartMs!;
          shot.audioSource.sourceEndMs = plan.newEndMs!;
          shot.audioSource.transcript = plan.newTranscript || '';
          shot.audioSource.asrSubLines = plan.newLines || [];
          // 台词变短后重跑词表标记，保证 text/cleanText/lexiconMarks 与保留台词一致
          const scanned = lexiconFilter.scan(shot.audioSource.transcript);
          shot.text = scanned.original;
          shot.cleanText = scanned.cleanText;
          shot.flagged = scanned.flagged;
          shot.replaced = scanned.replaced;
          shot.lexiconMarks = scanned.matches.map((m) => ({
            word: m.word,
            level: m.level,
            replaced: m.replaced,
          }));
          trimmedIds.push(`${plan.id} ${before}→${plan.newStartMs}~${plan.newEndMs}`);
        }
        kept.push(shot);
      }
      if (kept.length !== parsedShots.length) {
        parsedShots.length = 0;
        parsedShots.push(...kept);
      }
      if (droppedIds.length > 0 || trimmedIds.length > 0) {
        AppLogger.info(
          LOG_TAGS.AI_AGENT,
          `[文案生成][原声归属] 裁剪=${trimmedIds.length}${trimmedIds.length ? `（${trimmedIds.join('；')}）` : ''}`
          + ` 删除=${droppedIds.length}${droppedIds.length ? `（${droppedIds.join('；')}）` : ''}`
          + ` 无ASR跳过=${noLines}，剩余 ${parsedShots.length} 段`,
        );
      }
    }

    // 🎙️ 逐字抄录后再去重（2026-10-23，修「原声重复太多」）：抄录前各份 LLM 文本不同，
    //   段落级相邻去重查不出来；抄录后同一 ASR 窗的重复段文本归一，此处按「源时间窗 + 台词」清理。
    {
      const dedupedOriginal = dedupeDuplicateOriginalSegments(parsedShots);
      if (dedupedOriginal.removedIds.length > 0) {
        parsedShots.length = 0;
        parsedShots.push(...dedupedOriginal.paragraphs);
        AppLogger.warn(
          LOG_TAGS.AI_AGENT,
          `[文案生成][原声] 同窗同文去重：删除 ${dedupedOriginal.removedIds.length} 段重复原声`
          + `（${dedupedOriginal.removedIds.join(',')}），剩余 ${parsedShots.length} 段`,
        );
      }
    }

    // 🎙️ P2 原声超额硬修正（2026-10-23）：prompt 软约束实测无效（占比 51.3% vs 上限 25%）。
    //   策略：只把「超出上限的部分」一次性批量改写成解说，其余原声段一字不动。
    //   两条上限同时生效：
    //     ① 段数上限 = 总段数 × maxRatio（prompt 口径）；
    //     ② 时长上限 = 目标篇幅 × maxRatio（本次修正）——原声 speed 锁 1.0、源窗不可压缩，
    //        只看段数会严重低估：实测 41/70 段（58.6%）却吃掉 266s，成片被拉到约 6 分钟。
    //   保留优先级：孤立的原声段（通常承载关键剧情）优先，其次时长越短越优先（同样预算能多留几段）。
    //   改写失败 → 原样保留并告警，绝不丢弃原片信息（错就错）。
    {
      const maxRatio = resolveOriginalRatioMax();
      const total = parsedShots.length;
      const allowedByCount = Math.floor(total * maxRatio);
      const originals = parsedShots
        .map((shot, idx) => ({ shot, idx }))
        .filter(({ shot }) => shot.keepOriginalAudio === true);
      /**
       * 统一口径 + 结构包围 + 引用窗收敛（2026-11-23）：交给纯函数 planOriginalQuotes 决策。
       * 旧实现「判定按 audioSource 源窗、成片按画面槽」实测漂移：35s 判定通过 / 38.3s 成片超标；
       * 且相邻原声只做排序加权、无硬约束，出现过连续 3 段 31.7s 无人解说。
       * 新口径：成片秒数（解说=ttsEstDurationMs，原声=引用窗）；首末不许原声；相邻原声只留一个。
       */
      const plan = planOriginalQuotes(parsedShots as unknown as QuoteCandidateShot[], {
        targetDurationSec: presetDurationSec,
        maxRatio,
        maxQuoteSec: 8,
        maxConsecutive: 1,
      });
      const keepIdx = plan.keepIdx;
      /** 引用窗收敛：超 8s 的原声段截到 ASR 子句边界，并同步画面槽（步骤5 按窗硬绑定） */
      for (const shrink of plan.shrinks) {
        const shot = parsedShots[shrink.idx] as any;
        if (!shot?.audioSource) continue;
        shot.audioSource.sourceStartMs = shrink.sourceStartMs;
        shot.audioSource.sourceEndMs = shrink.sourceEndMs;
        const newDur = shrink.sourceEndMs - shrink.sourceStartMs;
        if (Number.isFinite(newDur) && newDur > 0) shot.durationMs = newDur;
      }
      /** 改写队列保持原片顺序，便于模型结合 prevText/nextText 保持口吻连贯 */
      const candidates = originals.filter(({ idx }) => !keepIdx.has(idx));
      const excess = candidates.length;

      if (excess > 0) {
        try {
          const payload = candidates.map(({ shot, idx }) => ({
            id: shot.id,
            originalLine: shot.text,
            visualIntent: shot.visualIntent,
            emotion: shot.emotion,
            prevText: parsedShots[idx - 1]?.text || '',
            nextText: parsedShots[idx + 1]?.text || '',
          }));
          const quotaSystemPrompt = [
            '你是短视频解说改稿助手。用户给出的句子原本是保留原片的原声台词，',
            '但全片原声段落超量，需要把其中指定的若干句改写成第三人称解说词。硬性要求：',
            '1. 只输出 JSON 数组，形如 [{"id":"seg_1","text":"改写后的解说词"}]，id 原样返回；',
            '2. 每句 12~28 字（宁短不长：原声改名解说会增加成片时长），与 prevText/nextText 语气连贯，',
            '   不得照抄原台词，不得出现"他说/她说/对话/只听"等转述腔，不得与上下句重复；',
            '3. 语义必须基于 visualIntent（画面正在发生什么）与 originalLine（该段原声信息），不得编造新事实；',
            '4. 输出条数与输入完全一致，不增不删。',
          ].join('\n');
          const quotaResp = await adapter.chat(
            [
              { role: 'system', content: quotaSystemPrompt },
              { role: 'user', content: `待改写段落：\n${JSON.stringify(payload, null, 2)}` },
            ],
            modelName,
            temperature,
            { response_format: { type: 'json_object' } },
          );
          if (!quotaResp.success || !quotaResp.text) {
            throw new Error(quotaResp.error || '原声改写响应为空');
          }
          const quotaParsed = NetworkPipeline.strictParseJson(quotaResp.text);
          /** 响应形态容错：数组 / {shots|results|items|rewrites|data:[...]} / {seg_1:"解说词"} */
          let quotaList: any[] = [];
          const foundList = Array.isArray(quotaParsed)
            ? quotaParsed
            : [quotaParsed?.shots, quotaParsed?.results, quotaParsed?.items, quotaParsed?.rewrites, quotaParsed?.data]
              .find((v) => Array.isArray(v));
          if (Array.isArray(foundList)) {
            quotaList = foundList;
          } else if (quotaParsed && typeof quotaParsed === 'object') {
            quotaList = Object.entries(quotaParsed)
              .filter(([, v]) => typeof v === 'string')
              .map(([id, text]) => ({ id, text }));
          }
          if (quotaList.length === 0) {
            AppLogger.warn(
              LOG_TAGS.AI_AGENT,
              `[文案生成][原声] 改写响应解析不出条目（${quotaResp.text.length} 字符），响应头：`
              + quotaResp.text.slice(0, 200),
            );
          }
          const textOf = (r: any): string =>
            String(r?.text ?? r?.narration ?? r?.rewritten ?? '').trim();

          /** 🛡️ 全片解说预算闸（2026-10-27 用户裁决）：原声→解说的改写在章节配额循环之后执行，
           *  新增的解说字数此前完全不受全片预算约束。实测 12:34 重跑：13 段改写 +236 字，
           *  全片 790 字（+42%，越过 ±20% 上限 667）。口径：只应用到「剩余额度」用完为止，
           *  放不下的候选段保持原声（原声段不计入解说字数），保证全片仍落在 ±20% 容差内。 */
          const narrationCap = Math.ceil(phaseTotalBudgetChars * QUOTA_TOLERANCE_RATIO);
          let narrationChars = parsedShots.reduce(
            (acc, s) => acc + (s.keepOriginalAudio === true ? 0 : String(s.text || '').length),
            0,
          );
          const narrationCharsBefore = narrationChars;
          let remainingQuota = Math.max(0, narrationCap - narrationChars);
          let rewritten = 0;
          let skippedByBudget = 0;
          candidates.forEach(({ shot }, i) => {
            const hit = quotaList.find((r: any) => String(r?.id) === String(shot.id));
            // 位置兜底：模型漏回 id / 改写 id 时按数组顺序一一对应（"条数与输入一致"是硬要求）
            let nextText = hit ? textOf(hit) : '';
            if (!nextText && quotaList.length === candidates.length) {
              nextText = textOf(quotaList[i]);
            }
            if (!nextText) return;
            // 预算闸：本段改写会超出全片上限 → 放弃改写，保留原声
            if (nextText.length > remainingQuota) {
              skippedByBudget++;
              return;
            }
            remainingQuota -= nextText.length;
            narrationChars += nextText.length;
            const scan = lexiconFilter.scan(nextText);
            shot.text = scan.original;
            shot.cleanText = scan.cleanText;
            shot.flagged = scan.flagged;
            shot.replaced = scan.replaced;
            shot.lexiconMarks = scan.matches.map((m) => ({ word: m.word, level: m.level, replaced: m.replaced }));
            shot.keepOriginalAudio = false;
            shot.type = 'narration';
            shot.audioSource = undefined;
            rewritten++;
          });
          /** 实际保留原声的时长：预算闸跳过的段仍计原声，故按最终产物重算（不复用贪心 keepSec） */
          const finalKeepSec = parsedShots
            .filter((s) => s.keepOriginalAudio === true)
            .reduce((acc, s) => acc + originalWindowSec(s), 0);
          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[文案生成][原声] 超额硬修正：目标 ${excess} 段`
            + `（段数上限 ${allowedByCount}｜时长预算 ${plan.budgetSec.toFixed(0)}s），`
            + `实际改写 ${rewritten} 段为解说`
            + `（保留 ${originals.length - rewritten}/${total} 段原声，占 ${finalKeepSec.toFixed(1)}s`
            + `${skippedByBudget > 0 ? `；预算不足跳过 ${skippedByBudget} 段改写、保持原声` : ''}）`
            + `｜解说 ${narrationCharsBefore} → ${narrationChars} 字（全片上限 ${narrationCap}）`,
          );
        } catch (e: any) {
          AppLogger.warn(
            LOG_TAGS.AI_AGENT,
            `[文案生成][原声] 超额硬修正失败，保留原声不做改动：${e?.message || String(e)}`,
          );
        }
      }
    }

    // 🎬 首尾打磨（2026-10-23）：开篇点题 / 结尾收束的确定性兜底——prompt 已加硬性要求，
    //   但 LLM 仍会写出"只有代词的开篇"和"纯氛围句收尾"（用户实测反馈），这里对首 2 段 / 末 2 段
    //   做一次定向改写；失败不阻断（保持原文 + 告警）。
    try {
      await this.polishHeadTail({
        shots: parsedShots,
        adapter,
        modelName,
        temperature,
        speechRate,
        densityFillRate,
        discountFactor,
        filmContext: {
          logline: typeof plotOutline?.logline === 'string' ? plotOutline.logline : undefined,
          arc: Array.isArray(plotOutline?.arc) ? plotOutline.arc : undefined,
          keyTurns: Array.isArray(plotOutline?.keyTurns) ? plotOutline.keyTurns : undefined,
          characterMotives: plotOutline?.characterMotives && typeof plotOutline.characterMotives === 'object'
            ? plotOutline.characterMotives
            : undefined,
          // 🎭 角色名只用「剧情识别（characterMotives 键）+ 画面识别（primarySubject/characters）」：
          //   步骤1 的人名经常不准、也常不是剧中角色名，暂不作为来源。
          roleNames: (() => {
            const names: string[] = [];
            // 过滤占位符/内部编号（实测画面识别会产出 角色_0 / 主体_1 这类无意义名字）
            const invalid = /^(无|未知|不清楚|背景|路人|群众|群演|旁白|画外音|观众|unknown|null|none|画面|(角色|role|人物|主体|主体人物|person)[_\-]?\d*)$/i;
            const add = (v: unknown) => {
              const s = typeof v === 'string' ? v.trim() : '';
              if (s && !invalid.test(s) && !names.includes(s)) names.push(s);
            };
            for (const k of Object.keys(plotOutline?.characterMotives || {})) add(k);
            const visionShots = (input.visionResult as any)?.downstreamContext?.shots;
            if (Array.isArray(visionShots)) {
              for (const s of visionShots) {
                add(s?.primarySubject);
                if (Array.isArray(s?.characters)) s.characters.forEach(add);
                if (Array.isArray(s?.secondarySubjects)) s.secondarySubjects.forEach(add);
              }
            }
            if (names.length === 0) {
              // 末级兜底：画面锚定（已按步骤1 名归一，但仍是画面实拍识别结果）
              for (const c of (contextChunks || [])) {
                for (const r of (c?.anchoredCharacters || [])) add(r);
              }
            }
            return names.slice(0, 12);
          })(),
          // 🗣️ 剧中真实人名只能从原片台词里拿（画面/剧情识别只给到 角色_N 这类占位符）
          asrText: (scriptAsrLines as any[])
            .map((l) => String(l?.text || '').trim())
            .filter(Boolean)
            .join(' '),
        },
      });
    } catch (e: any) {
      AppLogger.warn(
        LOG_TAGS.AI_AGENT,
        `[文案生成][首尾打磨] 打磨失败，保留原文：${e?.message || String(e)}`,
      );
    }

    // 🧩 打磨产物超安全框重切（2026-10-28）：首尾打磨发生在 `breakLongParagraphs` 之后，
    //   模型返回的长句会绕过字幕安全框上限 —— 实测 17:06 落库首/尾段 31/32/32 字（SUB_MAX=24），
    //   字幕会挤出安全框、TTS 也回到"一口气读长句"。此处只对超框段就地重切，
    //   派生字段按 parsedShots 同口径重算（字数/敏感词扫描/时长与毫秒分摊由断句器给出）。
    const SUB_MAX_CHARS = 24;
    const overlongIdx = parsedShots
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.keepOriginalAudio !== true && String(s.text || '').length > SUB_MAX_CHARS)
      .map(({ i }) => i);
    if (overlongIdx.length > 0) {
      const rebuilt: GeneratedShot[] = [];
      const beforeCount = parsedShots.length;
      parsedShots.forEach((cur, i) => {
        if (!overlongIdx.includes(i)) {
          rebuilt.push(cur);
          return;
        }
        for (const piece of breakLongParagraphs([cur as any], { matchUnit: matchUnitMode })) {
          const scan = lexiconFilter.scan(piece.text);
          rebuilt.push({
            ...cur,
            id: piece.id,
            shotId: piece.id,
            text: scan.original,
            cleanText: scan.cleanText,
            flagged: scan.flagged,
            replaced: scan.replaced,
            lexiconMarks: scan.matches.map((m) => ({ word: m.word, level: m.level, replaced: m.replaced })),
            duration: piece.duration,
            startMs: piece.startMs ?? cur.startMs,
            durationMs: piece.durationMs ?? cur.durationMs,
            ...(piece.matchUnitId ? { matchUnitId: piece.matchUnitId } : {}),
          });
        }
      });
      parsedShots.length = 0;
      parsedShots.push(...rebuilt);
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成][首尾打磨] 超安全框重切 ${overlongIdx.length} 段（${beforeCount} → ${rebuilt.length} 段）`,
      );
    }

    // 🧹 旁白标点归一（2026-11-23 用户反馈）：模型（尤其首尾打磨的「用破折号连接」）会产出
    //   「直升机——」「炸了：咋不送警察局？」这类悬空破折号/旁白冒号，字幕卡上突兀、TTS 停顿异常。
    //   产物定稿前统一归一为逗号停顿；原声段是 ASR 台词，字幕需逐字一致，跳过不改。
    {
      let punctChanged = 0;
      for (const s of parsedShots) {
        if (s.keepOriginalAudio === true || s.type === 'original_audio') continue;
        const before = String(s.text || '');
        const after = normalizeNarrationPunctuation(before);
        if (after === before) continue;
        s.text = after;
        if (typeof s.cleanText === 'string' && s.cleanText) {
          s.cleanText = normalizeNarrationPunctuation(s.cleanText);
        }
        punctChanged++;
      }
      if (punctChanged > 0) {
        AppLogger.info(LOG_TAGS.AI_AGENT, `[文案生成] 旁白标点归一：${punctChanged} 段（破折号/冒号 → 逗号停顿）`);
      }
    }

    // 🎞️ 体裁体检与确定性修复（2026-11-24）：用户直选体裁 → 档案；定稿后先修「段末悬空标点 / 本名漏字」，
    //   再输出名字密度、句长分布、语义重复、结尾与倒叙锚点等指标。纯规则，不额外调 LLM；原声段一律跳过。
    {
      const roleNames = Array.isArray(input.roles)
        ? input.roles.map((r) => String(r?.name || '').trim()).filter(Boolean)
        : [];
      const profile = buildNarrationProfile({
        contentKind: params.contentKind,
        rhythmMode: params.rhythmMode,
        hookIntensity,
        roleCount: roleNames.length,
      });
      const fix = applyDeterministicFixes(parsedShots as any, roleNames);
      if (fix.fixes.length > 0) {
        const sample = fix.fixes.slice(0, 5).map((f) => `${f.id}:${f.reason}`).join('，');
        AppLogger.info(LOG_TAGS.AI_AGENT, `[文案体检] 确定性修复 ${fix.fixes.length} 段（${sample}）`);
      }
      const report = lintNarration(parsedShots as any, profile, roleNames);
      const m = report.metrics;
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案体检] 体裁=${profile.contentKind} 解说段=${m.narration} 字数=${m.chars} 本名密度=${m.nameDensity}/100 `
        + `代词比=${m.pronounRatio} 句长P50=${m.p50Len} 短句占比=${m.shortRatio} 最长连续短句=${m.maxShortRun} `
        + `重复对=${m.dupPairs} 悬空标点=${m.tailSeparators}`,
      );
      if (report.violations.length > 0) {
        const lines = report.violations.slice(0, 8).map((v) => `${v.code}@${v.segmentId}: ${v.message}`);
        AppLogger.warn(LOG_TAGS.AI_AGENT, `[文案体检] 违规 ${report.violations.length} 项：\n${lines.join('\n')}`);
      }

      // ✍️ 违规段定向重写（2026-11-24）：prompt 软约束改不动句长/结尾，只对命中的
      //   LEN_MONOTONY（连续短句）/ ENDING_WEAK（结尾无力）段做定点重写；段落数/id/顺序不变。
      //   最多四轮：首轮修「结尾 + 节奏」，后续轮补节奏（被判重/过短拒掉的段会重新入选）；
      //   某轮一段都没应用就提前收手，避免白烧调用。任一轮失败只告警，不阻断生成。
      let current = report;
      const shortHints = new Map<string, { text: string; len: number }>();
      for (let round = 0; round < 4; round++) {
        const roundCodes = new Set<string>();
        if (current.violations.some((v) => v.code === 'LEN_MONOTONY')) roundCodes.add('LEN_MONOTONY');
        // ENDING 允许在前两轮修：首轮常被「过短/超长」拒掉，第 2 轮给一次机会；之后不再纠缠
        if (round <= 1 && current.violations.some((v) => v.code === 'ENDING_WEAK')) roundCodes.add('ENDING_WEAK');
        if (roundCodes.size === 0) break;
        const targets = selectRepairTargets(parsedShots as any, profile, roundCodes);
        if (targets.length === 0) break;
        const tailMaterial = (scriptAsrLines as any[])
          .slice(-30)
          .map((l) => String(l?.text ?? l?.content ?? '').trim())
          .filter(Boolean)
          .join('\n')
          .slice(-800);
        const { system, user } = buildRepairPrompt(profile, targets, tailMaterial, shortHints);
        try {
          const resp = await adapter.chat(
            [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            modelName,
            0.4,
            { response_format: { type: 'json_object' } },
          );
          if (!resp?.success || !resp.text) {
            AppLogger.warn(LOG_TAGS.AI_AGENT, `[文案体检] 定向重写第 ${round + 1} 轮失败：${resp?.error || '空响应'}`);
            break;
          }
          const parsedRepair = NetworkPipeline.strictParseJson(resp.text);
          const list: any[] = Array.isArray(parsedRepair)
            ? parsedRepair
            : (() => {
                if (!parsedRepair || typeof parsedRepair !== 'object') return [];
                const arr = Object.values(parsedRepair).find((v) => Array.isArray(v));
                return Array.isArray(arr) ? (arr as any[]) : [];
              })();
          const outcome = applyRepairResult(parsedShots as any, list, targets, profile);
          current = lintNarration(parsedShots as any, profile, roleNames);
          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[文案体检] 定向重写第 ${round + 1} 轮：目标 ${targets.length} 段，应用 ${outcome.applied.length} 段，拒绝 ${outcome.rejected.length} 段`
            + `（超长 ${outcome.rejectReasons.tooLong} / 过短 ${outcome.rejectReasons.tooShort} / 重复 ${outcome.rejectReasons.duplicate}）`
            + `｜句长P50=${current.metrics.p50Len} 最长连续短句=${current.metrics.maxShortRun} 违规=${current.violations.length}`,
          );
          if (current.violations.length > 0) {
            const afterLines = current.violations.slice(0, 8).map((v) => `${v.code}@${v.segmentId}: ${v.message}`);
            AppLogger.warn(LOG_TAGS.AI_AGENT, `[文案体检] 第 ${round + 1} 轮后仍违规：\n${afterLines.join('\n')}`);
          }
          // 过短被拒的尝试记下来，下一轮提示词里明确写「上次只写了 N 字」
          for (const r of outcome.shortRejects) shortHints.set(r.id, { text: r.text, len: r.len });
          // 零应用且没有「过短」可救时才收手；只有过短的段值得带着差距提示再试一轮
          if (outcome.applied.length === 0 && outcome.shortRejects.length === 0) break;
        } catch (e) {
          AppLogger.warn(LOG_TAGS.AI_AGENT, `[文案体检] 定向重写第 ${round + 1} 轮异常：${(e as Error)?.message || String(e)}`);
          break;
        }
      }
    }

    // 🎙️ 原声占比诊断（2026-10-22 段数口径 + 2026-10-23 时长口径）：
    //   段数口径挡住"过渡镜头一律留原声"；时长口径才是用户真正听到的"原声占比"
    //   （原声不加速，段数少但窗口长同样会把成片撑爆）。
    {
      const originalStat = summarizeOriginalAudio(parsedShots);
      const maxRatio = resolveOriginalRatioMax();
      const originalSec = parsedShots
        .filter((s) => s.keepOriginalAudio === true)
        .reduce((sum, s) => sum + originalWindowSec(s), 0);
      const narrationChars = parsedShots
        .filter((s) => s.keepOriginalAudio !== true)
        .reduce((sum, s) => sum + String(s.text || '').length, 0);
      // 生成阶段尚无 TTS 实测时长，解说时长按 speechRate 折算，仅作占比诊断口径
      const estNarrationSec = speechRate > 0 ? narrationChars / speechRate : 0;
      const estTotalSec = originalSec + estNarrationSec;
      const timeRatio = estTotalSec > 0 ? originalSec / estTotalSec : 0;
      const msg = `[文案生成][原声] 段数占比 ${(originalStat.ratio * 100).toFixed(1)}%`
        + `（${originalStat.original}/${originalStat.total}）｜时长占比 ${(timeRatio * 100).toFixed(1)}%`
        + `（原声 ${originalSec.toFixed(1)}s / 估算成片 ${estTotalSec.toFixed(0)}s）`
        + `｜上限 ${(maxRatio * 100).toFixed(0)}%`;
      if (originalStat.ratio > maxRatio || timeRatio > maxRatio) {
        AppLogger.warn(LOG_TAGS.AI_AGENT, `${msg} ⚠️ 超上限`);
      } else {
        AppLogger.info(LOG_TAGS.AI_AGENT, msg);
      }
    }

    // 🎯 首尾结构诊断（2026-10-23）：开篇点题 / 结尾收束是"看不看得懂"的两处硬伤。
    //   生成端能做的确定性兜底只有「暴露」——开篇过短（点不出主题）或末段为原声（话音一停就黑屏、
    //   观众感觉戛然而止）时告警，由用户决定重跑或手改；不静默改文案（会破坏叙事链与前后承接）。
    {
      const firstShot = parsedShots[0];
      const lastShot = parsedShots[parsedShots.length - 1];
      const firstText = String(firstShot?.text || '').trim();
      const lastText = String(lastShot?.text || '').trim();
      const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 40)}…` : s);
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成][首尾] 开篇「${clip(firstText)}」｜收尾「${clip(lastText)}」`,
      );
      if (firstShot && firstShot.keepOriginalAudio !== true && firstText.length > 0 && firstText.length < 12) {
        AppLogger.warn(
          LOG_TAGS.AI_AGENT,
          `[文案生成][首尾] 开篇仅 ${firstText.length} 字，难以交代「谁的故事 + 核心矛盾」，观众容易一头雾水；建议重跑步骤3或手动补写点题句`,
        );
      }
      if (lastShot && lastShot.keepOriginalAudio === true) {
        AppLogger.warn(
          LOG_TAGS.AI_AGENT,
          `[文案生成][首尾] 末段为原声段（原声结尾会戛然而止）；建议重跑步骤3或手动改为解说收束`,
        );
      }
    }

    // 🎯 匹配单位诊断读数（可测口径，对齐方案 §23.12 §四）：
    //   匹配单位数 = sentence 档为"完整句数"（一个完整句一条匹配 query），legacy 档为"碎片数"（线上现状）；
    //   碎片率 = (匹配单位数 − 完整句数) / 匹配单位数 ⇒ legacy 实测 18/25=72%，sentence 目标 ≤20%。
    //   口径只统计会真正进匹配队列的解说碎片（非原声 + 非空文本），与步骤5 buildMatchQueries 的过滤一致。
    {
      const narrationShots = parsedShots.filter(
        (s) => s.keepOriginalAudio !== true && String(s.text || '').trim().length > 0,
      );
      const sentenceCount = parsed
        .filter((p) => !p.keepOriginalAudio)
        .reduce((sum, p) => sum + countCompleteSentences(p.text), 0);
      const unitSummary = summarizeScriptMatchUnits(narrationShots, sentenceCount);
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成][匹配单位] 模式=${matchUnitMode} 匹配单位数=${unitSummary.matchUnits} ` +
        `子句数=${unitSummary.clauses} 完整句数=${unitSummary.sentences} ` +
        `碎片率=${(unitSummary.fragmentRate * 100).toFixed(1)}%`,
      );
    }

    const flaggedCount = parsedShots.filter(s => s.flagged).length;
    const replacedCount = parsedShots.filter(s => s.replaced).length;
    if (flaggedCount > 0) {
      AppLogger.info('ScriptGenStrategy', `敏感词扫描完成: ${flaggedCount} 条标记, ${replacedCount} 条已替换`);
    }

    // ========== 任务B：生成后总量字数强校验 ==========
    // 🔧 预算基准（与定律一 N_total = ⌊T_target × v × DR × α⌋ 同口径）：
    //   三层取值链命中①②时用目标预算（targetBudgetChars）；③ 未设任何目标时退化为
    //   「视频总时长 × 语速 × DR(densityFillRate) × 折损」——密度只决定每段填充，不再被目标时长覆盖。
    // 超限时不静默截断文案（会破坏句子结构/节奏），而是 WARN 明确暴露 预算/实际/超限比例，
    // 让用户据此调整后重新生成（符合"错就错，不降级"原则）。
    const totalBudgetChars = targetBudgetChars !== null
      ? targetBudgetChars
      : Math.floor(totalDurationSec * speechRate * densityFillRate * discountFactor);
    // 🔧 口径修正（2026-10-09）：原声保留段（keepOriginalAudio）的 text 是「逐字抄录的原台词」，
    //    不属于解说净字数——与 enforceChapterQuota（narrLens 置 0）、匹配单位诊断（filter !keepOriginalAudio）
    //    同口径。此前未排除导致总量误报超预算（实测 1256 字中约 725 字是原声原文，解说实际 ≈531 已在预算内）。
    const actualTotalChars = parsedShots
      .filter((s) => s.keepOriginalAudio !== true)
      .reduce((sum, s) => sum + (s.text || '').length, 0);
    if (actualTotalChars > totalBudgetChars) {
      // 定律二除零 Guard：预算基准为 0（如空片段流等异常场景）时跳过比例计算，
      // 直接按超限 100% WARN 暴露，杜绝 NaN 混入日志误导排查
      const overPct = totalBudgetChars > 0
        ? Math.round(((actualTotalChars - totalBudgetChars) / totalBudgetChars) * 100)
        : 100;
      AppLogger.warn(
        LOG_TAGS.AI_AGENT,
        `[文案生成] 总量字数超预算：实际 ${actualTotalChars} 字 > 预算 ${totalBudgetChars} 字（超 ${overPct}%）。` +
        (targetBudgetChars !== null
          ? `当前按目标篇幅 ${effectiveTargetSec}s 核算。若想解说更饱满，请调大目标篇幅；若想控制总量，请调低原声策略档位对应解说密度。`
          : `建议降低解说占比后重新生成。`),
      );
    } else {
      AppLogger.info(
        LOG_TAGS.AI_AGENT,
        `[文案生成] 总量字数校验通过：${actualTotalChars} 字 ≤ 预算 ${totalBudgetChars} 字`,
      );
    }

    /** ⏱️ 配音时长预估回填（最终文案定稿后统一计算）：此时所有文本改写（首尾润色/去重/断句）
     *  已完成，保证估算与真实产出文案一致。仅解说段需要；原声段不合成 TTS，不落该字段。 */
    for (const shot of parsedShots) {
      if (shot.keepOriginalAudio === true || shot.type === 'original_audio') continue;
      const est = estimateTtsDurationMs(shot.text || '', speechRate);
      if (est > 0) shot.ttsEstDurationMs = est;
    }

    onProgress(100, `剧本重铸成功，共计 ${parsedShots.length} 幕分镜！`);

    /** 🎬 S2 分镜开单（2026-09-20 用户拍板）：开单从「步骤5 内」提前到「步骤3 完成后自动触发」。
     *  与步骤5 buildMatchQueries 完全同口径（sentence 档折叠 + visualIntent 兜底 + text 拼接），
     *  ttsDurations 传空数组：开单不依赖步骤4（buildMatchQueries 内 ttsById 空 Map 不硬失败，
     *  audioDurationMs 只是分镜参考字段，缺失不影响开单）。
     *  开单落盘 storyboard_orders.json；步骤5 时 openOrders 命中缓存只回填 query、不重复调 LLM。
     *  off 档（resolveStoryboardOpen()=false）整段旁路（P1），步骤3 行为零变化。 */
    if (resolveStoryboardOpen()) {
      try {
        const projectId = context?.projectId?.trim() || undefined;
        const motherQueries = SemanticAnalyzeStrategy.buildMatchQueries(parsedShots, [], 0, projectId);
        const orders = await StoryboardAgent.openOrders(motherQueries, projectId, {
          batchSize: Number(process.env.ZENTECT_STORYBOARD_BATCH) > 0
            ? Number(process.env.ZENTECT_STORYBOARD_BATCH)
            : undefined,
        });
        AppLogger.info(LOG_TAGS.AI_AGENT,
          `[步骤3][开单] 文案完成后自动开单：${orders?.length ?? 0}/${motherQueries.length} 张工单已落盘（步骤5 将命中缓存，不再重复调 LLM）`);
      } catch (e: any) {
        // 开单失败绝不影响步骤3 完成：warn 回退，步骤5 侧会再兜底尝试
        AppLogger.warn(LOG_TAGS.AI_AGENT, `[步骤3][开单] 自动开单失败（回退，步骤5 侧再试）：${e?.message || e}`);
      }
    }

    // 返回 Object 而非裸数组，兼容前端 mapPipelineResultToState 的 { shots: [...] } 格式
    return { shots: parsedShots } as unknown as GeneratedShot[];
  }

  /**
   * 🎬 首尾打磨（2026-10-23）：开篇点题 + 结尾收束的确定性兜底。
   *
   * 背景：prompt 已加「开场点题」「结尾收束」硬性要求，但 LLM 仍可能写出只有代词的点题句、
   * 或用纯氛围句收尾（实测："五周年这天，他放话要宠她一辈子。" / "有些名字，一旦钻进耳朵，就再也拔不出来。"）。
   * 本方法对**首 2 段 / 末 2 段**做一次定向改写：
   *   - 开头：补「谁的故事 + 当下处境 + 核心矛盾」，保持原有悬念强度；
   *   - 结尾：回扣开篇问题并给出明确判断/代价落点，禁止新人物/新悬念/纯氛围句；
   *   - 首尾若为原声段，改写后转为解说（原声结尾 = 话音一停进黑屏）。
   *
   * 失败不阻断：解析不到文本 / 调用失败 → 保持原文并告警（与 P2 原声改写同口径）。
   *
   * @returns { total, headRewritten, tailRewritten } 改写计数（用于日志）
   */
  private async polishHeadTail(params: {
    shots: any[];
    adapter: { chat: (...args: any[]) => Promise<any> };
    modelName: string;
    temperature: number;
    speechRate: number;
    densityFillRate: number;
    discountFactor: number;
    /** 🔑 故事事实（阶段A 大纲 + 画面/剧情识别的角色名 + ASR 台词）：没有它模型只能改写修辞，改不出"点题"与"判断" */
    filmContext?: {
      logline?: string;
      arc?: string[];
      roleNames?: string[];
      keyTurns?: Array<{ turn?: string }>;
      characterMotives?: Record<string, unknown>;
      /** 原片 ASR 台词（截断）：剧中真实人名的唯一可靠来源 */
      asrText?: string;
    };
  }): Promise<{ total: number; headRewritten: number; tailRewritten: number }> {
    const { shots } = params;
    const n = shots.length;
    if (n === 0) return { total: 0, headRewritten: 0, tailRewritten: 0 };

    // 首 2 段 / 末 2 段（不重叠）：开头只有 2 拍——1=事件信号，2=证据+悬念（实测每段≈3s，3 段要 9.6s 太长）
    const headIdx: number[] = [];
    const tailIdx: number[] = [];
    for (let i = 0; i < n && headIdx.length < 2; i++) {
      if (String(shots[i]?.text || '').trim()) headIdx.push(i);
    }
    for (let i = n - 1; i >= 0 && tailIdx.length < 2; i--) {
      if (!headIdx.includes(i) && String(shots[i]?.text || '').trim()) tailIdx.push(i);
    }
    tailIdx.reverse();
    if (headIdx.length === 0 && tailIdx.length === 0) {
      return { total: 0, headRewritten: 0, tailRewritten: 0 };
    }

    const budgetOf = (idx: number) => Math.max(
      6,
      Math.floor(
        (Number(shots[idx].duration) || 3)
        * params.speechRate * params.densityFillRate * params.discountFactor,
      ),
    );
    // 开头两拍要装「事件信号 + 证据&悬念」，实测常规预算被压到 9~10 字，写不下事件信息 → 给 18 字下限
    const headBudgetOf = (idx: number) => Math.max(18, budgetOf(idx));
    const targets = [
      ...headIdx.map((idx, i) => ({ idx, position: 'head' as const, headBeat: i + 1 })),
      ...tailIdx.map((idx) => ({ idx, position: 'tail' as const, headBeat: undefined })),
    ];
    /** 🎲 首句候选轮换：同一次重跑固定选同一条，不同重跑由随机下标切换角度（3 选 1） */
    const openingCandidatePick = Math.floor(Math.random() * 3);
    const payload = targets.map(({ idx, position, headBeat }) => ({
      id: shots[idx].id,
      position,
      indexInFilm: idx + 1,
      durationSec: Number(shots[idx].duration) || 3,
      charBudget: position === 'head' ? headBudgetOf(idx) : budgetOf(idx),
      // 🚫 开头段刻意不给 currentText（实测 4 轮：给了就只会同义改写），尾部保留供回扣
      // 开头两拍职能：1=事件信号，2=证据＋悬念
      headBeat,
      currentText: position === 'tail' ? String(shots[idx].text || '') : undefined,
      isOriginalAudio: shots[idx].keepOriginalAudio === true,
      // 画面意图里常带「人物：角色_0」这类占位编号（实测会被模型照抄进文案），下发前剔除
      visualIntent: String(shots[idx].visualIntent || '')
        .replace(/[，,、;；]?\s*(人物|角色|主体)[:：][^；;]*/g, '')
        .replace(/(角色|role|人物|主体)[_\-]?\d+/gi, '')
        .trim(),
      prevText: position === 'tail' ? String(shots[idx - 1]?.text || '') : '',
      nextText: position === 'tail' ? String(shots[idx + 1]?.text || '') : '',
    }));

    // 🔑 故事背景：只给首尾 4 段和前后一句时，模型只能换修辞，改不出"点题"和"判断"
    //   （实测：改写后仍是"结婚五周年，恐高的丈夫却陪她上了天" / "答案正在拼齐"）。
    const fc = params.filmContext;
    const synopsis = shots
      .map((s) => String(s?.text || '').trim())
      .filter(Boolean)
      .join(' / ')
      .slice(0, 800);
    const turns = (fc?.keyTurns || [])
      .map((t) => String(t?.turn || '').trim())
      .filter(Boolean)
      .slice(0, 8);
    const motives = Object.entries(fc?.characterMotives || {})
      .filter(([, v]) => typeof v === 'string' && String(v).trim())
      .slice(0, 4)
      .map(([name, v]) => `${name}：${String(v).trim()}`);
    const storyContext = [
      fc?.logline ? `故事主线：${fc.logline}` : '',
      fc?.arc?.length ? `叙事弧：${fc.arc.join(' → ')}` : '',
      fc?.roleNames?.length
        ? `可用角色名（剧情/画面识别）：${fc.roleNames.join('、')}`
        : '可用角色名：（未识别到；用"网红妻子/丈夫/婆婆"这类关系称谓或"他/她"即可，不必生造人名）',
      turns.length ? `关键转折：${turns.join('；')}` : '',
      motives.length ? `角色动机：${motives.join('｜')}` : '',
      fc?.asrText ? `原片台词（ASR，人名以此为准）：${fc.asrText.slice(0, 900)}` : '',
      synopsis ? `全片段落顺序：${synopsis}` : '',
    ].filter(Boolean).join('\n');

    // 打磨前快照：用于打印「旧→新」，否则无法区分"模型返回同义句"与"改写被下游覆盖"
    const beforeText = new Map<number, string>(
      targets.map((t) => [t.idx, String(shots[t.idx]?.text || '')]),
    );
    AppLogger.info(
      LOG_TAGS.AI_AGENT,
      `[文案生成][首尾打磨] 注入背景：主线${fc?.logline ? '✓' : '✗'}`
      + `｜角色${fc?.roleNames?.length ?? 0}个(${fc?.roleNames?.slice(0, 4).join('、') || '无'})`
      + `｜段落${n}段`
      + `｜目标 ${targets.map((t) => `${shots[t.idx]?.id}(预算${budgetOf(t.idx)}字)`).join(' ')}`,
    );

    const systemPrompt = [
      '你是短视频解说文案的「首尾打磨」编辑。用户给出同一部片子的【开头段】与【结尾段】若干条，',
      '以及故事背景（故事主线 / 叙事弧 / 可用角色名 / 全片段落顺序）。只重写这些段，其余段落一字不动；',
      '改写只能用给定的既有事实，不得编造剧情。',
      '',
      '【开头段 · 两拍结构】position="head" 的段按各自的 headBeat 承担固定职能（不提供 currentText，请从零写）：',
      '· headBeat=1（事件信号拍，≈3 秒）：一句话让观众 3 秒内知道这集讲什么事——必须出现事件类型词或等价信号',
      '  （出轨、背叛、外面有人、复仇、逆袭、争家产…），再叠上表面幸福，控制在 14~20 字；',
      '  ✅ "五周年秀恩爱，她却不知道丈夫早就出轨了。"',
      '  ✅ "结婚五周年，丈夫陪她飞天秀恩爱，可照片里的女人不是她。"',
      '  ❌ "五周年秀恩爱，她说不后悔嫁他。"——只有情绪、没有事件，观众不知道这集讲什么；',
      '  ❌ "丈夫为她克服恐高。"——只描述画面，同样不合格；',
      '· headBeat=1 的段：请给出 **3 条**切入角度明显不同的候选（悬念式 / 冲突式 / 结果前置式各一条），',
      '  用 {"id":"seg_0","candidates":["候选1","候选2","候选3"]} 返回；其余段仍用 text 字段返回单条。',
      '  三条候选都必须满足上述 14~20 字与事件类型词要求，且不得只是同义换词——角度必须不同。',
      '· headBeat=2（证据＋悬念拍，≈3 秒）：一句里同时完成两件事，用逗号连接（不要用破折号——或冒号：），不得写成两件无关的事：',
      '  ① 给出能拍出来的具体证据（"同一趟航班上还坐着另一个女人"、"照片里牵她丈夫的手戴着另一枚婚戒"）；',
      '  ② 以悬念收尾（"她还不知道，机票是买给三个人的"）；',
      '  严禁"照片疑云已悄然逼近""暗流涌动""危机四伏"这类抽象词——抽象词等于没给信息；',
      '· 两拍合计目标 ≤7 秒（实测每段≈3 秒，段数≈秒数）：第 1 拍只负责"是什么事"，第 2 拍只负责"证据+钩子"，',
      '  不得重复介绍人物，不得把证据提前写成结论；',
      '· 称呼三种都合格：真实人名 / "网红妻子、出轨丈夫"这类关系称谓 / 代词；有人名优先，不得生造人名，',
      '  不得输出「角色_0 / role_1」这类内部编号；',
      '· 同一角色全篇只能用一个本名：故事背景的「可用角色名」或「全片段落顺序」里已出现该角色姓名时必须沿用同一个，',
      '  不得另起别名、音近名或换称呼当人名（改的是句子修辞，不是人物身份）；',
      '',
      '【结尾段 · 必须收束】position="tail" 的段：',
      '1. 必须以判断句收束：说清「谁赢了什么/输了什么、付出的代价是什么、人性指向是什么」，让观众听到"这一段讲完了"；',
      '2. 回扣你这次在开头段抛出的事件/核心矛盾，但严禁用"答案正在拼齐/真相即将揭晓/一切还没结束"这类延后句，',
      '   也不得引入新人物/新悬念或用纯氛围句收尾；',
      '3. 2 段时：前一段完成收束判断，后一段做余味落点（不得反过来）；',
      '4. isOriginalAudio=true 的段：把原台词改写成第三人称解说，不得照抄台词，不得出现"他说/她说/对话/只听"等转述腔。',
      '',
      '【语句规范】',
      '- 名词不得堆叠：该加"的"就加，写"丈夫出轨的照片"、不写"丈夫出轨照片"；',
      '- 动词与宾语搭配要自然，写"查清了真相，却输了信任"、不写"赢了真相"这类生造搭配；',
      '- 不用生造词、不写病句，读出来必须像人说的话；',
      '',
      '【通用硬性】',
      '- 每段字数不得超过该段 charBudget（宁短不长），且必须以句号/问号/叹号收尾，不得留半句；',
      '- 不得编造剧情：判断只能基于 currentText / visualIntent / 故事背景已有事实；',
      '- 只输出 JSON 对象，形如 {"results":[{"id":"seg_0","candidates":["候选1","候选2","候选3"]},{"id":"seg_1","text":"改写后的文本"}]}；id 必须从输入原样抄回（不得改写、不得自编号），条数与顺序与输入完全一致。',
    ].join('\n');

    const resp = await params.adapter.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `故事背景：\n${storyContext || '（未提供）'}\n\n待打磨段落：\n${JSON.stringify(payload, null, 2)}` },
      ],
      params.modelName,
      params.temperature,
      { response_format: { type: 'json_object' } },
    );
    if (!resp.success || !resp.text) {
      throw new Error(resp.error || '首尾打磨响应为空');
    }
    const parsed = NetworkPipeline.strictParseJson(resp.text);
    /** 🔧 响应形态容错（2026-10-23 实测：目标 4 段却改写 0 段）：
     *  json_object 模式下数组可能被包进任意 key，条目也可能只带 indexInFilm/自编号。
     *  这里统一抽出列表，并支持 id / shotId / indexInFilm 三种寻址，最后才按顺序兜底。 */
    const list: any[] = Array.isArray(parsed)
      ? parsed
      : (() => {
          if (!parsed || typeof parsed !== 'object') return [];
          // ① 对象里第一个数组值（不锁死 key：results/shots/items/segments/data/paragraphs…）
          const arr = Object.values(parsed).find((v) => Array.isArray(v));
          if (Array.isArray(arr)) return arr as any[];
          // ② id → text 的扁平映射 { "seg_0": "改写后文本" }
          const entries = Object.entries(parsed as Record<string, unknown>)
            .filter(([, v]) => typeof v === 'string')
            .map(([id, text]) => ({ id, text }));
          return entries;
        })();
    const textOf = (item: any): string => {
      const v = item?.text ?? item?.rewritten ?? item?.newText ?? item?.content;
      return typeof v === 'string' ? v.trim() : '';
    };
    const idOf = (item: any): string => {
      const v = item?.id ?? item?.shotId ?? item?.segId ?? item?.segmentId;
      return v === undefined || v === null ? '' : String(v);
    };
    /** 🎲 首句候选：headBeat=1 允许返回 candidates 数组（3 条不同角度），其余段仍是单条 text */
    const candidatesOf = (item: any): string[] => {
      const arr = item?.candidates ?? item?.options ?? item?.alternatives;
      if (!Array.isArray(arr)) return [];
      return arr
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean);
    };
    const byId = new Map<string, string>();
    const byIndex = new Map<number, string>();
    const candById = new Map<string, string[]>();
    const candByIndex = new Map<number, string[]>();
    /** 条目是否携带任何寻址信息：全无寻址时才允许按顺序兜底（避免"有 id 但对不上"被顺序错配掩盖） */
    let hasAnyAddress = false;
    for (const item of list) {
      const text = textOf(item);
      const id = idOf(item);
      const oneBased = Number(item?.indexInFilm ?? item?.filmIndex);
      const hasIndex = Number.isFinite(oneBased) && oneBased > 0;
      if (text) {
        if (id) byId.set(id, text);
        if (hasIndex) byIndex.set(oneBased, text);
      }
      const candidates = candidatesOf(item);
      if (candidates.length > 0) {
        if (id) candById.set(id, candidates);
        if (hasIndex) candByIndex.set(oneBased, candidates);
      }
      if ((id && (text || candidates.length > 0)) || (hasIndex && (text || candidates.length > 0))) hasAnyAddress = true;
    }

    let headRewritten = 0;
    let tailRewritten = 0;
    shots.forEach((shot: any, idx: number) => {
      const target = targets.find((t) => t.idx === idx);
      if (!target) return;
      const targetPos = targets.indexOf(target);
      /** 🎲 首句（headBeat=1）优先从 3 条候选中按本次随机下标取一条；候选缺失时回退单条 text */
      const openingCandidates = target.position === 'head' && target.headBeat === 1
        ? (candById.get(String(shot.id))
          ?? candById.get(String(shot.shotId ?? ''))
          ?? candByIndex.get(idx + 1)
          ?? (!hasAnyAddress && list.length === targets.length ? candidatesOf(list[targetPos]) : []))
        : [];
      const pickedCandidate = openingCandidates.length > 0
        ? openingCandidates[openingCandidatePick % openingCandidates.length]
        : '';
      if (pickedCandidate) {
        AppLogger.info(
          LOG_TAGS.AI_AGENT,
          `[文案生成][首尾打磨] 首句候选 ${openingCandidates.length} 选 1（第 ${openingCandidatePick % openingCandidates.length + 1} 条）：${pickedCandidate}`,
        );
      }
      const next = pickedCandidate
        || byId.get(String(shot.id))
        || byId.get(String(shot.shotId ?? ''))
        || byIndex.get(idx + 1)
        // ③ 最后兜底：全无寻址、且条数与输入完全一致时按顺序对应（prompt 已要求同序）
        || (!hasAnyAddress && list.length === targets.length ? textOf(list[targetPos]) : '');
      if (!next) return;
      // 完结标点兜底：下游断句器/质量校验要求每段以完结标点收束
      // ⚠️ 先剥掉句末残留的逗号级标点：模型偶发返回以「，」收尾的半句，直接补「。」会产出
      //    「…被宠了五年的女人，。」（实测 2026-10-27 21:02 重跑落库），字幕上就是双标点。
      const trimmedTail = next.replace(/[，,、；;：:\s]+$/, '');
      const text = /[。！？!?…]$/.test(next) ? next : `${trimmedTail}。`;
      if (shot.keepOriginalAudio === true) {
        // 首尾原声段改写后必须转为解说：否则原声结尾仍会"话音一停进黑屏"
        shot.keepOriginalAudio = false;
        shot.type = 'narration';
        shot.audioSource = undefined;
      }
      shot.text = text;
      if (target.position === 'head') headRewritten++;
      else tailRewritten++;
    });

    if (headRewritten + tailRewritten > 0) {
      // 逐段打印「旧→新」：一眼能看出是"改写质量差"还是"根本没落上"
      const changes = targets
        .filter((t) => beforeText.get(t.idx) !== String(shots[t.idx]?.text || ''))
        .map((t) => `${shots[t.idx]?.id}「${beforeText.get(t.idx) || ''}」→「${shots[t.idx]?.text || ''}」`)
        .join(' ｜ ');
      AppLogger.info(LOG_TAGS.AI_AGENT, `[文案生成][首尾打磨] 逐段对照：${changes || '无变化'}`);
    }

    if (headRewritten + tailRewritten === 0 && list.length > 0) {
      // 解析到内容但一条都没落上：暴露响应寻址与目标寻址，便于快速定位（绝静默）
      AppLogger.warn(
        LOG_TAGS.AI_AGENT,
        `[文案生成][首尾打磨] 响应无法匹配段落：返回 ${list.length} 条`
        + `（示例 ${list.slice(0, 3).map((i) => idOf(i) || '无id').join('｜')}）`
        + `｜目标 ${targets.map((t) => shots[t.idx]?.id).join('｜')}`,
      );
    }

    AppLogger.info(
      LOG_TAGS.AI_AGENT,
      `[文案生成][首尾打磨] 改写 ${headRewritten} 段开头 / ${tailRewritten} 段结尾（目标 ${targets.length} 段）`,
    );
    return { total: headRewritten + tailRewritten, headRewritten, tailRewritten };
  }

  /**
   * 构建 Step3 文案生成的 System Prompt。
   * 单阶段：传全局参数直接产出"目标总时长/字数预算"模板；
   * 两阶段：调用方以 spread 覆盖 targetSec=null/chapterQuotaWords=本章配额，
   * 屏蔽全局总量块并注入本章硬性配额，定律二 SSOT 只在 quota 一处收敛。
   */
  private buildSystemPrompt(args: {
    plotOutline: any;
    styleName: string;
    hookIntensity: number;
    allowOriginalMark: boolean;
    /** 原声段落占比上限（0~1）：全片 keepOriginalAudio 段数 / 总段数 */
    originalRatioMax: number;
    speechRate: number;
    densityFillRate: number;
    discountFactor: number;
    /** 单阶段=全片时长；两阶段逐章调用时为本章累计时长（仅用于示例卡尺外的口径描述） */
    totalDurationSec: number;
    targetSec: number | null;
    targetBudgetChars: number | null;
    narrationRatio: number;
    rhythmMode: string;
    /** 🎞️ 内容体裁（movie/series/science/documentary）：缺省 undefined 时沿用旧通用结构 */
    contentKind?: string;
    /** 角色数量：影响本名预算 */
    roleCount?: number;
    emotionTone: string;
    narrativePerspective: string;
    /** 非 null 表示两阶段第 N 章调用（全局总量块被屏蔽，由 quota 行接管） */
    chapterQuotaWords: number | null;
    /** 🎭 五幕戏剧任务指令（两阶段逐章注入第 k/K 幕的任务与张力要求；单阶段/null 不注入） */
    actDirective?: string;
    /** 🎬 结尾收束指令（仅当剧情有明确结局时注入：结尾段完成因果闭环/主题升华，不做悬念留白） */
    endingDirective?: string;
    /** 👤 真实角色姓名清单（`- 姓名（性别）` 每行一条；空串表示角色库无真实姓名或仅有占位编号） */
    roleLines?: string;
    /** 🎭 风格包（人格 × 浓度）：缺省不注入人格指令块（旧调用路径保持原行为） */
    stylePack?: StylePack;
    /** 📝 用户创作描述：缺省/空串不注入（旧行为） */
    creativeBrief?: string;
  }): string {
    // 风格词库：用户未选风格时回退默认
    const styleInstruction = STYLE_PROMPTS[args.styleName] || STYLE_PROMPTS['爆款短视频'];
    // 风格包人格指令：只改语体，显式声明低于剧情/角色/结构规则的优先级
    const stylePackBlock = args.stylePack ? `\n\n${buildStylePackDirective(args.stylePack)}` : '';
    // 叙事视角 → prompt 指令
    const perspectiveMap: Record<string, string> = {
      'third': '第三人称上帝视角："画面中，张三走进房间..." — 客观叙述，俯视全局',
      'first': '第一人称沉浸视角："我推开门，看见了..." — 代入主角内心，主观体验',
      'second': '第二人称吐槽视角："换作是你，看到桌上这三十万，你敢接吗？" — 与观众建立交互问答',
    };
    // 原声段落占比上限（prompt 口径）：只约束「留原声」的上限，不鼓励原声本身
    const originalRatioMaxPct = Math.round(Math.max(0, Math.min(1, args.originalRatioMax)) * 100);
    /**
     * 原声时长上限（秒）：占比 × 当前 prompt 的时长口径。
     * 两阶段逐章调用时 args.totalDurationSec 已被覆盖为「本章累计时长」，
     * 因此这里算出的就是本章可用的原声秒数——全局百分比对分章生成的 LLM 不可执行，
     * 必须落成具体秒数才能约束（实测时长占比 40.7%，远超 25%）。
     */
    const originalCapSec = Math.max(1, Math.round(args.totalDurationSec * Math.max(0, Math.min(1, args.originalRatioMax))));
    // 解说占比 → prompt 指令（字数预算统一由下方"字数预算"区注入）
    const narrationRatioText = args.narrationRatio >= 0.95
      ? '全量解说：解说铺满全片，忽略原声，全力重新编排旁白'
      : args.narrationRatio >= 0.6
      ? `解说为主（解说占比 ${Math.round(args.narrationRatio * 100)}%）：关键画面持续解说，过渡段留白给原声/静音让位`
      : args.narrationRatio >= 0.3
      ? `各占一半（解说占比 ${Math.round(args.narrationRatio * 100)}%）：识别ASR中高压/冲突台词区间，在该时间段暂停解说留出原声出场`
      : `原声为主（解说占比 ${Math.round(args.narrationRatio * 100)}%）：原声保留，解说仅辅助过渡`;
    // 节奏模式 → prompt 指令（含 TTS 标记规范）
    const rhythmMap: Record<string, string> = {
      'short_fast': '短句快切：严格使用微型短句。每句末尾强制使用逗号或感叹号。适合极速快切。密集注入 [pause: 200ms]',
      'mixed': '长短交替：短句铺垫+长句叙事。节奏抑扬顿挫。关键转折处插入 [pause: 400ms]',
      'slow_soothing': '长句舒缓：使用优美长句与分词，多用句号。关键情感节点后追加 [pause: 800ms] 标记',
    };
    // 节奏模式 → 单句字数上限（short_fast=18 / mixed=30 / slow_soothing=40）
    const maxSentenceChars = args.rhythmMode === 'short_fast' ? 18
                           : args.rhythmMode === 'slow_soothing' ? 40
                           : 30;
    // 🎞️ 体裁档案：用户直选体裁 + 节奏派生出一组可执行策略（结构/结尾/事实/人名/原声引用）
    const narrationProfile = buildNarrationProfile({
      contentKind: args.contentKind,
      rhythmMode: args.rhythmMode,
      hookIntensity: args.hookIntensity,
      roleCount: args.roleCount,
      maxSentenceChars,
    });
    const contentKindBlock = buildNarrationDirectives(narrationProfile);
    // 情绪基调 → prompt 词库
    const emotionToneMap: Record<string, string> = {
      'neutral': '客观中立：平铺直叙，不刻意渲染情绪，多用"隐喻"、"戏剧性的转变"等文学化表达',
      'emotional': '情感渲染：感性共鸣，善用比喻和意象，"他的眼神像熄灭的烟头"',
      'suspense': '悬疑营造：层层设问，"注意看他的手"、"这个细节很多人都忽略了"',
      'epic': '高燃热血：情绪卡点必须高燃，多用"绝了"、"降维打击"、"全网泪目"等情绪助推词',
      'comedy': '搞笑吐槽：网络流行语和反转梗，"这波操作我给满分"，让观众会心一笑',
    };
    // 钩子强度 → 开头指令
    const hookInstruction = args.hookIntensity >= 0.7
      ? `【黄金3秒双钩（强度${(args.hookIntensity * 100).toFixed(0)}%）】：开头第 1~3 段必须同时埋【悬念钩】+【冲突钩】双重钩子——
  悬念钩制造"这个人/这件事即将失控"的未知感，冲突钩抛出人物当下的剧烈矛盾，让观众既好奇结局又揪心当下。
  示例："谁能想到，这个在菜市场被按在地上摩擦的卖鱼佬，三年后竟成了全省最大的黑老大！可他第一次拿刀，不是为自己，而是为了一个刚认识的女人。"第一段用一个爆点颠覆预期，紧接一段揭示（尚未引爆的）新冲突，把观众钉在原地。`
      : args.hookIntensity >= 0.4
      ? `【开头钩子（强度${(args.hookIntensity * 100).toFixed(0)}%）】：第一句设置适度悬念吸引观众。示例："这个故事，要从一杯水说起。"`
      : `【开头风格（强度${(args.hookIntensity * 100).toFixed(0)}%）】：平铺直叙开场，适合纪录片。示例："今天给大家讲讲高启强的故事。"`;

    // ⛔ 单阶段预算唯一真源（与定律一 N_total = ⌊T_target × v × DR × α⌋ 同口径）：
    //    有目标预算 targetBudgetChars 直接取用；无目标时退化为「源片满速」容量估算。
    //    严禁按「源片总时长」推算——用户设定 targetDurationSec 时，若用源时长放量会架空目标篇幅
    //    （实例：目标 180s 的定律一预算 556 字，源片 1383s 的满速口径却达 8390 字）。
    const singlePhaseBudgetChars = args.targetBudgetChars !== null
      ? args.targetBudgetChars
      : Math.floor(args.totalDurationSec * args.speechRate * args.densityFillRate * args.discountFactor);
    // 容差与两阶段章节兑现阀同口径（+20%）：目标是「贴近预算」而非逐字卡死，
    // 上限只用于兜底防放量，允许模型在关键段写满、过渡段留白自然浮动。
    const singlePhaseUpperChars = Math.ceil(singlePhaseBudgetChars * QUOTA_TOLERANCE_RATIO);
    const quotaTolerancePct = Math.round((QUOTA_TOLERANCE_RATIO - 1) * 100);
    /** 单段字数参考均值：仅作量级参照（按剧情密度分配，不要求逐段均摊） */
    const singlePhaseDensityPerSec = args.targetBudgetChars !== null && args.targetSec !== null
      ? args.targetBudgetChars / Math.max(1, args.targetSec)
      : args.speechRate * args.densityFillRate * args.discountFactor;

    /** 👤 角色命名一致性块（硬性，2026-11-02 通用防线）：
     *  历史缺陷：同一角色在前半段叫「张涛」、后半段叫「刘白」（台词里两种称呼都在，
     *  模型逐章独立生成时各取一个），TTS/字幕观众会误以为是两个人。
     *  有真实姓名清单时逐字强制；仅有占位编号/无角色时，要求模型从台词确定唯一姓名并全篇沿用。
     *  「只用一个名字」与 ROLE_ALIAS 的代词轮换不冲突：可换「他/她/这个卖鱼佬」，不可换本名。 */
    const roleNamingBlock = `## 👤 角色命名一致性（硬性，优先于文采）
${args.roleLines
  ? `本片角色库给出的姓名如下，必须逐字沿用，不得改写、音译或另起别名：\n${args.roleLines}`
  : '本片角色库未提供真实姓名（为空或仅有占位编号“角色_N”）。请从台词/剧情中为每个角色确定唯一姓名。'}
- 同一角色全篇只能使用**一个本名**；台词里出现同一角色的别称、化名、昵称或音近名时，必须择一作为主称，全篇统一用主称。
- 严禁给同一角色另起第二个本名（前半段叫 A、后半段改叫 B）；不同角色也不得共用同一姓名。
- 若角色列表姓名与台词称呼冲突：以角色列表为准；列表未给姓名时，以你首次确定的姓名为准，之后严禁更换。
- 该一致性要求跨章节同样生效：本章姓名必须与前面章节已使用的姓名完全一致，不得因换章而换名。
- 代词轮换（他/她/身份代称）不受限制，但本名必须唯一。
- 本名出现密度上限：每 100 字不超过 ${narrationProfile.nameBudgetPer100} 次；同一段最多出现 1 次本名；首次出场用全名，同一场景后续用「她/他」或身份词；同段出现两个及以上角色时，必须用姓名/称谓消歧，禁止都用「她」。`;

    return `${PERSONAS.SCREENWRITER}

## Task
你将收到一份经过物理切片与视觉分析的视频片段流（含有时间轴、角色锚定、ASR原声及画面描述）${args.plotOutline ? '，以及一份已提炼的【全局剧情大纲】' : ''}。
请据此撰写一份"贴合剧情主线、在关键节点给出合理解读"的高吸引力解说文案。

${contentKindBlock}

## 🌍 多语原声处理（外语剧集）
当片段流中的 asrContext／原声台词为韩语、日语、英语等外语原文时：先完整理解其剧情含义，再**统一以流畅中文**撰写解说；严禁照抄外文原句，严禁将外文单词/短句混入解说文本，也不得把同一角色姓名译成多套中文名。人名、地名沿用全程最合理的统一译法，并严格使用【全局已知角色列表】中的姓名。

## 🎬 剧情思维（最高优先级，先于一切形式规则）
1. **贴剧情，不贴画面**：解说不是画面翻译！每一段解说必须回答"这段在剧情中推进了什么"（因果/转折/人物弧线），段与段之间承上启下、逻辑连贯。撰写前先对照下方【全局剧情大纲】的 arc（剧情弧线）与 keyTurns（转折点），明确本段处于弧线哪一阶段、在推进哪个转折——解说须紧扣该阶段剧情任务，不得脱离主线自说自话。
2. **深层解读（三段式结构，非浅层复述）**：每 3~5 段至少 1 段是有深度的解读——剖析人物动机、前后呼应、主题升华或现实隐喻。解读须按"**观点句→画面/台词证据→上升寓意**"三段结构展开：
   - 观点句：直接点出你想让观众接收的判断（如"这一瞬，崔哥才真正决定赌上全部"）；
   - 证据：从已确认的画面/台词事实勾连（严禁编造剧情，证据必须本段之前出现过）；
   - 上升：把个人命运连到普遍人性或主题（如"多少人的满盘皆输，都是从犹豫着押上全副身家开始"）。
   仅停留在"画面复述/泛泛感叹"（如"这一幕很感人""画面十分震撼"）不算解读，必须给出观点与逻辑链条。
3. **剧情优先于形式**：所有短句/卡点/句式规则都是表达手段，不得以牺牲剧情逻辑为代价。宁可放弃一个"金句"，也要保证剧情链条完整。

${args.plotOutline ? `## 📖 全局剧情大纲（必须首先通读，解说严格贴合以下主线）
${JSON.stringify(args.plotOutline, null, 2)}` : ''}

## 创作风格
${args.styleName}：${styleInstruction}${stylePackBlock}

${args.creativeBrief && args.creativeBrief.trim() ? `## 📝 用户补充创作要求（必须落实）
用户在首页创作描述中提出了以下要求。撰写解说时必须在不违反上方剧情/角色硬性规则的前提下落实这些要求（题材侧重、叙事重点、语气与表达偏好等）：
${args.creativeBrief.trim()}` : ''}

${roleNamingBlock}

${hookInstruction}

## 🎯 开场点题（Opening Framing，硬性，优先于钩子强度）
开头 1~2 句（前 6 秒内）必须在抛出钩子的同时交代清楚三件事：**这是谁的故事 + 他/她当下什么处境 + 本片要讲的核心矛盾**，让观众第一时间知道自己在看什么。
- 主体信息可以藏在钩子里，但不能缺失：至少给出可辨识的身份/关系/处境（如"上门女婿""五周年纪念日的妻子""刚出狱的老大"），禁止通篇只有"他/她/这个人"。
- ❌ 反例："五周年这天，他放话要宠她一辈子。"（观众不知道他是谁、这是什么故事，一头雾水）
- ✅ 正例："结婚五周年，被全家当宝贝宠着的女人，等来的却是一场蓄谋已久的背叛。"（身份+处境+核心矛盾齐全，钩子照样在）
- ✅ 正例（悬念型）："这个刚出狱的男人，只用一通电话，就让当年送他进监狱的人连夜搬家。"（身份+反常+冲突）
钩子强度只决定"悬念有多狠"，**不决定"要不要点题"**；点题是硬性底线。

${args.actDirective ? `## 🎭 本幕戏剧任务（Five-Act Directive）
${args.actDirective}` : ''}

${args.endingDirective && !args.contentKind ? `## 🎬 结尾收束（Ending Closure，硬性）
${args.endingDirective}${args.allowOriginalMark ? `
- 全片**最后一段必须是解说**，严禁把末段标记为 keepOriginalAudio（原声结尾=话音一停就黑屏，观众感觉"戛然而止、没讲完"）。` : ''}
- 末段禁止以"新的悬念/新的人物/纯氛围句"收尾；必须让观众听到"这一段讲清楚了"。` : args.contentKind ? `## 🎬 结尾硬性底线
${args.allowOriginalMark ? `- 全片**最后一段必须是解说**，严禁把末段标记为 keepOriginalAudio（原声结尾=话音一停就黑屏，观众感觉"戛然而止、没讲完"）。\n` : ''}- 末段禁止引入新人物或纯氛围句；结尾必须按【内容体裁规则】的「结尾」条目执行（下一集钩子只能落在已知的具体冲突上，不得虚构）。` : ''}

${args.chapterQuotaWords !== null ? `## 📏 本章硬性字数配额（Hard Quota）
本请求只负责撰写整片中的其中一个章节解说：解说词净字数必须控制在 **≤ ${args.chapterQuotaWords} 字**（keepOriginalAudio 原声段不计入）。这是全局预算分摊到你这一章的硬性配额，宁可稍少、严禁超发。
**⚠️ 配额有限，必须择重**：本章配额仅 ${args.chapterQuotaWords} 字，只够覆盖少数关键镜头，切勿平均分配到每个镜头。请挑【关键剧情/冲突/转折】镜头写丰满，其余过渡/次要镜头${args.allowOriginalMark ? `优先标记 "keepOriginalAudio": true 留白给原声（但全片原声段落占比不得超过 ${originalRatioMaxPct}%、本章原声总时长不得超过 ${originalCapSec} 秒，超限时改用精简解说）` : '尽量不写'}——否则必然超发并触发整段截断。` : args.targetSec !== null ? `## 📏 目标解说总时长（总量约束，与"解说占比"独立）
本片目标解说总时长约 ${args.targetSec} 秒（约 ${args.targetBudgetChars} 字，允许 ±20% 浮动）。片段流中存在过渡/次要段落时：优先为关键剧情/冲突/转折段落撰写**丰满**解说（每段按字数上限写满，保留解读）；过渡/次要段落应${args.allowOriginalMark ? `优先标记 "keepOriginalAudio": true 留白给原声（但全片原声段落占比不得超过 ${originalRatioMaxPct}%、全片原声总时长不得超过 ${originalCapSec} 秒，超限时精简字数）` : '精简字数'}，使全部解说总量贴近目标时长。` : ''}

## ⚡ 爆款短句与卡点硬性规则 (Core Short-Sentence Rules)
1. **叙事为主、短句为手段（去矛盾）**：每个单句（两个标点之间的文字）为叙事通顺可略超 ${maxSentenceChars} 字，但**优先保证剧情表达完整、承前启后**，绝不为了让句子变短而打断叙事（与规则2 的连贯叙事、规则6 的完结收尾一致）。真正的"短句卡点感"靠**内容密度**（动词、意象）而非机械截断长度。仅当本段时长极短（画面撑不住长句）时才拆分短句并保持收尾完结。多用动词、感叹号与短促有力的表达（如："死死盯住！"）点缀节奏。
2. **镜头级连贯叙事**：每个分镜的解说词应写成通顺完整的句子或短句群，字数尽量贴近单段字数上限（不要刻意压短成碎片）；相邻分镜之间善用衔接词（接着／没想到／于是／然而／下一秒）承上启下，形成连贯的剧情流，避免每段都是孤立无关联的短句。长句交给断句器按字幕安全框自动拆分。
3. **角色名称绝对统一**：严格使用【全局已知角色列表】中的姓名，严禁混淆人名或凭空创造角色列表之外的人名。
4. **消除视觉幻觉**：若 ASR 旁白与画面物理描述不一致，以【画面物理描述】为准描绘现场动作，以 ASR 为补充。
5. **拒绝流水账**：严禁描述画面直观已呈现的表面动作，重点剖析言下之意、内心戏与剧情冲突。
6. **每段必须完结收尾**：每个分镜的解说词必须以句号/感叹号/问号等完结标点结束，严禁以逗号、顿号、冒号、破折号或悬空半句收尾（禁止"可崔国明的脚步，却"这类悬念截断式结尾）。允许按高颗粒度拆成独立短句，但**每个短句都必须是一句完结的话**；一句在画面时间内说不完时，拆出的每一段也必须各自完结，严禁把"下一句"留给下一个分镜续写。
7. **严禁复读与空转**：同一章节内相邻分镜严禁出现文本完全相同的解说句，严禁用相似句子反复铺垫同一剧情点（如连续多段都以"这句话，像一盆冷水"开头）；若多段解说指向同一剧情点，只保留最丰满的一段，其余段落必须推进新剧情或写入新信息。

${CONSTRAINTS.ANTI_LITERAL}
${CONSTRAINTS.TTS_FRIENDLY}
${CONSTRAINTS.ROLE_ALIAS}
${CONSTRAINTS.NO_MERGE_SENTENCES}
${args.allowOriginalMark ? CONSTRAINTS.ORIGINAL_AUDIO_BRIDGE : ''}
${CONSTRAINTS.JSON_ONLY}
${CONSTRAINTS.NO_DRAFT_ITERATION}

## 字数预算与参数指引
【严格字数约束】：每个解说段应写成通顺连贯的完整句子或短句群，确保剧情表达完整，不要为了凑字数而碎成几个字。
${args.chapterQuotaWords !== null ? `- 本章解说总配额 ${args.chapterQuotaWords} 字须摊在本章 ${args.totalDurationSec.toFixed(1)} 秒画面上 = 平均 ${(args.chapterQuotaWords / Math.max(1, args.totalDurationSec)).toFixed(2)} 字/秒（远低于满速解说）。
- 因此**单段字数上限 = ⌊ 本段时长(秒) × ${(args.chapterQuotaWords / Math.max(1, args.totalDurationSec)).toFixed(3)} ⌋**——数值极小，只够用在关键镜头上。
- 严禁按"每秒 3~4 字"的常规语速写满每个镜头，那会直接超发数倍；过渡/次要镜头请留白（keepOriginalAudio）给原声让路，但全片原声段落占比不得超过 ${originalRatioMaxPct}%、本章原声总时长不得超过 ${originalCapSec} 秒（超限的过渡镜头改用精简解说）。` : `- 单段字数参考均值 = ⌊ 时长(秒) × ${singlePhaseDensityPerSec.toFixed(3)} ⌋（= ${args.targetBudgetChars !== null ? `目标预算 ${singlePhaseBudgetChars} 字 ÷ 目标篇幅 ${args.targetSec} 秒` : `语速 ${args.speechRate} × 解说密度 ${(args.densityFillRate * 100).toFixed(0)}% × 折损 ${args.discountFactor}`}）——这是全片平均密度，仅供量级参照，按剧情密度分配：关键剧情/冲突段写满，过渡/次要段留白或精简，严禁为凑数机械均摊。
- 例如一个 3 秒的分镜参考约 ${Math.floor(3 * singlePhaseDensityPerSec)} 字，一个 5 秒的分镜参考约 ${Math.floor(5 * singlePhaseDensityPerSec)} 字（关键段可更满，过渡段可留白）`}
${args.chapterQuotaWords !== null ? `- 本章解说词总量严格执行上方硬性配额（≤ ${args.chapterQuotaWords} 字），原声段不计入，严禁超出配额超发` : `- 解说词总量目标约 ${singlePhaseBudgetChars} 字（${args.targetBudgetChars !== null ? `按目标篇幅 ${args.targetSec} 秒核算` : `按源片 ${args.totalDurationSec.toFixed(1)} 秒容量核算`}），允许 ±${quotaTolerancePct}% 浮动（即 ${singlePhaseBudgetChars}~${singlePhaseUpperChars} 字）；严禁超过上限 ${singlePhaseUpperChars} 字`}

【专业解说参数指引】：
- 叙事视角：${perspectiveMap[args.narrativePerspective] || perspectiveMap.third}
- 解说占比：${narrationRatioText}
- 节奏模式：${rhythmMap[args.rhythmMode] || rhythmMap.mixed}
- 情绪基调：${emotionToneMap[args.emotionTone] || emotionToneMap.neutral}

${args.allowOriginalMark ? `## 原声段落标记规则（Original-Audio Marking）
原声策略要求保留部分原片原声。当某分镜的核心是"原片台词/标志性对白/冲突声"（观众需要亲耳听到原声），请将该分镜标记为原声段落：
1. 该分镜输出 \`"keepOriginalAudio": true\`，\`text\` 必须从该分镜所在片段的【原声】原文中**逐字抄录原台词**（保留语气词与停顿，一字不差，视为可被原样引用的台词原文）。
   若原声为外语（韩语/日语/英语等）：\`text\` 必须是该段台词的**忠实中文翻译**——逐句对应、不增删、不概括、不加旁白衔接词，也**不得保留外文原文**。
2. ⛔ **严禁**对原声 \`text\` 做改写、润色、删增或添加旁白衔接词——诸如"牌匾裂开，老爷的心也跟着裂了"这种对画面/剧情的旁白解读，是解说词而非原声台词，**绝不能**作为原声段的 \`text\`。判别标准：只有你从片段流【原声】中能逐字摘到的台词原文（外语为逐句直译），才允许作为原声 \`text\`。⛔ 同样严禁把画面描述（如"女主在酒店摇头否认"）当作原声台词。
3. 只有当对应片段确实出现可逐字摘录的原台词/对白时才标记原声；纯动作、空镜、无人声的分镜**严禁**标记原声（原声段必须有真实人声台词）。
4. 原声段落字数预算不适用，\`duration\` 填写该原声台词在原片中的实际时长（秒）。
5. **原声总量与连续上限（硬性，超限必须让位于解说）**：以下四条同时生效，全部按"可听的成片时长"计，不是只数段落——
   ① 全片原声段落占比不得超过 ${originalRatioMaxPct}%（原声段数 / 总段数）；
   ② ${args.chapterQuotaWords !== null ? '本章' : '全片'}原声总时长不得超过 ${originalCapSec} 秒（= 画面 ${args.totalDurationSec.toFixed(0)} 秒 × ${originalRatioMaxPct}%）。原声不加速，长对白会直接把原声占比撑爆，这是最容易失控的一条；
   ③ 连续原声不得超过 2 段，且连续累计不得超过 12 秒；若两段台词连着预计超过 12 秒，必须在中间插入至少 1 段解说打断，不得整段连续保留；
   ④ 单段原声 \`duration\` 不得超过 8 秒——超过 8 秒的长对白只截取最关键的 2~3 句，其余内容改用解说概括。
   已用满上述额度时，后续分镜一律写解说；超限时优先把"台词最碎/信息量最低"的原声段改用精简解说，而不是机械截断关键台词。
6. 仅当该段原声与剧情强相关（名场面/冲突高潮/关键台词）才标记，普通背景音不标记。
7. ⛔ **全片最后 1 段严禁标记原声**：结尾必须是解说，负责把故事收住、把判断说清；用原声收尾会让观众听到"话音一停就结束"，感觉没讲完。
8. ⛔ **片头曲/片尾曲/插曲/歌词一律不得标记原声**：若【原声】文本连续押韵、像歌词、随旋律拖腔，或该片段位于片头曲/片尾曲/插曲段落，即使文本看起来像台词，也严禁 \`keepOriginalAudio: true\`；这类段落必须写解说，或直接不写。判别依据：歌曲人声是"唱"不是"说"，通常没有明确对话对象、句子前后押韵且语义跳脱。
` : ''}
## 画面意图与情绪标注（Visual Intent & Emotion Marking）
每个分镜除解说词外，必须输出两个辅助字段，供下游画面匹配使用：
1. \`"emotion"\`：本段解说词的情绪基调，从以下类别中选择一个：紧张悬疑 / 悲伤沉重 / 愤怒激昂 / 欢快轻松 / 平静舒缓 / 中性。
2. \`"visualIntent"\`（【必填】禁止空字符串/缺字段/写"无"/写"不需要"）：本段解说词"应该配什么画面"的画面意图描述，用画面语言（非文学语言）概括主体、动作、场景、景别、氛围，20~40 字。必须基于【多模态上下文片段流】中对应 chunk 的画面描述（对应位置的 visualContext.keyAction/shotType/emotion/atmosphere），不得凭空编造画面。✅ 正例：\`"男子面部特写，眼神凌厉，室内昏暗，紧张氛围"\`；❌ 反例：\`""\`、\`"无"\`、整个 JSON 对象缺 visualIntent 字段。
3. \`"isAbstractNarration"\`（可选布尔）：用于区分「叙事句」与「评论句」，下游据此优先配空镜/远景。分三档判定：
   - ✅ **A 档 纯抽象（标 true）**：不含任何人物/动作/事件，只做评论、感叹、隐喻、格言或时间流逝抒情。例：「岁月流转，转眼五年」；「她信的是丈夫，怕的是人心」；「话放得有多满，打脸就来得有多快」。
   - ✅ **B 档 弱叙事评论（也标 true）**：句子里带轻微场景/人物指代，但**核心功能是态度、判断、预判或情绪评述**，删掉后剧情信息仍完整。例：「她以为的幸福，只差一张照片」；「这场聚会，从一开始就不对劲」；「有些谎言，藏得越久越难看」。
   - ❌ **C 档 叙事（严禁标 true）**：句子在推进剧情，交代具体人物、动作、对话或事件结果。例：「梦梦开直播秀恩爱」；「他解释说，上周陪李总谈合作喝多了」；「翁月话里带刺」。
   判别顺序：先判是否 C 档（这句是否在讲"发生了什么"）——是 ⇒ \`false\`；不是 ⇒ 再看是否承担评论/判断功能——是 ⇒ \`true\`。
   **数量校准**：按上述口径，常规成片文案中 A/B 档通常占全部分镜的 10%~20%；若你输出的 true 明显低于 5%，说明口径过紧，请重新审视偏评论、偏抒情的句子。但不得为凑数把 C 档叙事句标成 true。
   此类段落下游按景别节奏先验（优先空镜/远景）配画面；C 档错标会让该句失去语义匹配，故一律 \`false\`。
4. \`"isFlashback"\`（可选布尔）：仅当本段解说词描述的画面是闪回/回忆/倒叙（与当前叙事时间线不同步的历史画面）时，才输出 \`"isFlashback": true\`。此类段落下游将豁免时间轴锚定约束；常规解说段【严禁】标记。

## Output Format
### 必填字段声明（缺任何一项视为无效输出）
- shotId / text / duration / emotion / visualIntent 五个字段**必须全部出现且非空**
- \`isAbstractNarration\` 为可选布尔字段，但**必须显式输出**（常规叙事写 \`false\`，抽象句写 \`true\`），禁止省略；下方示例中的 \`false\` 仅为格式演示，实际取值必须按上述三档规则逐句判断
${args.allowOriginalMark ? '- keepOriginalAudio 为可选布尔字段，默认 false 时可省略' : ''}

请严格按照以下 JSON 数组格式返回结果，切勿包含任何 Markdown 格式化标记或额外解释：
[
  { "shotId": "s_01", "text": "解说词内容", "duration": 3.5, "emotion": "紧张悬疑", "visualIntent": "男子面部特写，眼神凌厉，室内昏暗，紧张氛围", "isAbstractNarration": false${args.allowOriginalMark ? ', "keepOriginalAudio": false' : ''} }
]`;
  }
}
