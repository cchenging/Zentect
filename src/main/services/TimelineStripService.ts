// 时间线胶片缓存服务（主进程）
// 职责：按「时间网格」用 ffmpeg 批量抽真实视频帧，落盘长期复用，供工作台画面轨渲染。
//
// 与步骤1 抽帧的区别：
//   · 步骤1 的帧与 ASR 台词绑定（稀疏、不均匀、片头可能没有）；
//   · 这里由时间线按当前缩放倍率决定间隔，只抓可视区，任意缩放（含片头）都有真实画面；
//   · 文件名即时间戳（t{ms}.jpg），同一时间网格跨滚动/跨会话复用，不再重复解码。
//
// 渲染端约定：intervalSec 已归一到固定档位（0.5/1/2/4/8/16/32），
// 因此网格起点 = ceil(start/interval)*interval，文件名可被两端一致推导。

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { PathManager } from '../utils/pathManager';
import { AppLogger } from '../core/AppLogger';
import { LOG_TAGS } from '../../modules/infra/logger/LogConstants';

export interface TimelineStripArgs {
  projectId: string;
  mediaId: string;
  /** 媒体物理绝对路径（控制器已脱水） */
  mediaPath: string;
  startSec: number;
  endSec: number;
  /** 时间网格间隔（秒），应由渲染端归一到固定档位 */
  intervalSec: number;
  /** 缩略图宽度（px），默认 320 */
  width?: number;
}

export interface TimelineStripFrame {
  timeMs: number;
  /** magic:// 协议地址，渲染端可直接上屏 */
  url: string;
}

const DEFAULT_WIDTH = 320;
const MAX_FRAMES = 48;
const MIN_INTERVAL = 0.5;

/** 同一网格的并发请求合并，避免滚动时重复拉起 ffmpeg */
const inflight = new Map<string, Promise<TimelineStripFrame[]>>();
/** 串行执行抽帧，避免多个窗口同时解码把 CPU 打满 */
let chain: Promise<unknown> = Promise.resolve();

function sanitizeId(id: string): string {
  return id.replace(/[^\w\-\u4e00-\u9fff]/g, '_');
}

function runFfmpeg(args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const exe = PathManager.getBinPath('ffmpeg.exe');
    if (!exe || !fs.existsSync(exe)) {
      AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, '[TimelineStrip] 未找到 ffmpeg，跳过抽取');
      resolve(false);
      return;
    }
    const child = spawn(exe, args, { windowsHide: true });
    let stderr = '';
    child.stderr?.on('data', (d) => {
      stderr += String(d);
      if (stderr.length > 8000) stderr = stderr.slice(-4000);
    });
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      if (code !== 0) {
        AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, `[TimelineStrip] ffmpeg exit=${code}`, {
          tail: stderr.slice(-500),
        });
        resolve(false);
        return;
      }
      resolve(true);
    });
  });
}

/**
 * 取可视时间窗内的胶片帧（缺失的才抽取，已缓存的直接复用）。
 * 返回按时间升序的帧列表；ffmpeg 不可用或文件不存在时返回空数组。
 */
export async function getTimelineStrip(args: TimelineStripArgs): Promise<TimelineStripFrame[]> {
  const { projectId, mediaId, mediaPath } = args;
  if (!projectId || !mediaId || !mediaPath) return [];
  if (!fs.existsSync(mediaPath)) return [];

  const width = Math.max(160, Math.min(640, Math.round(args.width || DEFAULT_WIDTH)));
  const interval = Math.max(MIN_INTERVAL, Math.min(32, Number(args.intervalSec) || 1));
  const startSec = Math.max(0, Math.min(Number(args.startSec) || 0, Number(args.endSec) || 0));
  const endSec = Math.max(startSec, Number(args.endSec) || 0);

  // 网格对齐：两端都能用 idx*interval 推出文件名
  const firstIdx = Math.max(0, Math.ceil(startSec / interval - 1e-6));
  const lastIdx = Math.max(firstIdx, Math.floor(endSec / interval + 1e-6));
  const count = Math.min(MAX_FRAMES, lastIdx - firstIdx + 1);
  const realLastIdx = firstIdx + count - 1;

  const dir = path.join(
    PathManager.getProjectDir(projectId),
    'timeline-strips',
    sanitizeId(mediaId),
    `w${width}`,
  );
  const fileAt = (idx: number) => path.join(dir, `t${Math.round(idx * interval * 1000)}.jpg`);
  const urlAt = (idx: number) => {
    const relative = path
      .relative(PathManager.getProjectDir(projectId), fileAt(idx))
      .replace(/\\/g, '/');
    return `magic://${projectId}/${relative}`;
  };

  // 已有缓存直接返回，不启动 ffmpeg
  const cached: TimelineStripFrame[] = [];
  const missing: number[] = [];
  for (let idx = firstIdx; idx <= realLastIdx; idx += 1) {
    if (fs.existsSync(fileAt(idx))) cached.push({ timeMs: Math.round(idx * interval * 1000), url: urlAt(idx) });
    else missing.push(idx);
  }
  if (missing.length === 0) return cached;

  const runKey = `${projectId}|${mediaId}|${width}|${interval}|${firstIdx}|${realLastIdx}`;
  const running = inflight.get(runKey);
  if (running) return running;

  // 串行队列：等待上一个抽取任务真正结束后再开始，避免多个 ffmpeg 同时解码打满 CPU
  const prev = chain;
  const task = (async () => {
    await prev.catch(() => undefined);
    try {
      fs.mkdirSync(dir, { recursive: true });

      let frames: TimelineStripFrame[] = [];
      if (missing.length <= 8) {
        // 慢速平移时通常只缺几张：逐张定点 seek，比整窗解码快得多
        for (const idx of missing) {
          const t = idx * interval;
          const dest = fileAt(idx);
          await runFfmpeg([
            '-hide_banner', '-loglevel', 'error',
            '-ss', t.toFixed(3),
            '-i', mediaPath,
            '-frames:v', '1', '-an', '-sn',
            '-vf', `scale=${width}:-2`,
            '-q:v', '5', '-y', dest,
          ]);
          if (fs.existsSync(dest)) {
            frames.push({ timeMs: Math.round(t * 1000), url: urlAt(idx) });
          }
        }
      } else {
        const tmp = path.join(dir, `.tmp_${Date.now()}_${firstIdx}`);
        fs.mkdirSync(tmp, { recursive: true });

        const from = firstIdx * interval;
        const to = (realLastIdx + 1) * interval;
        const fps = (1 / interval).toFixed(6);
        // 一次 ffmpeg 覆盖整段可视区：只解码这段，不碰全片
        const ok = await runFfmpeg([
          '-hide_banner',
          '-loglevel', 'error',
          '-ss', from.toFixed(3),
          '-i', mediaPath,
          '-t', Math.max(interval, to - from).toFixed(3),
          '-an', '-sn',
          '-vf', `fps=${fps},scale=${width}:-2`,
          '-q:v', '5',
          '-start_number', '0',
          '-y',
          path.join(tmp, 'f_%06d.jpg'),
        ]);

        if (!ok) {
          fs.rmSync(tmp, { recursive: true, force: true });
          return cached;
        }

        const files = fs
          .readdirSync(tmp)
          .filter((f) => /^f_\d+\.jpg$/i.test(f))
          .sort();
        files.forEach((file, i) => {
          const idx = firstIdx + i;
          if (idx > realLastIdx) return;
          const dest = fileAt(idx);
          try {
            if (!fs.existsSync(dest)) fs.renameSync(path.join(tmp, file), dest);
          } catch {
            /* 目标已存在或移动失败：直接用已有缓存 */
          }
          if (fs.existsSync(dest)) frames.push({ timeMs: Math.round(idx * interval * 1000), url: urlAt(idx) });
        });
        fs.rmSync(tmp, { recursive: true, force: true });
      }

      // 合并已缓存帧并去重排序
      const merged = new Map<number, TimelineStripFrame>();
      for (const f of [...cached, ...frames]) merged.set(f.timeMs, f);
      return [...merged.values()].sort((a, b) => a.timeMs - b.timeMs);
    } catch (err: any) {
      AppLogger.warn(LOG_TAGS.MEDIA_ENGINE, `[TimelineStrip] 抽取失败: ${err?.message || err}`);
      return cached;
    } finally {
      inflight.delete(runKey);
    }
  })();

  chain = task.catch(() => undefined);
  inflight.set(runKey, task);
  return task;
}

export const TIMELINE_STRIP_DEFAULTS = { width: DEFAULT_WIDTH, maxFrames: MAX_FRAMES, minInterval: MIN_INTERVAL };
