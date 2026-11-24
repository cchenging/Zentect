// Module: pipeline/step4-tts - Pipeline Strategy

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { BaseNodeStrategy } from '../../../../main/engine/strategies/BaseNodeStrategy';
import type { ExecutionContext } from '../../../../main/engine/strategies/BaseNodeStrategy';
import { AppLogger } from '../../../../main/core/AppLogger';
import { LOG_TAGS } from '@modules/infra/logger/LogConstants';
import { ttsEngine } from '../../../../main/engine/TTSEngine';
import { ProviderManager } from '../../../../main/engine/config/ProviderManager';
import { PathManager } from '../../../../main/utils/pathManager';
import { AudioProcessor } from '../../../../main/engine/media/AudioProcessor';
import { buildTtsLoudnessFilter, isLoudnessTpLimited } from '../../../../main/engine/media/loudnorm';
import { resolveEmotionProsody, type TtsEmotionStrength } from '../../../../main/engine/ttsEmotion';
import { clampPauseMs } from '../../../../shared/types/entities/stylePack';

/**
 * 🎵 P2 声画同步：ffprobe 读取配音音频真实时长（秒）
 * 步骤3 的 duration 是"字数/语速×0.85"估算值（误差可达 20%+），
 * 步骤5 用它做时长惩罚与变速会导致声画不同步、画面被硬拉变速。
 * 合成完成后用真实时长回填；读取失败抛错暴露根因（遵循"错就错，不降级"原则，
 * 不静默回退估算值掩盖 ffprobe/工具链问题）。
 */
function probeAudioDurationSec(audioPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ffprobeExe = PathManager.getBinPath('ffprobe.exe');
    if (!ffprobeExe || !fs.existsSync(ffprobeExe)) {
      reject(new Error('ffprobe 不可用，无法读取配音真实时长'));
      return;
    }
    if (!audioPath || !fs.existsSync(audioPath)) {
      reject(new Error(`配音音频文件不存在: ${audioPath}`));
      return;
    }
    const child = spawn(ffprobeExe, ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'csv=p=0', audioPath], { windowsHide: true });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('ffprobe 读取配音时长超时（10秒）'));
    }, 10000);
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`ffprobe 退出码 ${code}，无法读取配音时长`));
        return;
      }
      const sec = parseFloat(stdout.trim());
      if (!Number.isFinite(sec) || sec <= 0) {
        reject(new Error(`ffprobe 返回无效配音时长: "${stdout.trim()}"`));
        return;
      }
      resolve(sec);
    });
  });
}

/** TTS 引擎类型 */
type TTSProvider = 'doubao' | 'edge' | 'kokoro';

/** 单段 TTS 合成结果 */
interface TTSItemResult {
  /** ✅ 身份键统一：id 为段落唯一主键，消费端一律读 id */
  id: string;
  /** 身份键兼容字段，与 id 同值，供历史消费点读取 */
  shotId: string;
  text: string;
  audioPath: string | null;
  duration: number;
  _failed?: boolean;
  _error?: string;
}

/** 各引擎推荐并发数：HTTP 类引擎可高并发；本地 Kokoro 受 Python GIL + INFERENCE_LOCK 串行约束 */
const ENGINE_CONCURRENCY: Record<TTSProvider, number> = {
  edge: 6,
  doubao: 5,
  kokoro: 1,
};

/** 单个任务完成后的结果（含成功/失败） */
type SettledResult<R> = { result: R | null; error: Error | null };

/**
 * 控制并发数的批量执行器
 * @param tasks 任务列表
 * @param concurrency 最大并发数
 * @param executor 单段执行器
 * @param onTaskComplete 单个任务完成时的回调（含本段结果，用于增量推送）
 */
async function runConcurrent<T, R>(
  tasks: T[],
  concurrency: number,
  executor: (task: T, index: number) => Promise<R>,
  onTaskComplete?: (completed: number, total: number, index: number, settled: SettledResult<R>) => void
): Promise<SettledResult<R>[]> {
  const results: SettledResult<R>[] = new Array(tasks.length);
  let nextIndex = 0;
  let completedCount = 0;

  /** 从队列中取出下一个任务执行，单段失败不中断其他任务 */
  async function worker(): Promise<void> {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++;
      let settled: SettledResult<R>;
      try {
        settled = { result: await executor(tasks[idx], idx), error: null };
      } catch (e: any) {
        settled = { result: null, error: e instanceof Error ? e : new Error(String(e.message || e)) };
      }
      results[idx] = settled;
      completedCount++;
      onTaskComplete?.(completedCount, tasks.length, idx, settled);
    }
  }

  // 启动 concurrency 个 worker 并行消费任务
  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export class TTSStrategy extends BaseNodeStrategy {
  readonly nodeType = 'tts-synthesize';
  readonly isRecoverable = true;

  /** 执行 TTS 合成任务。注意：第一个参数 input 是 BaseNodeStrategy 展开后的 params，不是 PipelineTask */
  // 🔧 修复 TS2445：改为 public 以便单元测试直接调用（运行时仍由 BaseNodeStrategy.execute 触发）
  // onProgress 第三参 results 支持增量推送已完成段落，前端据此实时显示"合成中"状态
  public async performTask(
    input: any,
    context: ExecutionContext,
    cacheDir: string,
    onProgress: (p: number, s: string, results?: any) => void
  ): Promise<any> {
    // 读取 TTS 引擎：优先使用前端传入的引擎，其次从设置读取
    const provider: TTSProvider = (input.ttsEngine as TTSProvider)
      || ProviderManager.getTTSConfig().provider as TTSProvider
      || 'edge';
    const voiceId: string | undefined = input.voiceId || undefined;
    // 语速倍率(0.5~2.0)，默认 1.0，传给 TTS 引擎控制合成速度
    const speechRate: number = typeof input.speechRate === 'number' ? input.speechRate : 1.0;
    // 🎭 句尾停顿（ms，0~400）：仅 Edge 通过 SSML break 生效，其余引擎忽略
    const pauseMs: number = typeof input.pauseMs === 'number' ? clampPauseMs(input.pauseMs) : 0;
    // 🎭 情绪语气 / 🔊 响度统一：前端显式传 true 才开启（前端默认开；旧调用方缺省保持历史行为，
    //    与 D6「旧项目不自动重合成」同口径——重跑步骤4 时由前端带参生效）
    const emotionProsody: boolean = input.emotionProsody === true;
    const emotionStrength: TtsEmotionStrength =
      input.emotionStrength === 'weak' || input.emotionStrength === 'strong' ? input.emotionStrength : 'normal';
    const loudnessNorm: boolean = input.loudnessNorm === true;

    // 🐛 临时诊断：确证 scriptShots 是否真正到达后端（排查"未找到前置剧本"空配音问题）
    AppLogger.warn(LOG_TAGS.AI_AGENT, `[TTS诊断] input.scriptShots=${JSON.stringify(Array.isArray(input.scriptShots) ? { len: input.scriptShots.length, first: input.scriptShots[0] ?? null } : input.scriptShots)} input.keys=${JSON.stringify(Object.keys(input))}`);

    // 收集待合成的段落列表（keepOriginalAudio 为内部拦截标记，非持久化契约）
    // ttsEstDurationMs：步骤3 的配音时长预估（毫秒，字数/语速口径），仅用于偏差校验，不参与合成
    let shots: Array<{ id: string; shotId: string; text: string; duration: number; emotion: string; keepOriginalAudio?: boolean; ttsEstDurationMs?: number }> = [];

    // 优先从前端注入的 scriptShots 参数获取（步骤独立执行时 context.bus 为空）
    if (input.scriptShots && Array.isArray(input.scriptShots) && input.scriptShots.length > 0) {
      shots = input.scriptShots.map((s: any, idx: number) => ({
        // ✅ 身份键统一：id 出生处取段落唯一主键（s.id），消费端一律读 id；
        //   shotId 保留同值（s.id||s.shotId）兼容历史消费点。
        id: s.id || s.shotId || `shot_${idx + 1}`,
        shotId: s.id || s.shotId || `shot_${idx + 1}`,
        text: s.text || '',
        /** 时长双源兜底：新契约段落经 Normalizer 净化后仅携带 durationMs（毫秒），老项目段落为秒制 duration */
        duration: s.duration || (typeof s.durationMs === 'number' ? +(s.durationMs / 1000).toFixed(2) : 3),
        /** 🎭 段落情绪（步骤3 产出）：驱动逐段语速/音高，缺失视为中性 */
        emotion: typeof s.emotion === 'string' ? s.emotion : '',
        /** 原声判定双口径：净化的新契约段落只有 type 判别标记，老项目段落仍是 legacy keepOriginalAudio 布尔 */
        keepOriginalAudio: s.type === 'original_audio' || s.keepOriginalAudio === true,
        /** ⏱️ 步骤3 配音预估（毫秒）：仅用于日志校验真实配音偏差，老工程缺失则不做偏差对比 */
        ttsEstDurationMs:
          typeof s.ttsEstDurationMs === 'number' && Number.isFinite(s.ttsEstDurationMs) && s.ttsEstDurationMs > 0
            ? Math.round(s.ttsEstDurationMs)
            : undefined,
      }))
        // 原声段落不合成 TTS，直接保留原片原声
        .filter((s: any) => s.text && s.text.trim().length > 0 && !s.keepOriginalAudio);
      const originalCount = input.scriptShots.filter((s: any) => s.type === 'original_audio' || s.keepOriginalAudio === true).length;
      if (originalCount > 0) {
        AppLogger.info(LOG_TAGS.AI_AGENT, `TTS 跳过 ${originalCount} 段原声段落（保留原片原声），合成 ${shots.length} 段配音`);
      }
      AppLogger.info(LOG_TAGS.AI_AGENT, `TTS 从 scriptShots 获取到 ${shots.length} 段剧本文本`);
      // ♻️ 缓存可见性：管线内 TTS 无音频内容缓存（每次输出带时间戳的新文件），重跑必定全部重新合成
      AppLogger.info(LOG_TAGS.AI_AGENT, `[TTS] 无音频内容缓存，${shots.length} 段将全部重新合成`);
    }

    // 从 context.bus 中查找上游 script-gen 节点的产出
    if (shots.length === 0 && context.bus) {
      for (const [nodeId, busData] of context.bus.entries()) {
        if (nodeId.includes('script')) {
          if (busData?.shots && Array.isArray(busData.shots)) {
            shots = busData.shots.map((s: any, idx: number) => ({
              /** ✅ 身份键统一：与 scriptShots 分支同源，id 出生处取段落唯一主键 */
              id: s.id || s.shotId || `shot_${idx + 1}`,
              shotId: s.id || s.shotId || `shot_${idx + 1}`,
              text: s.text || '',
              /** 时长双源兜底：同上，durationMs（毫秒）优先于 legacy 秒制 duration */
              duration: s.duration || (typeof s.durationMs === 'number' ? +(s.durationMs / 1000).toFixed(2) : 3),
              /** 🎭 段落情绪（步骤3 产出）：驱动逐段语速/音高，缺失视为中性 */
              emotion: typeof s.emotion === 'string' ? s.emotion : '',
              /** 原声判定双口径：type 判别标记（新契约）与 keepOriginalAudio 布尔（老项目）并重 */
              keepOriginalAudio: s.type === 'original_audio' || s.keepOriginalAudio === true,
              /** ⏱️ 步骤3 配音预估（毫秒）：仅用于日志校验真实配音偏差 */
              ttsEstDurationMs:
                typeof s.ttsEstDurationMs === 'number' && Number.isFinite(s.ttsEstDurationMs) && s.ttsEstDurationMs > 0
                  ? Math.round(s.ttsEstDurationMs)
                  : undefined,
            }))
              // 原声段落不合成 TTS
              .filter((s: any) => s.text && s.text.trim().length > 0 && !s.keepOriginalAudio);
          }
          if (shots.length > 0) break;
        }
      }
    }

    if (shots.length === 0) {
      AppLogger.warn(LOG_TAGS.AI_AGENT, 'TTS 未找到前置剧本，返回空配音');
      return { _failed: true, _error: '未找到前置剧本文本，请先完成步骤3「解说文案」', audioPath: null, duration: 0 };
    }

    // 获取当前引擎的并发数
    const concurrency = ENGINE_CONCURRENCY[provider] || 3;
    onProgress(5, `并发合成 ${shots.length} 段配音 [${provider}] ×${concurrency} 路并行 ...`);

    // 增量结果通过 onProgress 第三参推送，每完成一段就累计已完成段落（含成功/失败），前端实时显示"合成中"
    // 累计数组：在 onTaskComplete 回调中直接 push 已完成段落（settled 由 runConcurrent 传入）
    const completedSoFar: TTSItemResult[] = [];

    // 使用 Promise.allSettled + 控制并发数 批量合成
    const settledResults = await runConcurrent(
      shots,
      concurrency,
      // 单段合成执行器
      async (shot, _idx) => {
        // 🎭 情绪语气：把段落情绪解析为 per-段 rate/pitch（关闭时传空情绪 → 中性，完全不改现行为）
        const prosody = resolveEmotionProsody(emotionProsody ? shot.emotion : '', speechRate, emotionStrength);
        if (prosody.hit) {
          AppLogger.info(LOG_TAGS.AI_AGENT, `[TTS][情绪] ${shot.shotId} 情绪=${shot.emotion} → 桶=${prosody.label}（语速 ${speechRate.toFixed(2)} → ${prosody.rate.toFixed(2)}，音高 ${prosody.pitchHz >= 0 ? '+' : ''}${prosody.pitchHz}Hz）`);
        } else {
          AppLogger.info(LOG_TAGS.AI_AGENT, `[TTS][情绪] ${shot.shotId} 情绪=${shot.emotion || '空'} → 中性（无命中，保持全局语速 ${speechRate.toFixed(2)}）`);
        }
        // 句尾停顿不参与合成（微软会掐断带 break 的会话），只在下面的修剪阶段用 tailPadMs 保留尾部静音
        // 中性段（pitchHz=0）保持 5 参调用形态，与历史调用一致
        const audioPath = prosody.pitchHz === 0
          ? await ttsEngine.generateTTS(shot.text, provider, cacheDir, voiceId, prosody.rate)
          : await ttsEngine.generateTTS(shot.text, provider, cacheDir, voiceId, prosody.rate, { pitchHz: prosody.pitchHz });
        // 🎬 素材修剪：裁掉 TTS 首尾静音/气口（吸气口、句尾拖音），回填"真实有效发音时长"，
        //   替代"含前导停顿的整段时长"，让步骤5 不必为了凑虚高时长去强拉/拉伸视频（消除一顿一顿）。
        //   修剪产物写入 cacheDir 旁的 trim 目录，避免污染 TTS 缓存；ffmpeg 缺失或源文件缺失时返回源状态。
        const trimOutPath = path.join(cacheDir, 'trim', `trim_${path.basename(audioPath)}`);
        // 🔊 响度统一：先测量源音频，再按测量结果选滤镜链（唯一入口 buildTtsLoudnessFilter）：
        //   正常段 → 两遍线性 loudnorm；TP 受限段（升不到目标响度）→ 轻压缩 + 单遍动态 loudnorm。
        //   测量失败时回退单遍滤镜，只影响精度不影响可用性。
        //   同一滤镜串同时用于「裁剪合并编码」与「无裁剪单独标准化」，保证两条路径口径一致。
        const loudnessMeasurement = loudnessNorm ? await AudioProcessor.measureLoudness(audioPath) : null;
        const loudnormFilter = loudnessNorm ? buildTtsLoudnessFilter(loudnessMeasurement) : undefined;
        if (loudnessMeasurement && isLoudnessTpLimited(loudnessMeasurement)) {
          AppLogger.info(
            LOG_TAGS.AI_AGENT,
            `[TTS][响度] ${shot.shotId} TP 受限（I=${loudnessMeasurement.inputI.toFixed(1)} TP=${loudnessMeasurement.inputTp.toFixed(1)}），启用轻压缩补偿后再 loudnorm`
          );
        }
        const trimmed = await AudioProcessor.trimAudioEdges(
          audioPath,
          trimOutPath,
          {
            // 尾部保护边距 = 默认 80ms + 风格包句尾停顿，避免停顿被静音修剪吃掉
            ...(pauseMs > 0 ? { tailPadMs: 80 + pauseMs } : {}),
            // 🔊 有静音裁剪时把 loudnorm 合并进同一次编码（无裁剪时下面单独标准化）
            ...(loudnormFilter ? { extraAudioFilter: loudnormFilter } : {}),
          }
        );
        let effectiveAudioPath = trimmed.outputPath; // 有静音则修剪版，无静音则原文件
        // 🎵 P2 声画同步：合成后立即用 ffprobe 读真实音频时长回填（秒），
        //   替代步骤3 的"字数/语速"估算值，让步骤5 的时长惩罚与变速基于真实声画时长
        let realDuration = trimmed.trimmed ? trimmed.durationSec : await probeAudioDurationSec(effectiveAudioPath);
        if (loudnessNorm && !trimmed.trimmed) {
          // 无首尾静音可裁 → 单独跑一次 loudnorm（输出到 norm 目录，避免覆盖 TTS 缓存）
          const normOutPath = path.join(cacheDir, 'norm', `ln_${path.basename(audioPath)}`);
          effectiveAudioPath = await AudioProcessor.normalizeLoudness(audioPath, normOutPath, { filter: loudnormFilter });
          realDuration = await probeAudioDurationSec(effectiveAudioPath);
        }
        // 偏差口径：真实配音 vs 步骤3 的配音预估（同量纲）；老工程无预估字段时只记画面槽、不做假偏差
        const estSec = typeof shot.ttsEstDurationMs === 'number' ? shot.ttsEstDurationMs / 1000 : null;
        const estDesc = estSec !== null
          ? `预估 ${estSec.toFixed(2)}s，偏差 ${(((realDuration - estSec) / Math.max(estSec, 0.1)) * 100).toFixed(0)}%`
          : `画面槽 ${shot.duration}s（老工程无配音预估，跳过偏差对比）`;
        AppLogger.info(LOG_TAGS.AI_AGENT, `[TTS] ${shot.shotId} 真实时长 ${realDuration.toFixed(2)}s 修剪=${trimmed.trimmed}（${estDesc}）`);
        return { id: shot.id, shotId: shot.shotId, text: shot.text, audioPath: effectiveAudioPath, duration: realDuration } as TTSItemResult;
      },
      // 进度回调：每完成一段更新进度 + 推送增量结果（settled 是本段结果，直接累计到 completedSoFar）
      (completed, total, idx, settled) => {
        const progress = 5 + Math.floor((completed / total) * 90);
        // 把本段结果转为 TTSItemResult 并累计
        if (settled.error || !settled.result) {
          completedSoFar.push({
            id: shots[idx].id,
            shotId: shots[idx].shotId,
            text: shots[idx].text,
            audioPath: null,
            // 失败段没有真实音频：时长归零，禁止用步骤3 画面槽冒充配音时长（步骤5 会回退配音预估）
            duration: 0,
            _failed: true,
            _error: settled.error?.message || '未知错误',
          });
        } else {
          completedSoFar.push(settled.result);
        }
        // 增量推送：第三参 results 携带已完成段落数组，前端 usePipelineExecutor 特判 TTS 节点写入 store
        onProgress(progress, `已完成 ${completed}/${total} 段 [${provider}] ...`, {
          partialTtsResults: completedSoFar.slice(),
          totalShots: shots.length,
        });
      }
    );

    // 统计结果
    let successCount = 0;
    let failCount = 0;
    const results: TTSItemResult[] = settledResults.map((item, idx) => {
      if (item.error || !item.result) {
        failCount++;
        AppLogger.warn(LOG_TAGS.AI_AGENT, `TTS 第 ${idx + 1} 段 [${shots[idx].shotId}] 合成失败: ${item.error?.message}`);
        return {
          id: shots[idx].id,
          shotId: shots[idx].shotId,
          text: shots[idx].text,
          audioPath: null,
          // 失败段没有真实音频：时长归零，禁止用步骤3 画面槽冒充配音时长（步骤5 会回退配音预估）
          duration: 0,
          _failed: true,
          _error: item.error?.message || '未知错误',
        };
      }
      successCount++;
      return item.result;
    });

    // 最终推送：携带完整结果，前端据此替换增量结果为最终结果
    onProgress(100, `配音合成完成: ${successCount} 成功, ${failCount} 失败`, {
      partialTtsResults: results,
      totalShots: shots.length,
      isFinal: true,
    });
    AppLogger.info(LOG_TAGS.AI_AGENT, `TTS 合成完毕: ${successCount}/${shots.length} 段成功 [${provider}] ×${concurrency}路并发`);

    // 返回逐段结果，供前端 mapPipelineResultToState 映射
    return { shots: results, provider, successCount, failCount };
  }
}
