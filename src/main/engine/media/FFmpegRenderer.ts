// 📁 新建文件: src/main/engine/media/FFmpegRenderer.ts
// V1.2: 独立 FFmpeg MP4 渲染管线 — 不依赖剪映，直接输出上传级 MP4

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { PathManager } from '../../utils/pathManager';
import { ProcessManager } from '../../utils/processManager';
import { AppLogger } from '../../core/AppLogger';
import { LOG_TAGS } from '@modules/infra/logger/LogConstants';

/**
 * 解析目标分辨率档位与画幅比例 → 具体的输出像素尺寸
 * 用于 composeFinalVideo 的 scale+crop 滤镜（纵向 9:16 时宽高互换）
 * - resolution: '4k' | '2k' | '1080p' | '720p'，缺省 1080p
 * - ratio: '16:9' | '9:16'，缺省 16:9
 * @returns 输出画幅的宽高
 */
function resolveOutputSize(resolution?: string, ratio?: string): { width: number; height: number } {
  const base: Record<string, [number, number]> = {
    '4k': [3840, 2160],
    '2k': [2560, 1440],
    '1080p': [1920, 1080],
    '720p': [1280, 720],
  };
  const [w, h] = base[resolution || '1080p'] || base['1080p'];
  const vertical = ratio === '9:16';
  return vertical ? { width: h, height: w } : { width: w, height: h };
}

/** 渲染作业数据结构 */
export interface RenderJob {
  projectId: string;
  mediaPath: string;                    // 源视频文件绝对路径
  shots: RenderShot[];
  bgmPath?: string;                     // 可选背景音乐
  subtitlePath?: string;                // 可选字幕 SRT 文件路径
  outputDir: string;                    // 输出目录
  outputName?: string;                  // 输出文件名（不含扩展名）
  /** 目标帧率（30 / 60），缺省保持源帧率 */
  fps?: number;
  /** 分辨率档（4k / 2k / 1080p / 720p），缺省 1080p */
  resolution?: string;
  /** 画幅比例（16:9 / 9:16），缺省 16:9 */
  ratio?: string;
  /** 预览模式：低码率快速导出（preview=true 时覆盖 crf/preset 为 28/ultrafast） */
  preview?: boolean;
  /** 🔧 x264 CRF 值（0-51，越小画质越高码率越大）。缺省档：preview=false → 23，preview=true → 28 */
  crf?: number | string;
  /** 🔧 x264 preset（ultrafast / superfast / veryfast / faster / fast / medium / slow / slower / veryslow）。
   *   缺省档：preview=false → fast，preview=true → ultrafast */
  preset?: string;
  /**
   * 🎚️ 成片目标码率（kbps，来自成片面板「码率」）。提供时终合成改用 `-b:v/-maxrate/-bufsize`
   * 恒定码率编码，替代 CRF 档位；preview=true 时忽略（预览档固定 crf 28）。
   */
  videoBitrateKbps?: number;
  /**
   * 🎬 转场数量（来自成片面板「转场」）：前 N 个切点应用「淡出→淡入」过渡。
   * 淡变只占用切点两侧已有帧（不重叠、不改变总时长），因此音画时间轴保持同步。
   */
  transitionCount?: number;
  onProgress?: (progress: RenderProgress) => void;
}

/**
 * 🔧 x264 编码参数档位解析：遵循"显式 job 字段 > 预览模式覆盖 > 模块默认档"的优先级。
 *   - D1 核心改动：原硬编码 crf 18 / preset fast 的"视觉无损存档档"改为默认 23 / fast
 *     （x264 官方出厂默认档，画质肉眼不可察，体积减少约 50%）。
 *   - preview=true 时强制 (28, ultrafast)：快出看节奏，体积约为默认档的 50%。
 *   - 若调用方显式传了 crf/preset（未来 D2 加 UI 控件时），优先按显式值。
 *
 *   值域合法校验：crf 限 [14, 32]（低于 14 码率爆炸 / 高于 32 可见马赛克），preset 限白名单。
 *   非法值 fail-fast（项目准则：错就错、不兜底不降级），避免静默吃成"默认档"导致体积不预期。
 */
export function resolveX264Params(job: RenderJob): { crf: string; preset: string } {
  const PRESET_WHITELIST = new Set([
    'ultrafast', 'superfast', 'veryfast', 'faster', 'fast',
    'medium', 'slow', 'slower', 'veryslow', 'placebo',
  ]);
  // 1. preview 强制档（优先于显式 job 字段的部分覆盖：preview 是模式开关，开了就统一快出）
  if (job.preview === true) return { crf: '28', preset: 'ultrafast' };
  // 2. 显式传参 + 合法校验
  let crfStr: string | undefined;
  if (job.crf !== undefined && job.crf !== null) {
    const n = Number(job.crf);
    if (!Number.isFinite(n) || n < 14 || n > 32) {
      throw new Error(
        `[FFmpegRenderer] crf 超出合法值域 [14,32]：实际 ${String(job.crf)}，请修正后再导出`,
      );
    }
    crfStr = String(Math.round(n));
  }
  let presetStr: string | undefined;
  if (job.preset !== undefined && job.preset !== null) {
    if (!PRESET_WHITELIST.has(job.preset)) {
      throw new Error(
        `[FFmpegRenderer] preset 不在白名单：实际 "${job.preset}"，允许值：${Array.from(PRESET_WHITELIST).join('/')}`,
      );
    }
    presetStr = job.preset;
  }
  // 3. 模块默认档（对齐 x264 出厂默认：crf 23 / preset medium；这里保持 preset=fast 以权衡导出速度）
  return {
    crf: crfStr ?? '23',
    preset: presetStr ?? 'fast',
  };
}

/** 单个镜头的数据 */
export interface RenderShot {
  id: string;
  startTime: number;                    // 起始时间（秒）
  endTime: number;                     // 结束时间（秒）
  ttsAudioPath?: string;               // 该镜头的 TTS 配音
  subtitle?: string;                   // 字幕文本（备用，优先用 SRT）
  /** 动态视频切片数据（含毫秒级 startMs/endMs） */
  chunkData?: {
    filePath: string;
    startMs: number;
    endMs: number;
    durationMs: number;
    [key: string]: any;
  } | null;
  /** 变速因子（1.0=正常，<1.0=慢放，>1.0=快进） */
  speedFactor?: number;
  /**
   * 🎬 阶段 A：合并组内兄弟段的子配音（相对镜头时间线起点的偏移，秒）。
   * 兄弟段视频合并为单个截取区间，但配音仍逐句保留：组首配音在 ttsAudioPath，
   * 组内其余兄弟段配音在此依次列出。
   */
  ttsAudioTracks?: Array<{ path: string; offsetSec: number }>;
  /**
   * 🎬 原声段标记：true 表示该镜头保留原片原声（keepOriginalAudio），不配 TTS 配音。
   * 渲染时音频轨应从源视频的 [startTime, endTime] 窗口提取原声混入，
   * 而非走 ttsAudioPath（原声段无声，走了就整段静音）。
   */
  keepOriginalAudio?: boolean;
}

/** 渲染进度回调 */
export interface RenderProgress {
  percent: number;
  step: string;
  currentShot: number;
  totalShots: number;
}

/** 渲染结果 */
export interface RenderResult {
  success: boolean;
  outputPath: string;
  duration: number;
  error?: string;
}

export class FFmpegRenderer {
  private ffmpegExe: string;
  private isAborted = false;
  /** 当前正在运行的 FFmpeg 子进程引用，abort 时需要 kill */
  private activeChild: import('child_process').ChildProcess | null = null;

  constructor() {
    this.ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
  }

  /** 终止当前渲染，kill 子进程防止僵尸进程 */
  abort(): void {
    this.isAborted = true;
    if (this.activeChild && !this.activeChild.killed) {
      this.activeChild.kill('SIGTERM');
      // Windows 下 SIGTERM 可能不生效，强制 kill
      setTimeout(() => {
        if (this.activeChild && !this.activeChild.killed) {
          this.activeChild.kill('SIGKILL');
        }
      }, 2000);
      AppLogger.warn(LOG_TAGS.EXPORT, '[FFmpegRenderer] 已终止 FFmpeg 子进程');
    }
    AppLogger.warn(LOG_TAGS.EXPORT, '[FFmpegRenderer] 收到中止信号');
  }

  /** 检查 FFmpeg 是否可用 */
  isAvailable(): boolean {
    return fs.existsSync(this.ffmpegExe);
  }

  /** 执行完整 MP4 渲染流水线 */
  async render(job: RenderJob): Promise<RenderResult> {
    this.isAborted = false;

    if (!this.isAvailable()) {
      return { success: false, outputPath: '', duration: 0, error: 'FFmpeg.exe 未找到' };
    }

    const startTime = Date.now();
    const workDir = path.join(job.outputDir, '.render_temp');
    const outputName = job.outputName || `output_${Date.now()}`;
    const outputPath = path.join(job.outputDir, `${outputName}.mp4`);

    try {
      if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true });
      this.reportProgress(job, 0, '初始化渲染环境', 0);

      // 步骤 1: 逐镜头截取视频片段
      const segments = await this.cutSegments(job, workDir);
      if (this.isAborted) return this.fail(outputPath, '用户中止');
      if (segments.length === 0) return this.fail(outputPath, '无可用的视频片段');

      // 步骤 2: 串联视频片段
      this.reportProgress(job, 20, '串联视频片段', 0);
      const videoOnlyPath = await this.concatSegments(segments, workDir, job);
      if (this.isAborted) return this.fail(outputPath, '用户中止');

      // 步骤 3: 处理音频轨（TTS 配音 + BGM）
      this.reportProgress(job, 40, '混合音频轨道', 0);
      const audioMixPath = await this.mixAudio(job, workDir);
      if (this.isAborted) return this.fail(outputPath, '用户中止');

      // 步骤 4: 合成最终 MP4
      this.reportProgress(job, 60, '合成最终 MP4', 0);
      await this.composeFinalVideo(videoOnlyPath, audioMixPath, job.subtitlePath, outputPath, job);
      if (this.isAborted) return this.fail(outputPath, '用户中止');

      // 步骤 5: 清理临时文件
      this.cleanupTemp(workDir);

      const duration = Date.now() - startTime;
      this.reportProgress(job, 100, '渲染完成', job.shots.length);
      AppLogger.info(LOG_TAGS.EXPORT, `[FFmpegRenderer] MP4 渲染完成: ${outputPath} (${(duration / 1000).toFixed(1)}s)`);

      return { success: true, outputPath, duration };
    } catch (err: any) {
      AppLogger.error(LOG_TAGS.EXPORT, '[FFmpegRenderer] 渲染失败', err);
      this.cleanupTemp(workDir);
      return { success: false, outputPath: '', duration: 0, error: err.message };
    }
  }

  /**
   * 物理级别多视频动态切片与光流变速终极混合渲染管线
   * 使用 -filter_complex 多输入一次性渲染，避免中间文件
   * @param matchResults 经由步骤5决策完成的视听卡点互锁序列数组
   * @param sourceVideoPath 原始长视频路径
   * @param outputVideoPath 最终成品视频导出物理路径
   * @param bgmPath 可选 BGM 音频路径
   * @param ttsAudioPaths 可选 TTS 配音路径数组（与 matchResults 一一对应）
   * @param options 🔧 可选编码选项：previewMode 强制快出档(crf28+ultrafast)；显式 crf/preset 覆盖默认档
   */
  async renderCinematicVideo(
    matchResults: any[],
    sourceVideoPath: string,
    outputVideoPath: string,
    bgmPath?: string,
    _ttsAudioPaths?: string[],
    options?: { previewMode?: boolean; crf?: number | string; preset?: string },
  ): Promise<RenderResult> {
    this.isAborted = false;
    const startTime = Date.now();

    if (!this.isAvailable()) {
      return { success: false, outputPath: '', duration: 0, error: 'FFmpeg.exe 未找到' };
    }

    if (matchResults.length === 0) {
      return { success: false, outputPath: '', duration: 0, error: '无匹配结果' };
    }

    /** 🔧 合成一条虚拟 RenderJob 传给 resolveX264Params，保持与普通 render() 相同的档位解析。
     *   用最小字段集满足接口必填项（其它字段仅在 cutSegments/concat 等其它方法中使用）。 */
    const virtualJob: RenderJob = {
      projectId: '',
      mediaPath: sourceVideoPath,
      shots: [],
      outputDir: '',
      preview: options?.previewMode,
      crf: options?.crf,
      preset: options?.preset,
    };

    try {
      AppLogger.info(LOG_TAGS.EXPORT, `[FFmpeg物理混剪线] 开始拼装高级命令网络，共 ${matchResults.length} 个镜头`);

      const inputArgs: string[] = [];
      const filterParts: string[] = [];
      const concatInputs: string[] = [];

      /** 1. 逐个镜头解析步骤5打入的物理动态切片参数 */
      matchResults.forEach((match, idx) => {
        const chunk = match.chunkData;
        const speedFactor = match.appliedSpeedFactor || 1.0;

        if (!chunk) {
          AppLogger.warn(LOG_TAGS.EXPORT, `[FFmpeg物理混剪线] 镜头 ${match.id || match.shotId} 无 chunkData，跳过`);
          return;
        }

        /** 刚性毫秒轴裁剪控制：利用 -ss 与 -to 精准定位原始长视频流的动态区间。
         *  源视频定位用【源坐标】（缺陷 D1 修复）：优先 AIService 回写的
         *  videoTimelineStartMs/EndMs；回退 chunkData.startMs/endMs（无 OP/ED 裁剪时 body==source 等价安全）。 */
        const startSec = ((match.videoTimelineStartMs ?? chunk?.startMs ?? 0) / 1000).toFixed(3);
        const endSec = ((match.videoTimelineEndMs ?? chunk?.endMs ?? 0) / 1000).toFixed(3);

        /** 每个镜头作为独立输入流 */
        inputArgs.push('-ss', startSec, '-to', endSec, '-i', sourceVideoPath);

        /** 2. 注入多模态核心滤镜：光流法高级慢动作运动估计补间网格 (Minterpolate) */
        const setpts = (1 / speedFactor).toFixed(4);
        let videoFilter = `[${idx}:v]setpts=${setpts}*PTS`;

        if (speedFactor < 0.95) {
          /** 行业最高标光流补间算子：动态估算宏块运动向量进行像素级无损插值 */
          videoFilter += ',minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:vsbmc=1';
        }

        /** 统一缩放和帧率 */
        videoFilter += ',scale=1920:1080,fps=60';
        videoFilter += `[v${idx}]`;

        filterParts.push(videoFilter);
        concatInputs.push(`[v${idx}]`);
      });

      if (filterParts.length === 0) {
        return { success: false, outputPath: '', duration: 0, error: '无有效镜头数据' };
      }

      /** 3. 完美的视听多路合并网络拼接 */
      const concatFilter = `${concatInputs.join('')}concat=n=${filterParts.length}:v=1:a=0[v_out]`;
      const fullFilterComplex = `${filterParts.join(';')};${concatFilter}`;

      /** 4. 构建 FFmpeg 命令 */
      const cmdArgs: string[] = [
        '-y',
        ...inputArgs,
        '-filter_complex', fullFilterComplex,
        '-map', '[v_out]',
      ];

      /** 5. 可选：混入 BGM 音频 */
      if (bgmPath && fs.existsSync(bgmPath)) {
        cmdArgs.push('-i', bgmPath);
        const bgmInputIdx = filterParts.length; // BGM 是最后一个输入
        cmdArgs.push('-map', `${bgmInputIdx}:a`, '-c:a', 'aac', '-b:a', '128k');
      }

      /** 6. 视频编码参数 */
      const { crf: mainCrf, preset: mainPreset } = resolveX264Params(virtualJob);
      cmdArgs.push('-c:v', 'libx264', '-preset', mainPreset, '-crf', mainCrf);
      cmdArgs.push(outputVideoPath);

      AppLogger.info(LOG_TAGS.EXPORT, `[FFmpeg物理混剪线] 执行渲染命令，${filterParts.length} 个镜头，crf=${mainCrf} preset=${mainPreset}`);

      /** 7. 执行渲染 */
      await this.execFfmpeg(cmdArgs);

      const duration = Date.now() - startTime;
      AppLogger.info(LOG_TAGS.EXPORT, `[FFmpeg物理混剪线] 电影级视听卡点视频导出成功: ${outputVideoPath} (${(duration / 1000).toFixed(1)}s)`);

      return { success: true, outputPath: outputVideoPath, duration };
    } catch (err: any) {
      AppLogger.error(LOG_TAGS.EXPORT, '[FFmpeg物理混剪线] 渲染失败', err);
      return { success: false, outputPath: '', duration: 0, error: err.message };
    }
  }

  /** 步骤 1: 逐个镜头截取视频片段，支持 chunkData 精确截取和变速 */
  private async cutSegments(job: RenderJob, workDir: string): Promise<string[]> {
    const segments: string[] = [];
    /** 🎬 转场：前 N 个切点做淡出/淡入（时长不变，音画仍同步） */
    const transitionCount = Math.max(0, Math.floor(job.transitionCount ?? 0));
    const TRANSITION_SEC = 0.4;

    for (let i = 0; i < job.shots.length; i++) {
      if (this.isAborted) break;
      const shot = job.shots[i];
      const speedFactor = shot.speedFactor || 1.0;
      /** 淡入接在上一段切点之后；淡出接在下一段切点之前 */
      const fadeIn = i > 0 && i - 1 < transitionCount;
      const fadeOut = i < job.shots.length - 1 && i < transitionCount;
      const needsReencode = speedFactor !== 1.0 || fadeIn || fadeOut;

      /** 源视频定位必须用【源坐标】（缺陷 D1 修复）：
       *  - shot.startTime/endTime 由装配器统一为源视频坐标（秒），对 mediaPath 做 -ss/-t 定位唯一正确；
       *  - shot.chunkData.startMs/endMs 是 body 切片内坐标（OP/ED 裁剪后与源坐标相差 offset），
       *    只能配 chunkData.filePath 切片素材消费，禁止用于对源视频定位。 */
      const startSec = shot.startTime;
      const endSec = shot.endTime;
      const duration = endSec - startSec;
      if (duration <= 0) continue;

      /** 变速片段用 mp4 重编码，普通片段用 ts 流复制 */
      const segExt = needsReencode ? 'mp4' : 'ts';
      const segPath = path.join(workDir, `seg_${String(i).padStart(3, '0')}.${segExt}`);
      this.reportProgress(job, 5 + (i / job.shots.length) * 15, `截取镜头 ${i + 1}/${job.shots.length}`, i + 1);

      try {
        if (needsReencode) {
          /** 变速 / 转场模式：需要重编码 + 变速/淡变滤镜 */
          const videoFilter: string[] = [];
          const audioFilter: string[] = [];

          /** 视频变速：setpts=PTS*factor（factor<1 快进，>1 慢放） */
          if (speedFactor !== 1.0) {
            videoFilter.push(`setpts=PTS*${speedFactor.toFixed(4)}`);
          }

          /** 音频变速：atempo 限制在 [0.5, 2.0]，超出范围需链式组合 */
          if (speedFactor !== 1.0) {
            let atempo = 1.0 / speedFactor;
            const atempoChain: string[] = [];
            while (atempo > 2.0) {
              atempoChain.push('atempo=2.0');
              atempo /= 2.0;
            }
            while (atempo < 0.5) {
              atempoChain.push('atempo=0.5');
              atempo /= 0.5;
            }
            atempoChain.push(`atempo=${atempo.toFixed(4)}`);
            audioFilter.push(atempoChain.join(','));
          }

          /** 极端慢放（factor > 1.5）时启用光流补帧 */
          if (speedFactor > 1.5) {
            videoFilter.push('minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:me_mode=bidir');
          }

          /** 🎬 转场淡变：淡变时长取 0.4s 与片段的 1/4 中较小值，绝不重叠下一段（总时长不变） */
          const clipSec = Math.max(0.05, duration * speedFactor);
          const fadeSec = Math.min(TRANSITION_SEC, clipSec / 4);
          if (fadeIn) videoFilter.push(`fade=t=in:st=0:d=${fadeSec.toFixed(3)}`);
          if (fadeOut) {
            videoFilter.push(`fade=t=out:st=${Math.max(0, clipSec - fadeSec).toFixed(3)}:d=${fadeSec.toFixed(3)}`);
          }

          const { crf: segCrf, preset: segPreset } = resolveX264Params(job);
          const vfArgs = videoFilter.length > 0 ? ['-vf', videoFilter.join(',')] : [];
          const afArgs = audioFilter.length > 0 ? ['-af', audioFilter.join(',')] : [];
          await this.execFfmpeg([
            '-y', '-ss', startSec.toString(),
            '-i', job.mediaPath,
            '-t', duration.toString(),
            ...vfArgs,
            ...afArgs,
            '-c:v', 'libx264', '-preset', segPreset, '-crf', segCrf,
            '-c:a', 'aac', '-b:a', '128k',
            '-avoid_negative_ts', 'make_zero',
            segPath,
          ]);
        } else {
          /** 普通模式：流复制，不重编码 */
          await this.execFfmpeg([
            '-y', '-ss', startSec.toString(),
            '-i', job.mediaPath,
            '-t', duration.toString(),
            '-c', 'copy',
            '-avoid_negative_ts', 'make_zero',
            segPath,
          ]);
        }

        if (fs.existsSync(segPath) && fs.statSync(segPath).size > 0) {
          segments.push(segPath);
        }
      } catch (err: any) {
        AppLogger.warn(LOG_TAGS.EXPORT, `[FFmpegRenderer] 镜头 ${shot.id} 截取失败:`, err.message);
      }
    }
    return segments;
  }

  /** 步骤 2: 使用 concat 协议串联所有片段（兼容混合 ts/mp4 格式） */
  private async concatSegments(segments: string[], workDir: string, job: RenderJob): Promise<string> {
    const concatFile = path.join(workDir, 'concat_list.txt');
    const concatContent = segments.map(s => `file '${s.replace(/\\/g, '/')}'`).join('\n');
    fs.writeFileSync(concatFile, concatContent, 'utf-8');

    /** 检查是否有变速片段（mp4 格式），如果有则统一重编码 concat */
    const hasReencoded = segments.some(s => s.endsWith('.mp4'));
    const outputPath = path.join(workDir, 'video_only.ts');

    if (hasReencoded) {
      /** 混合格式：必须重编码 concat */
      const { crf, preset } = resolveX264Params(job);
      await this.execFfmpeg([
        '-y', '-f', 'concat', '-safe', '0',
        '-i', concatFile,
        '-c:v', 'libx264', '-preset', preset, '-crf', crf,
        '-c:a', 'aac', '-b:a', '128k',
        outputPath,
      ]);
    } else {
      /** 纯 TS 格式：流复制 concat */
      await this.execFfmpeg([
        '-y', '-f', 'concat', '-safe', '0',
        '-i', concatFile,
        '-c', 'copy',
        outputPath,
      ]);
    }
    return outputPath;
  }

  /** 步骤 3: 混合音频轨道（TTS 配音 + 原声段源音频 + BGM 降音至 30%） */
  private async mixAudio(job: RenderJob, workDir: string): Promise<string | null> {
    // 收集所有音频输入：TTS 配音路径 + 原声段从源视频提取的原声
    const audioInputs: string[] = [];
    const audioDelays: number[] = [];
    let cumulativeTime = 0;
    /** 临时提取的原声音频文件序号 */
    let originalIdx = 0;

    for (const shot of job.shots) {
      const shotDur = shot.endTime - shot.startTime;
      const isOriginal = shot.keepOriginalAudio === true;

      if (isOriginal) {
        // 🎬 原声段：不配 TTS，须从源视频对应时间窗 [start, end] 提取原声
        if (job.mediaPath && shotDur > 0) {
          const origPath = path.join(workDir, `original_${originalIdx++}.wav`);
          // 变速原声段：音频同样需变速（speedFactor 与视频一致），否则音画时长不符
          const spd = shot.speedFactor && shot.speedFactor !== 1.0 ? shot.speedFactor : null;
          const vfArgs: string[] = [];
          if (spd) {
            // atempo 链式组合（限制 [0.5, 2.0]），与视频 setpts 语义一致（spd>1 快进 → 音频加速）
            let atempo = spd;
            const chain: string[] = [];
            while (atempo > 2.0) { chain.push('atempo=2.0'); atempo /= 2.0; }
            while (atempo < 0.5) { chain.push('atempo=0.5'); atempo /= 0.5; }
            chain.push(`atempo=${atempo.toFixed(4)}`);
            vfArgs.push('-af', chain.join(','));
          }
          try {
            await this.execFfmpeg([
              '-y', '-ss', shot.startTime.toString(),
              '-i', job.mediaPath,
              '-t', shotDur.toString(),
              ...vfArgs,
              '-vn', '-c:a', 'pcm_s16le',
              origPath,
            ]);
            if (fs.existsSync(origPath) && fs.statSync(origPath).size > 0) {
              audioInputs.push(origPath);
              audioDelays.push(cumulativeTime * 1000); // 延迟到镜头时间线起点
            }
          } catch (err: any) {
            AppLogger.warn(LOG_TAGS.EXPORT, `[FFmpegRenderer] 原声段 ${shot.id} 提取原声失败:`, err.message);
          }
        }
      } else if (shot.ttsAudioPath && fs.existsSync(shot.ttsAudioPath)) {
        audioInputs.push(shot.ttsAudioPath);
        audioDelays.push(cumulativeTime * 1000); // FFmpeg 延迟单位是毫秒
        // 🎬 阶段 A：合并组内兄弟段的子配音（相对镜头起点偏移，秒）
        for (const t of shot.ttsAudioTracks || []) {
          if (t.path && fs.existsSync(t.path)) {
            audioInputs.push(t.path);
            audioDelays.push((cumulativeTime + t.offsetSec) * 1000);
          }
        }
      }
      cumulativeTime += shotDur;
    }

    if (audioInputs.length === 0) return null;

    const outputPath = path.join(workDir, 'mixed_audio.aac');
    const args: string[] = ['-y'];

    // 添加所有音频输入
    for (const input of audioInputs) {
      args.push('-i', input);
    }

    // 构建 amix 滤镜：混合所有轨道，每轨延迟到对应时间点
    const filterParts = audioInputs.map((_, i) => {
      const delayMs = audioDelays[i];
      return `[${i}:a]adelay=${delayMs}|${delayMs}[a${i}]`;
    });

    const inputs = audioInputs.map((_, i) => `[a${i}]`).join('');
    const amixInputs = audioInputs.length;
    filterParts.push(`${inputs}amix=inputs=${amixInputs}:duration=longest[aout]`);

    args.push('-filter_complex', filterParts.join(';'));
    args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k', outputPath);

    await this.execFfmpeg(args);

    // 如果有 BGM，再混入（降音到 30%）
    if (job.bgmPath && fs.existsSync(job.bgmPath)) {
      const finalPath = path.join(workDir, 'mixed_audio_final.aac');
      await this.execFfmpeg([
        '-y',
        '-i', outputPath,
        '-i', job.bgmPath,
        '-filter_complex', '[0:a]volume=1[a1];[1:a]volume=0.3[a2];[a1][a2]amix=inputs=2:duration=first[aout]',
        '-map', '[aout]', '-c:a', 'aac', '-b:a', '192k',
        finalPath,
      ]);
      return finalPath;
    }

    return outputPath;
  }

  /** 步骤 4: 合成视频轨 + 音频轨 + 可选字幕烧录 → 最终 MP4 */
  private async composeFinalVideo(
    videoPath: string,
    audioPath: string | null,
    subtitlePath: string | undefined,
    outputPath: string,
    job?: RenderJob,
  ): Promise<void> {
    const args: string[] = ['-y', '-i', videoPath];

    if (audioPath) {
      args.push('-i', audioPath);
    }

    // 视频编码参数
    const videoFilter: string[] = [];
    // 画幅 + 分辨率：按目标档位缩放并裁剪到精确比例
    const { width, height } = resolveOutputSize(job?.resolution, job?.ratio);
    videoFilter.push(`scale=${width}:${height}:force_original_aspect_ratio=decrease,crop=${width}:${height}`);

    if (subtitlePath && fs.existsSync(subtitlePath)) {
      // 烧录字幕（路径需要转义冒号）
      const escapedSubPath = subtitlePath.replace(/\\/g, '/').replace(/:/g, '\\:');
      videoFilter.push(`subtitles='${escapedSubPath}'`);
    }

    if (videoFilter.length > 0) {
      args.push('-vf', videoFilter.join(','));
    }

    // 预览模式：低码率快速导出；否则标准质量
    const preset = job?.preview ? 'ultrafast' : 'medium';
    const crf = job?.preview ? '28' : '23';
    // 目标帧率：缺省保持源帧率
    if (job?.fps) {
      args.push('-r', String(job.fps));
    }
    /** 🎚️ 成片面板指定的目标码率优先（预览模式除外，预览固定走 CRF 快速档） */
    const targetKbps = job?.videoBitrateKbps;
    if (!job?.preview && typeof targetKbps === 'number' && targetKbps > 0) {
      args.push(
        '-c:v', 'libx264', '-preset', preset,
        '-b:v', `${targetKbps}k`,
        '-maxrate', `${targetKbps}k`,
        '-bufsize', `${targetKbps * 2}k`,
      );
    } else {
      args.push('-c:v', 'libx264', '-preset', preset, '-crf', crf);
    }

    if (audioPath) {
      args.push('-c:a', 'aac', '-b:a', '192k', '-map', '0:v:0', '-map', '1:a:0');
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k');
    }

    args.push('-movflags', '+faststart', outputPath);
    await this.execFfmpeg(args);
  }

  /** 执行 FFmpeg 命令并等待完成，abort 时可终止子进程 */
  private execFfmpeg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const safeArgs = args.filter(a => a !== undefined && a !== null).map(String);
      const child = spawn(this.ffmpegExe, safeArgs, { windowsHide: true });
      this.activeChild = child; // 记录引用，abort 时可 kill
      ProcessManager.setBackground(child.pid ?? 0); // 🔧 R8（PR-3）：渲染 ffmpeg 设 below-normal 优先级 + 限核亲和，避免导出时界面卡顿

      let stderr = '';
      child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

      child.on('close', (code) => {
        this.activeChild = null; // 进程结束，清除引用
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-500)}`));
      });

      child.on('error', (err) => {
        this.activeChild = null;
        reject(err);
      });
      ProcessManager.register(child, 'FFmpeg-Render');
    });
  }

  /** 清理临时文件 */
  private cleanupTemp(workDir: string): void {
    try {
      if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
    } catch { /* 静默 */ }
  }

  /** 发送进度回调 */
  private reportProgress(job: RenderJob, percent: number, step: string, currentShot: number): void {
    job.onProgress?.({ percent, step, currentShot, totalShots: job.shots.length });
  }

  /** 构建失败结果 */
  private fail(outputPath: string, error: string): RenderResult {
    // 尝试清理可能已生成的不完整文件
    try { if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); } catch {}
    return { success: false, outputPath: '', duration: 0, error };
  }
}
