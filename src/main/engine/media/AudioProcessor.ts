// 📁 路径：src/main/engine/media/AudioProcessor.ts
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { PythonClient } from '../PythonClient';
import { PathManager } from '../../utils/pathManager';
import { ProcessManager } from '../../utils/processManager';
import { AppLogger } from '../../core/AppLogger';
import { buildTtsLoudnessFilter, parseLoudnormMeasurement, TTS_LOUDNORM_TARGET, type LoudnormMeasurement } from './loudnorm';

export class AudioProcessor {
  private static FFMPEG_DURATION_REGEX = /Duration: (\d{2}:\d{2}:\d{2}\.\d{2})/;
  private static FFMPEG_TIME_REGEX = /time=(\d{2}:\d{2}:\d{2}\.\d{2})/;

  /** 从视频中提取音频轨道为 16kHz WAV，供 ASR 识别使用 */
  public static async separateAudio(
    inputPath: string,
    outputPath: string,
    _mediaId: string,
    inPoint?: number,
    outPoint?: number,
    signal?: AbortSignal
  ): Promise<boolean | string> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    if (!fs.existsSync(ffmpegExe)) {
      AppLogger.warn('AudioProcessor', 'FFmpeg not found, skipping audio extraction');
      return false;
    }

    if (!fs.existsSync(inputPath)) {
      AppLogger.warn('AudioProcessor', `Input file not found: ${inputPath}`);
      return false;
    }

    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const args: string[] = ['-y', '-i', inputPath];
    if (inPoint !== undefined) args.push('-ss', inPoint.toString());
    if (outPoint !== undefined) args.push('-to', outPoint.toString());
    args.push('-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', outputPath);

    return new Promise((resolve) => {
      const child = spawn(ffmpegExe, args, { windowsHide: true });
      let stderr = '';

      child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

      if (signal) {
        const onAbort = () => { child.kill('SIGKILL'); resolve(false); };
        signal.addEventListener('abort', onAbort);
        child.on('close', () => signal.removeEventListener('abort', onAbort));
      }

      child.on('close', (code) => {
        if (code !== 0 && code !== null) {
          /** FFmpeg 返回非零且无音频流时，说明视频没有音频轨道 */
          if (stderr.includes('does not contain any stream') || stderr.includes('Output file #0 does not contain any stream')) {
            AppLogger.info('AudioProcessor', `No audio track in: ${inputPath}`);
          } else {
            AppLogger.warn('AudioProcessor', `FFmpeg audio extraction failed with code ${code}`);
          }
          resolve(false);
          return;
        }
        if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
          resolve(outputPath);
        } else {
          resolve(false);
        }
      });

      child.on('error', () => resolve(false));
      ProcessManager.register(child, 'FFmpeg-音频提取');
    });
  }

  /**
   * 从原始媒体提取 44.1kHz 立体声 WAV，专供人声分离引擎使用
   * Demucs/MDX-Net 等模型在 44.1kHz stereo 上训练，输入 16kHz mono 会丢失高频信息导致分离质量下降
   * @returns 成功返回输出路径，失败返回 false
   */
  public static async extractHQAudio(
    inputPath: string,
    outputPath: string,
    signal?: AbortSignal,
    inPoint?: number,
    outPoint?: number
  ): Promise<boolean | string> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    if (!fs.existsSync(ffmpegExe) || !fs.existsSync(inputPath)) {
      return false;
    }

    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    // 44.1kHz 立体声 PCM，匹配 Demucs/MDX-Net 模型期望
    // 🎬 P1-2 OP/ED 源头裁剪：inPoint/outPoint 为【源坐标】秒，-ss/-to 放 -i 后（output seek），
    //   只提取正剧段（body 窗口），分离/降采样全部在 body 段上进行，产物时间轴从 0 起（body 坐标）。
    const args: string[] = ['-y', '-i', inputPath];
    if (inPoint !== undefined) args.push('-ss', inPoint.toString());
    if (outPoint !== undefined) args.push('-to', outPoint.toString());
    args.push('-vn', '-acodec', 'pcm_s16le', '-ar', '44100', '-ac', '2', outputPath);

    return new Promise((resolve) => {
      const child = spawn(ffmpegExe, args, { windowsHide: true });
      let stderr = '';

      child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

      if (signal) {
        const onAbort = () => { child.kill('SIGKILL'); resolve(false); };
        signal.addEventListener('abort', onAbort);
        child.on('close', () => signal.removeEventListener('abort', onAbort));
      }

      child.on('close', (code) => {
        if (code !== 0 && code !== null) {
          if (!stderr.includes('does not contain any stream') && !stderr.includes('Output file #0 does not contain any stream')) {
            AppLogger.warn('AudioProcessor', `HQ audio extraction failed with code ${code}`);
          }
          resolve(false);
          return;
        }
        if (fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
          resolve(outputPath);
        } else {
          resolve(false);
        }
      });

      child.on('error', () => resolve(false));
      ProcessManager.register(child, 'FFmpeg-HQ音频提取');
    });
  }

  /**
   * 调用 Demucs/MDX-Net 分离人声和背景音，均失败时返回 null（由上层走 fallback）
   * @param engine     指定引擎：'demucs' | 'mdx'
   * @param onProgress 实时进度回调（通过 SSE 流式推送，替代旧版 500ms 轮询）
   */
  public static async separateVocalsBgm(
    inputAudioPath: string,
    outputDir: string,
    signal?: AbortSignal,
    engine: 'demucs' | 'mdx' = 'mdx',
    onProgress?: (pct: number, msg: string) => void
  ): Promise<{ vocals: string; bgm: string | undefined; _isFallback?: boolean } | null> {
    if (!fs.existsSync(inputAudioPath)) return null;

    const outBaseDir = path.join(outputDir, 'separated');
    if (!fs.existsSync(outBaseDir)) fs.mkdirSync(outBaseDir, { recursive: true });

    if (signal?.aborted) return null;

    try {
      const sseResult = await PythonClient.getInstance().callAsync(
        '/api/separate',
        { audio_path: inputAudioPath, output_dir: outBaseDir, engine },
        (pct, msg) => { if (onProgress) onProgress(pct, msg); },
        { signal, timeoutMs: 600000 }
      );

      if (sseResult.result?.vocals) {
        return {
          vocals: sseResult.result.vocals,
          bgm: sseResult.result.bgm || undefined,
        };
      }
      if (sseResult.error) {
        AppLogger.warn('AudioProcessor', `SSE 订阅异常结束: ${sseResult.error}`);
      }
    } catch (error) {
      AppLogger.error('AudioProcessor', 'AI Daemon 人声分离失败', { error });
    }

    return null;
  }

  /**
   * 将音频降采样为 16kHz 单声道 WAV，供 ASR 识别使用
   * @param inputPath  输入音频路径（任意采样率/声道）
   * @param outputPath 输出 16kHz mono WAV 路径
   * @param signal     可选中止信号
   * @returns 成功返回 true，失败返回 false
   */
  public static async downsampleTo16k(
    inputPath: string,
    outputPath: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    if (!fs.existsSync(ffmpegExe) || !fs.existsSync(inputPath)) return false;

    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const args = ['-y', '-i', inputPath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', outputPath];

    return new Promise((resolve) => {
      const child = spawn(ffmpegExe, args, { windowsHide: true });
      if (signal) {
        const onAbort = () => { child.kill('SIGKILL'); resolve(false); };
        signal.addEventListener('abort', onAbort);
        child.on('close', () => signal.removeEventListener('abort', onAbort));
      }
      child.on('close', (code) => {
        resolve(code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0);
      });
      child.on('error', () => resolve(false));
      ProcessManager.register(child, 'FFmpeg-降采样16k');
    });
  }

  /**
   * 🎵 B1′ 音频门控：按台词时间段统计 vocals/bgm 两路能量（RMS），供标记「疑似歌词/音乐」行。
   *
   * 背景：ASR 会把歌曲段落逐句转写，污染台词；纯文本启发式经验证不可用（片头真歌词 0 命中），
   *       故改用音频能量占比——歌词段通常 BGM 占比高、人声能量低于全片中位。
   *
   * 实现：vocals/bgm 先降采样为 16k mono（复用 downsampleTo16k，得到可稳定解析的 PCM16），
   *       再解析 data 段为 Int16Array，逐 segment 求平均 RMS；任一环节失败返回 null（不抛）。
   *
   * @param vocalsPath 人声分离产物（44.1k stereo WAV）
   * @param bgmPath    背景音分离产物
   * @param segments   逐行时间段（body 坐标 ms），数组顺序即返回顺序
   * @param outputDir  16k 中间产物落盘目录（复用音频缓存目录）
   * @returns 与 segments 等长的 {vocalsRms,bgmRms}[]；不可用时 null
   */
  public static async computeSegmentRms(
    vocalsPath: string | undefined,
    bgmPath: string | undefined,
    segments: { startMs: number; endMs: number }[],
    outputDir: string,
    signal?: AbortSignal
  ): Promise<{ vocalsRms: number; bgmRms: number }[] | null> {
    if (!vocalsPath || !bgmPath || segments.length === 0) return null;
    const v16 = path.join(outputDir, 'gate_vocals_16k.wav');
    const b16 = path.join(outputDir, 'gate_bgm_16k.wav');
    try {
      const [vOk, bOk] = await Promise.all([
        AudioProcessor.downsampleTo16k(vocalsPath, v16, signal),
        AudioProcessor.downsampleTo16k(bgmPath, b16, signal),
      ]);
      if (!vOk || !bOk) return null;
      const vSamples = AudioProcessor.readWavPcm16Mono(v16);
      const bSamples = AudioProcessor.readWavPcm16Mono(b16);
      if (!vSamples || !bSamples) return null;
      const SAMPLE_RATE = 16000;
      const rmsOf = (samples: Int16Array, startMs: number, endMs: number): number => {
        const s = Math.max(0, Math.floor((startMs / 1000) * SAMPLE_RATE));
        const e = Math.min(samples.length, Math.ceil((endMs / 1000) * SAMPLE_RATE));
        if (e <= s) return 0;
        let sum = 0;
        for (let i = s; i < e; i++) {
          const v = samples[i] / 32768;
          sum += v * v;
        }
        return Math.sqrt(sum / (e - s));
      };
      return segments.map((seg) => ({
        vocalsRms: rmsOf(vSamples, seg.startMs, seg.endMs),
        bgmRms: rmsOf(bSamples, seg.startMs, seg.endMs),
      }));
    } catch (e: any) {
      AppLogger.warn('AudioProcessor', `音频门控能量统计失败: ${e?.message || e}`);
      return null;
    } finally {
      fs.unlink(v16, () => {});
      fs.unlink(b16, () => {});
    }
  }

  /** 解析 16k mono PCM16 WAV 的 data 段为 Int16Array；格式不符返回 null */
  private static readWavPcm16Mono(filePath: string): Int16Array | null {
    if (!fs.existsSync(filePath)) return null;
    try {
      const buf = fs.readFileSync(filePath);
      if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
      let offset = 12;
      let bits = 16;
      let dataStart = -1;
      let dataLen = 0;
      while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (id === 'fmt ') bits = buf.readUInt16LE(body + 14);
        else if (id === 'data') { dataStart = body; dataLen = Math.min(size, buf.length - body); break; }
        offset = body + size + (size % 2);
      }
      if (dataStart < 0 || bits !== 16) return null;
      const count = Math.floor(dataLen / 2);
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = buf.readInt16LE(dataStart + i * 2);
      return samples;
    } catch {
      return null;
    }
  }

  /**
   * 单流方案：一次提取 44.1kHz stereo → 分离 → 按用途分发
   *   - 分离成功：vocals 降采样到 16k mono 给 ASR，bgm 保留 44.1k stereo 给渲染
   *   - 分离失败：从 44.1k 降采样到 16k mono 给 ASR 作为 fallback
   *   - 无音轨：返回 hasAudio=false，由上层决定如何处理
   *   - skipSeparation=true（fast 模式）：只提 44.1k 并降采样到 16k，跳过分离引擎
   *   - engine（quality 模式可选）：'demucs' | 'mdx'，控制 Python 端使用的分离引擎
   *   - onProgress：透传分离引擎的实时进度回调（P0 修复：链路不再断裂）
   * 这样消除了双流提取的冗余，且分离引擎仍吃 44.1kHz stereo 保证质量
   * @returns asrAudioPath 供 ASR 的 16k mono；vocalsPath/bgmPath 分离产物（44.1k stereo）；isFallback 是否降级
   */
  public static async extractAndSeparate(
    mediaPath: string,
    outputDir: string,
    mediaId: string,
    signal?: AbortSignal,
    options?: {
      skipSeparation?: boolean;
      engine?: 'demucs' | 'mdx';
      onProgress?: (pct: number, msg: string) => void;
      /** 🎬 P1-2 OP/ED 源头裁剪：源坐标秒，只分离/降采样正剧段（body 窗口） */
      trimStartSec?: number;
      trimEndSec?: number;
    }
  ): Promise<{
    asrAudioPath: string | undefined;
    vocalsPath: string | undefined;
    bgmPath: string | undefined;
    isFallback: boolean;
    hasAudio: boolean;
  }> {
    if (!fs.existsSync(mediaPath)) {
      return { asrAudioPath: undefined, vocalsPath: undefined, bgmPath: undefined, isFallback: false, hasAudio: false };
    }

    const hqPath = path.join(outputDir, `audio_${mediaId}_44k.wav`);       // 44.1k stereo 中间产物
    const asrPath = path.join(outputDir, `audio_${mediaId}_16k.wav`);     // 16k mono 供 ASR
    const onProgress = options?.onProgress;

    // 步骤1：提取 44.1kHz stereo（分离引擎输入，也是后续降采样的源头）
    // 🎬 P1-2：有裁剪时只提取正剧段（body 窗口），分离/降采样只在 body 段上进行
    onProgress?.(5, '正在提取音频...');
    const hqResult = await AudioProcessor.extractHQAudio(
      mediaPath, hqPath, signal,
      options?.trimStartSec, options?.trimEndSec
    );
    if (!hqResult) {
      AppLogger.warn('AudioProcessor', `无有效音轨或 HQ 提取失败: ${mediaPath}`);
      return { asrAudioPath: undefined, vocalsPath: undefined, bgmPath: undefined, isFallback: false, hasAudio: false };
    }

    // fast 模式：跳过分离，直接降采样到 16k 供 ASR
    if (options?.skipSeparation) {
      onProgress?.(50, '极速模式：跳过分离，正在降采样...');
      const ok = await AudioProcessor.downsampleTo16k(hqPath, asrPath, signal);
      const finalAsr = ok ? asrPath : hqPath;
      // 降采样成功后清理 44.1k 中间文件
      if (ok) fs.unlink(hqPath, () => {});
      onProgress?.(100, '音频处理完成');
      return {
        asrAudioPath: finalAsr,
        vocalsPath: undefined,
        bgmPath: undefined,
        isFallback: true,
        hasAudio: true,
      };
    }

    // 步骤2：人声分离（吃 44.1k stereo，保证质量），透传 engine 和 onProgress
    onProgress?.(10, '正在分离人声...');
    const separated = await AudioProcessor.separateVocalsBgm(
      hqPath, outputDir, signal,
      options?.engine || 'mdx',
      onProgress
    );

    if (separated && separated.vocals) {
      // 🔧 修复：ASR 用原始 44.1k 降采样到 16k，不用分离后 vocals
      // 原因：Demucs 分离会损失高频细节，导致 faster-whisper 把 "I'm" 误识别成 "Mom"
      // 分离产物 vocals.wav/bgm.wav 仍保留，供 BGM 提取、TTS 等其他用途使用
      onProgress?.(95, '正在准备 ASR 音频...');
      const ok = await AudioProcessor.downsampleTo16k(hqPath, asrPath, signal);
      const finalAsr = ok ? asrPath : hqPath;
      // 清理中间产物：44.1k 原始提取文件（降采样已完成，不再需要）
      fs.unlink(hqPath, () => {});
      onProgress?.(100, '人声分离完成');
      return {
        asrAudioPath: finalAsr,
        vocalsPath: separated.vocals,
        bgmPath: separated.bgm,
        isFallback: !!separated._isFallback,
        hasAudio: true,
      };
    }

    // 分离失败：从 44.1k 降采样到 16k mono 供 ASR（保留原始音轨内容）
    AppLogger.warn('AudioProcessor', '人声分离失败，降级使用原始音轨供 ASR');
    onProgress?.(95, '分离失败，正在降级处理...');
    const ok = await AudioProcessor.downsampleTo16k(hqPath, asrPath, signal);
    const finalAsr = ok ? asrPath : hqPath;  // 降采样失败时直接用 44.1k 作为最后兜底
    onProgress?.(100, '降级处理完成');
    return {
      asrAudioPath: finalAsr,
      vocalsPath: undefined,
      bgmPath: undefined,
      isFallback: true,
      hasAudio: true,
    };
  }

  /** 从视频中提取纯音频（16kHz 单声道 WAV），供 ASR 识别 */
  public static async extractAudioForASR(
    inputPath: string,
    outputPath: string,
    onProgress?: (p: number, msg: string) => void
  ): Promise<string> {
    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    const args = ['-y', '-i', inputPath, '-vn', '-acodec', 'pcm_s16le', '-ar', '16000', '-ac', '1', outputPath];

    await ProcessManager.spawnSafe({
      command: ffmpegExe,
      args,
      onProgress,
      totalDurationRegex: this.FFMPEG_DURATION_REGEX,
      progressRegex: this.FFMPEG_TIME_REGEX
    });

    return outputPath;
  }

  /** 正则：匹配 ffmpeg silencedetect 输出的静音起止时刻（秒） */
  private static readonly SILENCE_START_REGEX = /silence_start:\s*([\d.]+)/g;
  private static readonly SILENCE_END_REGEX = /silence_end:\s*([\d.]+)/g;

  /** 解说段 TTS 响度统一目标：见 ./loudnorm（两遍测量 + 应用） */

  /**
   * 🎬 素材修剪：检测并裁掉 TTS 配音/原声段首尾的静音与气口（吸气口、句尾拖音、空白），
   * 返回修剪后的音频路径与有效时长。
   *
   * 目的：让步骤4 回填的 audioDurationMs 反映"真实有效发音时长"，而非含前导停顿的整段时长，
   * 从而让步骤5 不再为了"凑"虚高时长去把视频强制拉伸（setpts/atempo），从根上消除画面/配音一顿一顿。
   *
   * 实现：
   *  1. 用 ffmpeg silencedetect 解析首尾静音边界（noise=-40dB:d=0.15）；
   *  2. 仅当开头/结尾确实存在冗余静音时才修剪（评估时间与真实气口无关的中间停顿不受影响）；
   *  3. 首尾各保留 padMs 安全边距，避免把辅音起音/尾音一刀切掉；
   *  4. 修剪后无缝重编码回原容器（WAV→pcm_s16le，MP3→libmp3lame），保证下游渲染兼容。
   *
   * @param inputPath   源音频物理路径
   * @param outputPath  修剪产物输出路径（扩展名应与源一致，决定重编码格式）
   * @param options     可选：noiseDb 静音阈值（默认 -40）、padMs 安全边距（默认 80）
   * @returns 修剪后的有效音频路径；若无首尾静音则原样返回源路径（并给出原时长）
   */
  public static async trimAudioEdges(
    inputPath: string,
    outputPath: string,
    options?: { noiseDb?: number; padMs?: number; tailPadMs?: number; extraAudioFilter?: string }
  ): Promise<{ outputPath: string; durationSec: number; trimmed: boolean }> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    const ffprobeExe = PathManager.getBinPath('ffprobe.exe');
    if (!ffmpegExe || !ffprobeExe || !fs.existsSync(inputPath)) {
      // 工具或源文件缺失视为不可修剪：保持源状态，交由上层决定是否报错
      const rawInfo = await AudioProcessor._probeAudioInfo(inputPath, ffprobeExe);
      return { outputPath: inputPath, durationSec: rawInfo.durationSec, trimmed: false };
    }

    const noiseDb = options?.noiseDb ?? -40;
    const padSec = (options?.padMs ?? 80) / 1000;
    // 尾部保护边距可单独指定：风格包句尾停顿靠保留结尾静音实现（Edge TTS 本身尾部静音充足），
    // 若仍按默认 80ms 回填则停顿被吃掉，故调用方传入「默认边距 + 用户停顿」保住气口。
    const tailPadSec = (options?.tailPadMs ?? options?.padMs ?? 80) / 1000;

    // 1. silencedetect 探测首尾静音
    const detectArgs = ['-y', '-i', inputPath, '-af', `silencedetect=noise=${noiseDb}dB:d=0.15`, '-f', 'null', '-'];
    const stderr = await AudioProcessor._runFfmpegCapture(ffmpegExe, detectArgs);
    // 一次 ffprobe 同时取时长与源采样率：重编码时按源采样率输出，避免 24kHz 被无声升采样到 48kHz
    const sourceInfo = await AudioProcessor._probeAudioInfo(inputPath, ffprobeExe);
    const totalSec = sourceInfo.durationSec;

    const silences: Array<{ start: number; end: number }> = [];
    const starts = [...stderr.matchAll(AudioProcessor.SILENCE_START_REGEX)].map((m) => parseFloat(m[1]));
    const ends = [...stderr.matchAll(AudioProcessor.SILENCE_END_REGEX)].map((m) => parseFloat(m[1]));
    const n = Math.min(starts.length, ends.length);
    for (let i = 0; i < n; i++) silences.push({ start: starts[i], end: ends[i] });

    // 仅处理"首段开头静音"与"末段结尾静音"
    let startSec = 0;
    let endSec = totalSec;
    if (silences.length > 0) {
      const first = silences[0];
      if (first.start <= 0.2) startSec = first.end;      // 开头存在冗余静音 → 从首个语音起点切入
      const last = silences[silences.length - 1];
      if (last.end >= totalSec - 0.2) endSec = last.start; // 结尾存在冗余静音 → 到末段语音终点截止
    }

    // 2. 加安全边距（避免切断辅音起音/尾音），并夹取到合法区间
    startSec = Math.max(0, startSec - padSec);
    endSec = Math.min(totalSec, endSec + tailPadSec);

    // 3. 无需修剪（首尾本就是语音，或检测失效）：原样返回
    if (startSec <= 0.05 && endSec >= totalSec - 0.05) {
      return { outputPath: inputPath, durationSec: totalSec, trimmed: false };
    }
    if (startSec >= endSec) {
      return { outputPath: inputPath, durationSec: totalSec, trimmed: false };
    }

    // 4. 按有效边界重编码回原容器（可合并响度统一等附加 filter，避免二次编码）
    const args: string[] = ['-y', '-i', inputPath, '-ss', startSec.toFixed(3), '-to', endSec.toFixed(3)];
    if (options?.extraAudioFilter) args.push('-af', options.extraAudioFilter);
    AudioProcessor._pushTrimEncoder(args, outputPath, sourceInfo.sampleRate);
    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    const code = await AudioProcessor._runFfmpegExit(ffmpegExe, args);
    if (code !== 0 || !fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
      // 重编码裁剪失败 → 抛错暴露根因（错就错，不静默回退源文件掩盖 ffmpeg 异常）
      throw new Error(`TTS 音频修剪失败（ffmpeg 退出码 ${code}），源文件未覆盖: ${inputPath}`);
    }
    const trimmedInfo = await AudioProcessor._probeAudioInfo(outputPath, ffprobeExe);
    return { outputPath, durationSec: trimmedInfo.durationSec, trimmed: true };
  }

  /**
   * 🔬 loudnorm 第一遍测量（只分析、不产出文件）：拿到源音频的 integrated/TP/LRA，
   * 供 `buildTtsLoudnessFilter(measurement)` 选择第二遍策略（正常线性 / TP 受限先压缩）。
   * @returns 测量结果；ffmpeg 不可用或解析失败返回 null（调用方回退单遍）
   */
  public static async measureLoudness(inputPath: string): Promise<LoudnormMeasurement | null> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    if (!ffmpegExe || !fs.existsSync(inputPath)) return null;
    const args = [
      '-hide_banner', '-nostats', '-i', inputPath,
      '-af', `loudnorm=${TTS_LOUDNORM_TARGET}:print_format=json`,
      '-f', 'null', '-',
    ];
    const stderr = await AudioProcessor._runFfmpegCapture(ffmpegExe, args);
    return parseLoudnormMeasurement(stderr);
  }

  /**
   * 🔊 响度统一（EBU R128 loudnorm）：把单段音频标准化到统一目标响度。
   *
   * 默认两遍处理：先 measureLoudness 拿到测量值再带 measured_* 应用，短段精度更好；
   * 调用方也可直接传已测好的 filter（批量路径先测一次、再与静音裁剪合并进同一次编码）。
   * 输出保持源采样率与声道数（Edge/Kokoro 均为 24kHz mono），不强制升采样。
   *
   * @param inputPath  源音频
   * @param outputPath 标准化产物（扩展名决定编码器，应与源一致）
   * @param options    filter：现成的 loudnorm 滤镜串；sampleRate：输出采样率（缺省探测源采样率）
   * @returns 产物路径
   * @throws ffmpeg 不可用 / 执行失败 / 产物为空时抛错（错就错，不静默返回源文件）
   */
  public static async normalizeLoudness(
    inputPath: string,
    outputPath: string,
    options?: { filter?: string; sampleRate?: number }
  ): Promise<string> {
    const ffmpegExe = PathManager.getBinPath('ffmpeg.exe');
    const ffprobeExe = PathManager.getBinPath('ffprobe.exe');
    if (!ffmpegExe || !fs.existsSync(inputPath)) {
      throw new Error(`音频响度统一失败：ffmpeg 或源文件不可用: ${inputPath}`);
    }
    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

    // 未显式给 filter 时先测量：正常段两遍线性，TP 受限段先轻压缩再单遍动态（见 loudnorm.ts）
    const filter = options?.filter || buildTtsLoudnessFilter(await AudioProcessor.measureLoudness(inputPath));
    const sampleRate = options?.sampleRate ?? (await AudioProcessor._probeAudioInfo(inputPath, ffprobeExe)).sampleRate;

    const args: string[] = ['-y', '-i', inputPath, '-af', filter];
    AudioProcessor._pushTrimEncoder(args, outputPath, sampleRate);

    const code = await AudioProcessor._runFfmpegExit(ffmpegExe, args);
    if (code !== 0 || !fs.existsSync(outputPath) || fs.statSync(outputPath).size === 0) {
      throw new Error(`音频响度统一失败（ffmpeg 退出码 ${code}）: ${inputPath}`);
    }
    return outputPath;
  }

  /**
   * 按源扩展名选择修剪重编码的音频编码器（容量与下游渲染兼容）。
   * @param sampleRate 源采样率；传值则显式保持，避免 libmp3lame 默认把 24kHz 升到 48kHz
   */
  private static _pushTrimEncoder(args: string[], outputPath: string, sampleRate?: number): void {
    if (path.extname(outputPath).toLowerCase() === '.wav') {
      args.push('-vn', '-acodec', 'pcm_s16le'); // WAV 保留无损 PCM，避免二次有损
    } else {
      args.push('-vn', '-c:a', 'libmp3lame', '-q:a', '2'); // MP3 高品质有损（q2≈192k）
    }
    if (typeof sampleRate === 'number' && sampleRate > 0) {
      args.push('-ar', String(sampleRate));
    }
    args.push(outputPath);
  }

  /** ffprobe 一次读取音频有效时长（秒）与源采样率；失败返回 0 / 0 */
  private static _probeAudioInfo(
    audioPath: string,
    ffprobeExe?: string
  ): Promise<{ durationSec: number; sampleRate: number }> {
    return new Promise((resolve) => {
      if (!audioPath || !ffprobeExe || !fs.existsSync(audioPath)) {
        resolve({ durationSec: 0, sampleRate: 0 });
        return;
      }
      const child = spawn(
        ffprobeExe,
        ['-v', 'quiet', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate:format=duration', '-of', 'json', audioPath],
        { windowsHide: true }
      );
      let out = '';
      child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
      child.on('close', () => {
        try {
          const json = JSON.parse(out) as {
            streams?: Array<{ sample_rate?: string }>;
            format?: { duration?: string };
          };
          const durationSec = parseFloat(json.format?.duration || '');
          const sampleRate = parseInt(json.streams?.[0]?.sample_rate || '', 10);
          resolve({
            durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
            sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 0,
          });
        } catch {
          resolve({ durationSec: 0, sampleRate: 0 });
        }
      });
      child.on('error', () => resolve({ durationSec: 0, sampleRate: 0 }));
    });
  }

  /** 运行 ffmpeg 并捕获 stderr 文本（用于 silencedetect 解析），返回 stderr 全文 */
  private static _runFfmpegCapture(ffmpegExe: string, args: string[]): Promise<string> {
    return new Promise((resolve) => {
      const child = spawn(ffmpegExe, args, { windowsHide: true });
      let err = '';
      child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
      child.on('close', () => resolve(err));
      child.on('error', () => resolve(err));
      ProcessManager.register(child, 'FFmpeg-静音探测');
    });
  }

  /** 运行 ffmpeg 并返回退出码（用于重编码裁剪） */
  private static _runFfmpegExit(ffmpegExe: string, args: string[]): Promise<number> {
    return new Promise((resolve) => {
      const child = spawn(ffmpegExe, args, { windowsHide: true });
      child.on('close', (code) => resolve(code === null ? 1 : code));
      child.on('error', () => resolve(1));
      ProcessManager.register(child, 'FFmpeg-音轨修剪');
    });
  }

  /** 调用 Spleeter 分离人声和背景音 */
  public static async separateVocals(
    inputAudioPath: string,
    outputDir: string,
    _engine: 'spleeter' | 'uvr5' = 'spleeter',
    onProgress?: (p: number, msg: string) => void
  ): Promise<{ vocalPath: string; bgmPath: string }> {
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });

    const args = ['-m', 'spleeter', 'separate', '-i', inputAudioPath, '-p', 'spleeter:2stems', '-o', outputDir];

    await ProcessManager.spawnSafe({
      command: 'python',
      args,
      onProgress: (p, msg) => {
        if (onProgress) onProgress(p > 0 ? p : 50, `AI 引擎分离中: ${msg}`);
      }
    });

    const baseName = path.basename(inputAudioPath, path.extname(inputAudioPath));
    return {
      vocalPath: path.join(outputDir, baseName, 'vocals.wav'),
      bgmPath: path.join(outputDir, baseName, 'accompaniment.wav'),
    };
  }
}
