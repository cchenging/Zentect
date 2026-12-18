// 📁 路径: src/main/controllers/MediaController.ts
// P0 · 契约收拢：抽帧策略统一走 normalizeFrameStrategy 归一化为 2 枚举；
// PRECISE_SINGLE 不再作为抽帧策略，改由 MEDIA_SCREENSHOT_AT 独立 API 提供。
import { app, dialog } from 'electron';
import { spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { IpcRouter } from '../core/IpcRouter';
import { JobScheduler } from '../core/JobScheduler';
import { IPC_CHANNELS } from '../../modules/infra/ipc/IpcConstants';
import { AppError, ErrorCode } from '../../modules/infra/error/AppError';
import { ALL_MEDIA_EXTENSIONS } from '../../modules/infra/i18n/dictionary';
import { MediaService } from '../services/MediaService';
import { PathManager } from '../utils/pathManager';
import { AppLogger } from '../core/AppLogger';
import { ProcessManager } from '../utils/processManager';
import { LOG_TAGS } from '../../modules/infra/logger/LogConstants';
import { VideoProcessor } from '../engine/media/VideoProcessor';
// 时间线画面轨：按可视时间网格批量抽真实帧并磁盘复用
import { getTimelineStrip } from '../services/TimelineStripService';
// magic:// 协议路径脱水为物理绝对路径（封面 data URL 通道输入可能是 magic 形态）
import { dehydrateMagicPath } from '../engine/utils/pathUtils';
// P0 · 抽帧契约唯一真源（含兼容映射）
import type { MediaProbeInfo } from '../../shared/types';
import { normalizeFrameStrategy, type DensityPreset } from '../../modules/media/frames';

export class MediaController {
  private mediaService = new MediaService();

  /** ffprobe 有理数帧率（如 24000/1001）→ 浮点帧率；非法返回 0 */
  private static parseRate(rate?: string): number {
    if (!rate) return 0;
    const [n, d] = String(rate).split('/').map(Number);
    if (Number.isFinite(n) && Number.isFinite(d) && d > 0) return n / d;
    const v = Number(rate);
    return Number.isFinite(v) ? v : 0;
  }

  /**
   * 媒体探测：ffprobe 读容器/视频流/音频流 + fs.stat 读体积。
   * 失败时返回空对象，不抛错（信息面板缺项即可，不影响播放）。
   */
  private probeMedia(filePath: string): Promise<Partial<MediaProbeInfo>> {
    return new Promise((resolve) => {
      const ffprobeExe = PathManager.getBinPath(process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
      if (!ffprobeExe || !fs.existsSync(ffprobeExe)) {
        resolve({});
        return;
      }
      const child = spawn(
        ffprobeExe,
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { windowsHide: true },
      );
      ProcessManager.register(child, 'FFprobe-媒体信息');
      let out = '';
      child.stdout?.on('data', (chunk) => { out += String(chunk); });
      child.on('error', () => resolve({}));
      child.on('close', () => {
        try {
          const json = JSON.parse(out || '{}');
          const streams: any[] = Array.isArray(json.streams) ? json.streams : [];
          const video = streams.find((s) => s.codec_type === 'video');
          const audio = streams.find((s) => s.codec_type === 'audio');
          const format = json.format || {};
          const bitrate = Number(format.bit_rate || video?.bit_rate || 0);
          const fps = MediaController.parseRate(video?.avg_frame_rate || video?.r_frame_rate);
          resolve({
            width: Number(video?.width) || undefined,
            height: Number(video?.height) || undefined,
            fps: fps > 0 ? fps : undefined,
            codec: typeof video?.codec_name === 'string' ? video.codec_name : undefined,
            bitrateKbps: bitrate > 0 ? Math.round(bitrate / 1000) : undefined,
            durationSec: Number(format.duration) || undefined,
            audioChannels: Number(audio?.channels) || undefined,
            container: typeof format.format_name === 'string' ? format.format_name : undefined,
          });
        } catch {
          resolve({});
        }
      });
    });
  }

  /** 图片扩展名 → MIME（仅放行图片，防任意文件读取） */
  private static readonly IMAGE_MIME: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
  };

  /** 🔍 诊断一次性日志标记（定位封面显示问题后移除） */
  private static diagLogged = false;

  /**
   * 封面 data URL 通道（2026-09-05）：绕过 magic:// 协议图片上屏黑。
   * 读本地图片文件 → base64 data URL；失败返回空串（前端显示文字占位）。
   * 输入兼容三种形态：绝对路径 / magic://local/跨盘符 / magic://{projectId}/相对，
   * 统一经 dehydrateMagicPath 脱水为物理绝对路径后 fs.stat/readFile。
   * 每个空串分支均打日志，便于从主进程日志直接判定根因。
   */
  private async readImageAsDataUrl(rawPath: unknown): Promise<string> {
    if (typeof rawPath !== 'string' || !rawPath) {
      AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 封面 data URL 空输入', { rawPath });
      return '';
    }
    const absPath = dehydrateMagicPath(rawPath);
    if (!absPath || !path.isAbsolute(absPath)) {
      AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 封面路径脱水后非绝对路径', { rawPath, absPath });
      return '';
    }
    const ext = path.extname(absPath).toLowerCase();
    const mime = MediaController.IMAGE_MIME[ext];
    if (!mime) {
      AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 封面扩展名不在白名单', { rawPath, absPath, ext });
      return '';
    }
    try {
      const stat = await fs.promises.stat(absPath);
      // 仅文件 + 尺寸上限（8MB）防大图 base64 内存爆炸
      if (!stat.isFile()) {
        AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 封面路径非文件', { rawPath, absPath });
        return '';
      }
      if (stat.size <= 0 || stat.size > 8 * 1024 * 1024) {
        AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 封面尺寸越界', { rawPath, absPath, size: stat.size });
        return '';
      }
      const buf = await fs.promises.readFile(absPath);
      const url = `data:${mime};base64,${buf.toString('base64')}`;
      // 🔍 诊断埋点（定位后移除）：确认 IPC 确实被调用并成功返回
      if (!MediaController.diagLogged) {
        MediaController.diagLogged = true;
        AppLogger.info(LOG_TAGS.MEDIA_ENGINE, `[MediaController] 封面 data URL 通道成功: ${rawPath} → ${absPath} bytes=${stat.size} urlLen=${url.length}`);
      }
      return url;
    } catch (err) {
      AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 封面 data URL 读取失败', { rawPath, absPath, err: (err as Error)?.message });
      return '';
    }
  }

  /**
   * 轻量封面：输入 seek 抽 1 帧并缩到 320 宽。
   * 不用批量抽帧服务（会全片做场景检测，长视频 CPU 很高）。
   */
  private async extractCover(videoPath: string, outputPath: string): Promise<string> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    if (!fs.existsSync(ffmpegExe)) return '';
    const run = (seek: string) => new Promise<boolean>((resolve) => {
      const args = [
        '-y', '-ss', seek, '-i', videoPath,
        '-frames:v', '1', '-vf', 'scale=320:-2', '-q:v', '5',
        outputPath,
      ];
      const child = spawn(ffmpegExe, args, { windowsHide: true });
      ProcessManager.register(child, 'FFmpeg-暂存封面');
      child.on('close', () => resolve(fs.existsSync(outputPath)));
      child.on('error', () => resolve(false));
    });
    if (await run('1')) return outputPath;
    // <1s 的短片从 0 秒取
    if (await run('0')) return outputPath;
    return '';
  }

  public register() {
    IpcRouter.handle(IPC_CHANNELS.MEDIA_GET_INFO, async (_e, rawPath: unknown) => {
      if (typeof rawPath !== 'string' || !rawPath) return null;
      const filePath = dehydrateMagicPath(rawPath);
      if (!filePath || !path.isAbsolute(filePath)) return null;
      try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) return null;
        const info = await this.probeMedia(filePath);
        return { ...info, sizeBytes: stat.size };
      } catch (err: any) {
        AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 媒体信息探测失败', {
          rawPath,
          err: err?.message,
        });
        return null;
      }
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_GET_IMAGE_DATA_URL, async (_e, absoluteFilePath: unknown) => {
      return this.readImageAsDataUrl(absoluteFilePath);
    });

    /**
     * 首页暂存视频封面：直接对任意本地视频抽 1 帧并返回 data URL。
     * 走与素材导入同一套 VideoProcessor，不建项目、不落库。
     */
    IpcRouter.handle(IPC_CHANNELS.MEDIA_THUMBNAIL, async (_e, filePath: unknown) => {
      if (typeof filePath !== 'string' || !filePath || !path.isAbsolute(filePath)) return '';
      try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) return '';
        const tmpDir = path.join(app.getPath('temp'), 'zentect-staged-thumbs');
        await fs.promises.mkdir(tmpDir, { recursive: true });
        const safeBase = path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
        const key = `staged_${stat.size}_${Math.round(stat.mtimeMs)}_${safeBase}`;
        const cached = (await fs.promises.readdir(tmpDir)).find((n) => n.startsWith(key));
        if (cached) return this.readImageAsDataUrl(path.join(tmpDir, cached));
        const frame = await this.extractCover(filePath, path.join(tmpDir, `${key}.jpg`));
        return frame ? this.readImageAsDataUrl(frame) : '';
      } catch (err: any) {
        AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[MediaController] 暂存视频封面失败', {
          filePath,
          err: err?.message,
        });
        return '';
      }
    });
    IpcRouter.handle(IPC_CHANNELS.MEDIA_IMPORT, async (_, projectId: string, filePaths: string[]) => {
      if (!projectId) {
        throw new AppError(ErrorCode.FS_PATH_INVALID, 'Project ID is required');
      }

      if (!filePaths || filePaths.length === 0) {
        const { canceled, filePaths: selectedPaths } = await dialog.showOpenDialog({
          title: '导入媒体素材',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'Media Files', extensions: [...ALL_MEDIA_EXTENSIONS] }]
        });
        if (canceled || selectedPaths.length === 0) {
          return [];
        }
        filePaths = selectedPaths;
      }

      const newMediaItems = await this.mediaService.importMedia(projectId, filePaths, PathManager, VideoProcessor);

      // 补全封面字段一致性
      if (Array.isArray(newMediaItems)) {
        return newMediaItems.map(m => {
          const obj = JSON.parse(JSON.stringify(m));
          if (obj.coverPath && !obj.cover) obj.cover = obj.coverPath;
          if (obj.cover && !obj.coverPath) obj.coverPath = obj.cover;
          return obj;
        });
      }
      return newMediaItems;
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_UPDATE, async (_, mediaId: string, data: any) => {
      if (!mediaId) {
        throw new AppError(ErrorCode.FS_PATH_INVALID, 'Media ID is required');
      }
      await this.mediaService.updateMedia(mediaId, data);
      return { success: true };
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_PROCESS, async (_, projectId: string, activeMedia: any, config: any) => {
      if (!activeMedia || !activeMedia.filePath) {
        throw new AppError(ErrorCode.FS_FILE_NOT_FOUND, 'Invalid media file path');
      }
      /** 将 magic:// URL 还原为物理绝对路径，FFmpeg 无法识别 magic:// 协议 */
      let physicalPath = activeMedia.filePath;
      const projectDir = PathManager.getProjectDir(projectId);
      if (physicalPath.startsWith('magic://')) {
        const prefix = `magic://${projectId}/`;
        if (physicalPath.startsWith(prefix)) {
          /** 项目内相对路径：magic://{projectId}/videos/xxx.mp4 → videos/xxx.mp4 */
          const relativePath = physicalPath.replace(prefix, '');
          physicalPath = path.isAbsolute(relativePath) ? relativePath : path.join(projectDir, relativePath);
        } else if (physicalPath.startsWith('magic://local/')) {
          /** 跨盘符绝对路径：magic://local/F:/Videos/test.mp4 → F:\Videos\test.mp4 */
          physicalPath = physicalPath.replace('magic://local/', '').replace(/\//g, '\\');
        } else {
          /** 兜底：无法识别的 magic:// 格式，拼接项目目录 */
          physicalPath = path.join(projectDir, physicalPath.replace(/^magic:\/\/[^/]+\//, ''));
        }
        AppLogger.info(LOG_TAGS.MEDIA_ENGINE, '[MediaController] magic:// 路径脱水完成', { original: activeMedia.filePath, physicalPath });
      }
      const scheduler = JobScheduler.getInstance();
      scheduler.addExtractionJob(projectId, activeMedia.id, physicalPath, config);
      return { success: true };
    });

    /**
     * P0 · 轻量抽帧通道：只执行抽帧，不跑全管线
     * 用于前端"开始提取"按钮的即时反馈闭环。
     * 策略统一归一化为 AUTO_ADAPTIVE | UNIFORM_FPS；定点截图请走 MEDIA_SCREENSHOT_AT。
     */
    IpcRouter.handle(IPC_CHANNELS.MEDIA_EXTRACT_FRAMES, async (_, payload: {
      mediaId: string; projectId: string; strategy: string; fps: number;
      sceneThreshold: number; minFrameInterval?: number; timePoint?: number;
      /** P0 新增：抽帧密度预设（预算封顶 SSOT） */
      densityPreset?: DensityPreset;
      /** P0 新增：显式 maxFrames 封顶（调试或 UNIFORM_FPS） */
      maxFrames?: number;
      /** P0 新增：BudgetClipper 超预算容忍度（默认 0.1） */
      budgetToleranceRatio?: number;
      /** P2 新增：声画锚定配置（追加式；默认启用；UNIFORM_FPS gate=空） */
      asrSampling?: import('../../modules/media/frames/backend/AsrAnchorMatcher').AsrAnchoringConfig;
      /** P2 新增：上游 ASR 台词（Step1 ASR 产生）；不传=空数组跳过，不 crash */
      asrLines?: import('../../shared/types/entities/editor').AsrLine[];
    }) => {
      const {
        mediaId, projectId, fps, sceneThreshold, minFrameInterval, timePoint,
        densityPreset, maxFrames, budgetToleranceRatio,
        asrSampling, asrLines,
      } = payload;
      const rawStrategy = payload.strategy;

      // P0 · PRECISE_SINGLE 守卫：定点截图不走批量抽帧主流程
      const isPreciseSingle = (raw: string | null | undefined) => {
        if (!raw) return false;
        const r = String(raw).trim().toLowerCase().replace(/[\s-]/g, '_');
        return r === 'precise_single' || r === 'precise' || r === 'precise_one' || r === 'single_frame';
      };
      if (isPreciseSingle(rawStrategy)) {
        throw new AppError(
          ErrorCode.SYS_INVALID_INPUT,
          `[MediaController] 策略 "${rawStrategy}"（定点截图）已不再作为批量抽帧策略。` +
          `请调用 ${IPC_CHANNELS.MEDIA_SCREENSHOT_AT} 独立 API（传入 timePoint）。`
        );
      }

      if (!mediaId || !projectId) {
        throw new AppError(ErrorCode.FS_PATH_INVALID, 'mediaId 和 projectId 必填');
      }

      /** 从 DB 获取媒体信息 */
      const mediaItem = await this.mediaService.getMediaById(mediaId);
      if (!mediaItem) {
        throw new AppError(ErrorCode.FS_FILE_NOT_FOUND, `媒体资产不存在: ${mediaId}`);
      }

      /** magic:// 路径脱水 */
      let physicalPath = mediaItem.filePath || '';
      const projectDir = PathManager.getProjectDir(projectId);
      if (physicalPath.startsWith('magic://')) {
        const prefix = `magic://${projectId}/`;
        if (physicalPath.startsWith(prefix)) {
          const relativePath = physicalPath.replace(prefix, '');
          physicalPath = path.isAbsolute(relativePath) ? relativePath : path.join(projectDir, relativePath);
        } else if (physicalPath.startsWith('magic://local/')) {
          physicalPath = physicalPath.replace('magic://local/', '').replace(/\//g, '\\');
        } else {
          physicalPath = path.join(projectDir, physicalPath.replace(/^magic:\/\/[^/]+\//, ''));
        }
      }

      if (!fs.existsSync(physicalPath)) {
        throw new AppError(ErrorCode.FS_FILE_NOT_FOUND, `物理文件不存在: ${physicalPath}`);
      }

      /** 构建输出目录：统一走 PathManager 标准路径，确保与全管线一致 */
      const framesDir = path.join(PathManager.getProjectExtractionsDir(projectId, 'frames'), mediaId);
      if (!fs.existsSync(framesDir)) {
        fs.mkdirSync(framesDir, { recursive: true });
      }

      /** P0 · 策略名归一化（所有历史别名 → 2 值枚举） */
      const resolvedStrategy = normalizeFrameStrategy(rawStrategy, 'AUTO_ADAPTIVE');

      /** 调用 VideoProcessor 轻量抽帧（透传 P0 densityPreset / maxFrames / tolerance + P2 asrSampling/asrLines） */
      const telemetry = await VideoProcessor.extractFrames(physicalPath, framesDir, mediaId, {
        strategy: resolvedStrategy,
        fps: fps || 2,
        // sceneThreshold/minFrameInterval 不再强制给默认 → 由 Service 层结合 densityPreset 派生
        sceneThreshold,
        minFrameInterval,
        timePoint,
        // 🎭 追加式后处理：清晰度/黑屏过滤 + 静态去重 + P0 预算封顶，
        //   避免长镜头静态画面按 minFrameInterval 兜底抽出的重复帧污染 DB
        postProcess: true,
        densityPreset,
        maxFrames,
        budgetToleranceRatio,
        // P2：声画锚定（上游传则执行；不传或空数组安全跳过）
        asrSampling,
        asrLines,
      });

      /** 结果写 DB — 帧路径转为 magic:// 协议 */
      const framePaths = telemetry.files || [];
      const magicFramePaths = framePaths.map((p: string) => {
        const relative = path.relative(projectDir, p).replace(/\\/g, '/');
        return `magic://${projectId}/${relative}`;
      });

      await this.mediaService.updateMedia(mediaId, {
        frames: magicFramePaths,
        frameCount: telemetry.metrics?.frameCount || framePaths.length,
        status: 'parsed',
      });

      AppLogger.info(LOG_TAGS.MEDIA_ENGINE, `[MediaController] 轻量抽帧完成`, {
        mediaId, strategy: resolvedStrategy, densityPreset, maxFrames,
        frameCount: framePaths.length,
      });

      return {
        success: true,
        frameCount: framePaths.length,
        previewUrls: magicFramePaths.slice(0, 30),
      };
    });

    /**
     * P0 · 新增：定点精准截图独立 API（替代原 PRECISE_SINGLE 策略）。
     * 入参 timePoint 单位为秒（允许小数）。内部复用抽帧能力的 single-seek 子流程，
     * 不经过 BudgetClipper 预算裁剪，直接返回一张或零张截图。
     */
    IpcRouter.handle(IPC_CHANNELS.MEDIA_SCREENSHOT_AT, async (_, payload: {
      mediaId: string;
      projectId: string;
      /** 截图时间点（秒） */
      timePoint: number;
      /** 输出宽度（默认 1024） */
      scale?: number;
      /** JPEG 质量 2-31（越小越好，默认 3） */
      quality?: number;
      /** 可选：输出文件名（不含扩展名）；默认 screenshot_<ms> */
      outputName?: string;
    }) => {
      const { mediaId, projectId, timePoint, scale, quality, outputName } = payload;
      if (!mediaId || !projectId) {
        throw new AppError(ErrorCode.FS_PATH_INVALID, 'mediaId 和 projectId 必填');
      }
      if (typeof timePoint !== 'number' || isNaN(timePoint) || timePoint < 0) {
        throw new AppError(ErrorCode.SYS_INVALID_INPUT, 'timePoint 必须为非负秒数（number）');
      }

      /** 从 DB 获取媒体信息 */
      const mediaItem = await this.mediaService.getMediaById(mediaId);
      if (!mediaItem) {
        throw new AppError(ErrorCode.FS_FILE_NOT_FOUND, `媒体资产不存在: ${mediaId}`);
      }

      /** magic:// 路径脱水 */
      let physicalPath = mediaItem.filePath || '';
      const projectDir = PathManager.getProjectDir(projectId);
      if (physicalPath.startsWith('magic://')) {
        const prefix = `magic://${projectId}/`;
        if (physicalPath.startsWith(prefix)) {
          const relativePath = physicalPath.replace(prefix, '');
          physicalPath = path.isAbsolute(relativePath) ? relativePath : path.join(projectDir, relativePath);
        } else if (physicalPath.startsWith('magic://local/')) {
          physicalPath = physicalPath.replace('magic://local/', '').replace(/\//g, '\\');
        } else {
          physicalPath = path.join(projectDir, physicalPath.replace(/^magic:\/\/[^/]+\//, ''));
        }
      }

      if (!fs.existsSync(physicalPath)) {
        throw new AppError(ErrorCode.FS_FILE_NOT_FOUND, `物理文件不存在: ${physicalPath}`);
      }

      /** 构建输出目录：与 frames 输出同级，保持 DB frames 协议一致 */
      const framesDir = path.join(PathManager.getProjectExtractionsDir(projectId, 'frames'), mediaId);
      if (!fs.existsSync(framesDir)) {
        fs.mkdirSync(framesDir, { recursive: true });
      }

      // P0 · screenshotAt 骨架：内部走 extractFrames + UNIFORM_FPS + timePoint 定点，
      // 但不经过 BudgetClipper（定点截图不存在预算概念）。
      // 决策点①：定点截图保留 scale/quality 控件（交互/导出层，非同 Pipeline 抽帧）。
      //  - scale → frameCap：交 resolveGoldenWidth 处理，源长边大于 scale 才缩，否则保持原始（不放大）
      //  - quality → jpegQuality：覆盖输出 JPEG 画质（-q:v），缺省回落系统黄金值 2
      const telemetry = await VideoProcessor.extractFrames(physicalPath, framesDir, mediaId, {
        // P0 约定：定点截图内部仍走 AUTO_ADAPTIVE 策略 + 传 timePoint，
        // Strategy.buildExtractCommand() 会生成单帧 seek 命令；
        // 显式关闭后处理 BudgetClipper 不会影响单张，但我们也传 densityPreset 为 undefined。
        strategy: 'AUTO_ADAPTIVE',
        fps: 1,
        timePoint,
        frameCap: scale,
        jpegQuality: quality,
        // 定点截图：关闭追加式后处理里的 BudgetClipper（虽然这里只有一张）
        postProcess: false,
      });

      const framePaths = telemetry.files || [];
      if (framePaths.length === 0) {
        throw new AppError(ErrorCode.MEDIA_PARSE_FAILED, `截图失败：无法在 timePoint=${timePoint}s 处抽取帧`);
      }
      const outputAbs = framePaths[0];

      /** 如需重命名 */
      let finalAbs = outputAbs;
      if (outputName) {
        const dest = path.join(path.dirname(outputAbs), `${outputName.replace(/[^\w\-\u4e00-\u9fff.]/g, '_')}.jpg`);
        try {
          if (fs.existsSync(dest)) fs.unlinkSync(dest);
          fs.renameSync(outputAbs, dest);
          finalAbs = dest;
        } catch (err) {
          AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, `[screenshotAt] 重命名失败，使用原文件名`, { err });
        }
      }

      /** 相对路径 → magic:// 协议 */
      const relative = path.relative(projectDir, finalAbs).replace(/\\/g, '/');
      const magicPath = `magic://${projectId}/${relative}`;

      AppLogger.info(LOG_TAGS.MEDIA_ENGINE, `[MediaController] 定点截图完成`, {
        mediaId, timePoint, sizeMB: telemetry.metrics?.totalSizeMB || 0,
      });

      return {
        success: true,
        framePath: magicPath,
        sizeBytes: telemetry.metrics?.totalSizeMB ? Math.round(telemetry.metrics.totalSizeMB * 1024 * 1024) : 0,
      };
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_TIMELINE_STRIP, async (_, payload: {
      projectId: string;
      mediaId: string;
      startSec: number;
      endSec: number;
      intervalSec: number;
      width?: number;
    }) => {
      const { projectId, mediaId, startSec, endSec, intervalSec, width } = payload || ({} as any);
      if (!projectId || !mediaId) return [];
      const mediaItem = await this.mediaService.getMediaById(mediaId);
      if (!mediaItem?.filePath) return [];
      // 物理路径脱水：绝对路径 / magic://local / magic://{projectId} 相对路径
      const physicalPath = dehydrateMagicPath(mediaItem.filePath);
      if (!physicalPath || !path.isAbsolute(physicalPath)) return [];
      return getTimelineStrip({
        projectId,
        mediaId,
        mediaPath: physicalPath,
        startSec: Number(startSec) || 0,
        endSec: Number(endSec) || 0,
        intervalSec: Number(intervalSec) || 1,
        width,
      });
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_CANCEL, async (_, mediaId: string) => {
      const scheduler = JobScheduler.getInstance();
      scheduler.cancelJob(mediaId);
      return { success: true };
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_DELETE, async (_, projectId: string, mediaId: string) => {
      if (!projectId || !mediaId) {
        throw new AppError(ErrorCode.FS_PATH_INVALID, 'Project ID and Media ID are required');
      }
      const success = await this.mediaService.deleteMedia(projectId, mediaId);
      return { success };
    });

    IpcRouter.handle(IPC_CHANNELS.MEDIA_GET_BY_PROJECT, async (_, projectId: string) => {
      if (!projectId) {
        throw new AppError(ErrorCode.FS_PATH_INVALID, 'Project ID is required');
      }
      
      const medias = await this.mediaService.getMediaByProject(projectId);

      const mappedMedias = medias.map(m => {
        const obj = JSON.parse(JSON.stringify(m));
        const rawCover = obj.cover || obj.coverPath || '';
        
        if (rawCover) {
          if (!/^magic:\/\//i.test(rawCover) && !/^(https?:\/\/|file:\/\/|data:image)/i.test(rawCover) && !path.isAbsolute(rawCover)) {
            const fileName = rawCover.includes('/') || rawCover.includes('\\')
              ? rawCover.replace(/^thumbnails\//i, '')
              : rawCover;
            obj.cover = `magic://${projectId}/thumbnails/${fileName}`;
            obj.coverPath = obj.cover;
          } else if (!/^magic:\/\//i.test(rawCover)) {
            obj.cover = rawCover;
            obj.coverPath = rawCover;
          }
        }
        return obj;
      });

      return { success: true, data: mappedMedias };
    });
  }
}
