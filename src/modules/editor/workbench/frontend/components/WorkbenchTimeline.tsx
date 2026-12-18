// Module: editor/workbench/frontend/components/WorkbenchTimeline
// 工作台公共时间线（只读核对 · 混合渲染）：
//   · DOM：刻度 / 字幕条 / 歌词标记 / 播放头；字幕与歌词按可视窗口虚拟化，2 小时素材也不铺满节点；
//   · Canvas：画面胶片（缩略图 + 分帧线 + 片头片尾遮罩）/ 音轨波形 / 低倍率字幕密度层；
//   · 原生横向滚动 + px/秒缩放（Ctrl/⌘ + 滚轮）+「适应」按钮，内容再长也不整条画布；
//   · 强只读：点击/拖动按精确横坐标定位，不做片段拖动 / 裁切 / 重排。
//
// 轨道严格对齐原型四轨：画面 / 字幕 / 歌词 / 音轨。

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Flag, Maximize2, Minus, Music2, Pin, PinOff, Plus } from 'lucide-react';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useStep2Store } from '@modules/pipeline/stores/useStep2Store';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { API } from '@renderer/api';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { buildCutSegments, type CutSegment } from '../types/cutPlayback';
import { markArtifactsStale } from '@modules/editor/shell/utils/pipelineArtifactState';
import type { ExcludedRange } from '../../../../../shared/types/entities/editor';
import { getCachedAudioPeaks, loadAudioPeaks } from '../hooks/useAudioPeaks';
import { useI18n } from '@renderer/store/useI18n';

export type TimelineMode = 'orig' | 'cut' | 'freeze';

export interface WorkbenchTimelineProps {
  mode?: TimelineMode;
}

const LABEL_W = 54;
const LABEL_GAP = 6;
const RULER_H = 30;
const TRACK_GAP = 2;
/** 轨道基准高度（可视高度不足时按比例收缩；富余时按权重铺满） */
const VIDEO_H = 38;
const TRACK_H = 32;
/** 低于该密度（px/秒）时字幕改用 Canvas 密度层，避免上千个 1px DOM 条 */
const MIN_DOM_PPS = 4;
/** 默认视图窗口：与原型 112 秒素材的观感一致，长素材打开时不会压成黑块 + 绿墙 */
const DEFAULT_WINDOW_SEC = 112;
/** 缩放上限（px/秒）；2 小时素材对应内容宽度约 57.6 万 px，仍在浏览器布局上限内 */
const MAX_PPS = 80;
/** 允许缩到「适应」以下，留出左右富余量看全貌 */
const MIN_ZOOM_OUT_RATIO = 0.5;
/** 胶片格宽：与原型一致，约 4.2% 视口宽（最小 18px） */
const FILM_CELL_RATIO = 0.042;
/** 时间线胶片时间网格档位（秒）：按缩放倍率切换，只抓可视区真实帧 */
const STRIP_INTERVALS = [0.5, 1, 2, 4, 8, 16, 32];
const OVERSCAN_PX = 600;
const IMAGE_CACHE_MAX = 480;
/** 波形峰值采样数：长素材放大后仍然有足够横向细节 */
const PEAK_BINS = 131072;

const UI_FONT = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif';
const MONO_FONT = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

const pad2 = (n: number) => String(n).padStart(2, '0');
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

/** 时长 → mm:ss（超过 1 小时补小时位） */
function fmtClock(seconds: number): string {
  if (!Number.isFinite(seconds)) return '00:00';
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${pad2(h)}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

// ── 模块级缓存：跨页签 / 重挂载不重复下载缩略图、不重复解码音频 ──
// 胶片轨可能跨几百个镜头帧：缓存的是等比缩小的 Canvas 缩略图，
// 只保留绘制所需的小图，避免几十张 1080P 原图常驻内存。
const THUMB_MAX_W = 192;
const imageCache = new Map<string, HTMLCanvasElement>();
const imagePending = new Set<string>();
const imageFailed = new Set<string>();
const redrawWaiters = new Set<() => void>();
const peakRequested = new Set<string>();
const peakFailed = new Set<string>();
/** 波形振幅预计算（pow 只算一次），滚动重绘直接查表 */
const amplitudeCache = new WeakMap<Float32Array, Float32Array>();

let redrawScheduled = 0;

function notifyRedraw() {
  // 🚀 合帧：一次 strip 会连续 onload 多张图，若每张都触发 React 重绘会卡顿；
  //    这里用 rAF 合并成每帧最多一次重绘。
  if (redrawScheduled) return;
  redrawScheduled = requestAnimationFrame(() => {
    redrawScheduled = 0;
    redrawWaiters.forEach((fn) => fn());
  });
}

/** 图片解码并发上限：避免一次性解码几十张 JPEG 把主线程顶住 */
const IMAGE_DECODE_MAX = 6;
const imageQueue: Array<() => void> = [];
let imageActive = 0;

function pumpImageQueue() {
  while (imageActive < IMAGE_DECODE_MAX && imageQueue.length > 0) {
    const start = imageQueue.shift();
    if (!start) break;
    imageActive += 1;
    start();
  }
}

function ensureImage(path?: string | null): HTMLCanvasElement | null {
  if (!path) return null;
  const url = getSafeMediaUrl(path);
  if (!url) return null;
  const cached = imageCache.get(url);
  if (cached) {
    // LRU：命中后移到队尾，反复来回滚动时不会把最近用过的帧挤出去重新解码
    imageCache.delete(url);
    imageCache.set(url, cached);
    return cached;
  }
  if (imageFailed.has(url)) return null;
  if (!imagePending.has(url)) {
    imagePending.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      imageActive = Math.max(0, imageActive - 1);
      imagePending.delete(url);
      if (img.width > 0 && img.height > 0) {
        // 等比缩到 400px 宽以内再缓存，胶片高度最多 ~120px，足够清晰
        const scale = Math.min(1, THUMB_MAX_W / img.width);
        const cw = Math.max(1, Math.round(img.width * scale));
        const ch = Math.max(1, Math.round(img.height * scale));
        const thumb = document.createElement('canvas');
        thumb.width = cw;
        thumb.height = ch;
        const tctx = thumb.getContext('2d');
        if (tctx) {
          tctx.drawImage(img, 0, 0, cw, ch);
          imageCache.set(url, thumb);
          if (imageCache.size > IMAGE_CACHE_MAX) {
            const oldest = imageCache.keys().next().value;
            if (oldest) imageCache.delete(oldest);
          }
        }
      }
      notifyRedraw();
      pumpImageQueue();
    };
    img.onerror = () => {
      imageActive = Math.max(0, imageActive - 1);
      imagePending.delete(url);
      imageFailed.add(url);
      pumpImageQueue();
    };
    imageQueue.push(() => {
      img.src = url;
    });
    pumpImageQueue();
  }
  return null;
}

function ensurePeaks(path?: string | null): Float32Array | null {
  if (!path) return null;
  const cached = getCachedAudioPeaks(path);
  if (cached) return cached;
  if (peakFailed.has(path)) return null;
  if (!peakRequested.has(path)) {
    peakRequested.add(path);
    loadAudioPeaks(path, PEAK_BINS).then((peaks) => {
      peakRequested.delete(path);
      if (!peaks) peakFailed.add(path);
      notifyRedraw();
    });
  }
  return null;
}

/**
 * 时间线胶片缓存（主进程按可视时间网格抽的真实帧）：
 *   key = projectId|mediaId|intervalSec → { times(ms 升序), urls }
 * 与步骤1 的稀疏帧互补：步骤1 负责兜底，这里负责当前倍率下的真实画面。
 */
const stripIndex = new Map<string, { times: number[]; urls: string[] }>();
/** 已发起过的窗口请求，避免滚动时重复 IPC（失败 6 秒后允许重试） */
const stripRequested = new Map<string, number>();

function nearestIndex(times: number[], ms: number): number {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < ms) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && ms - times[lo - 1] <= times[lo] - ms) return lo - 1;
  return lo;
}

function prepareCanvas(canvas: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D | null {
  const dpr = window.devicePixelRatio || 1;
  const pw = Math.max(1, Math.round(w * dpr));
  const ph = Math.max(1, Math.round(h * dpr));
  if (canvas.width !== pw || canvas.height !== ph) {
    canvas.width = pw;
    canvas.height = ph;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

function roundedPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

interface FilmShot {
  id: string;
  label: string;
  startMs: number;
  endMs: number;
  imagePath?: string;
  /** 成片段对应的源时间窗（原片模式与 startMs/endMs 相同），用于取真实采样帧 */
  srcStartMs?: number;
  srcEndMs?: number;
}

/** 步骤1 抽出的真实视频帧：源时间 → 图片地址（胶片轨的真实画面来源） */
interface SampleFrame {
  timeMs: number;
  path: string;
}

interface TimedCue {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  /** 用户在原声文稿里手动标记的歌词（与自动疑似歌词区分） */
  isLyric?: boolean;
  /** 对应 useStep1Store.asrLines 的下标（轨道上直接标记/取消歌词） */
  asrIndex?: number;
}

/**
 * 源时间 → 成片时间映射：ASR 字幕与歌词都记在源时间轴上，
 * 成片模式下按命中的切片段（srcIn–srcOut → cutIn–cutOut）逐段投影。
 */
function mapCuesToCut<T extends TimedCue>(cues: T[], segments: CutSegment[]): T[] {
  if (segments.length === 0) return [];
  const out: T[] = [];
  for (const cue of cues) {
    for (const seg of segments) {
      if (seg.srcOut <= cue.startMs || seg.srcIn >= cue.endMs) continue;
      const overlapStart = Math.max(cue.startMs, seg.srcIn);
      const overlapEnd = Math.min(cue.endMs, seg.srcOut);
      if (overlapEnd - overlapStart < 1) continue;
      const srcSpan = Math.max(1, seg.srcOut - seg.srcIn);
      const cutSpan = Math.max(1, seg.cutOut - seg.cutIn);
      out.push({
        ...cue,
        id: `${cue.id}@${seg.id}`,
        startMs: seg.cutIn + ((overlapStart - seg.srcIn) / srcSpan) * cutSpan,
        endMs: seg.cutIn + ((overlapEnd - seg.srcIn) / srcSpan) * cutSpan,
      });
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

/** 找当前句：取「已经开始的最后一条」——句间静音期保持上一句高亮，直到下一句开始 */
function findCueAt(cues: TimedCue[], ms: number): string | undefined {
  let lo = 0;
  let hi = cues.length - 1;
  let hit: string | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (cue.startMs <= ms) {
      hit = cue.id;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit;
}

/** 找时间点所在的字幕条（用于在轨道空白处右键，低倍率 Canvas 模式下也能标记） */
function findCueAtMs(cues: TimedCue[], ms: number): TimedCue | undefined {
  let lo = 0;
  let hi = cues.length - 1;
  let hit: TimedCue | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startMs <= ms) {
      hit = cues[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit && ms <= hit.endMs ? hit : undefined;
}

/** 找当前时间所在的镜头（按 startMs 升序二分，镜头之间允许有空洞） */
function findShotAt(shots: FilmShot[], ms: number): FilmShot | undefined {
  let lo = 0;
  let hi = shots.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const shot = shots[mid];
    if (ms < shot.startMs) hi = mid - 1;
    else if (ms >= shot.endMs) lo = mid + 1;
    else return shot;
  }
  return undefined;
}

/** 找时间上最接近的采样帧（按 timeMs 升序二分） */
function findFrameAt(frames: SampleFrame[], ms: number): SampleFrame | undefined {
  if (frames.length === 0) return undefined;
  let lo = 0;
  let hi = frames.length - 1;
  if (ms <= frames[0].timeMs) return frames[0];
  if (ms >= frames[hi].timeMs) return frames[hi];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].timeMs < ms) lo = mid + 1;
    else hi = mid;
  }
  const right = frames[lo];
  const left = frames[Math.max(0, lo - 1)];
  return ms - left.timeMs <= right.timeMs - ms ? left : right;
}

/** 成片时间 → 源时间（沿用镜头的 srcIn–srcOut 比例） */
function toSourceMs(shot: FilmShot, ms: number): number {
  if (shot.srcStartMs === undefined || shot.srcEndMs === undefined) return ms;
  const displaySpan = Math.max(1, shot.endMs - shot.startMs);
  const srcSpan = Math.max(1, shot.srcEndMs - shot.srcStartMs);
  return shot.srcStartMs + ((ms - shot.startMs) / displaySpan) * srcSpan;
}

export const WorkbenchTimeline: React.FC<WorkbenchTimelineProps> = ({ mode = 'orig' }) => {
  const { t } = useI18n();
  const shots = useProjectStore((s) => s.shots);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const projectId = useProjectStore((s) => s.projectId);
  const asrLines = useStep1Store((s) => s.asrLines);
  /** 字幕显示语言：译文优先（原声页头可切回原文），时间线字幕与文稿同源 */
  const subtitleLang = useStep1Store((s) => s.subtitleLang || 'translated');
  /** 字幕显示文本：译文模式下优先 translatedText，缺失时回退原文 */
  const pickAsrText = (line: { text?: string; translatedText?: string }) =>
    subtitleLang === 'translated' ? line.translatedText || line.text || '' : line.text || '';
  const extractionConfig = useStep1Store((s) => s.extractionConfig);
  const vlmCount = useStep2Store((s) => s.vlmFrames.length);
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const matches = useStep5Store((s) => s.matchResults);
  const chunks = useStep5Store((s) => s.videoChunks);
  const activeBgm = useStep5Store((s) => s.activeBgm);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const playerDuration = usePlayerStore((s) => s.duration);
  // 人声分离结果在 project store 里（不是 renderer 的 EditorState），取错 store 会让音轨直接没有波形
  const extractedVocalPath = useProjectStore((s) => s.extractedData.vocalPath || undefined);
  const extractedFramePaths = useProjectStore((s) => s.extractedData.framePaths);
  const extractedFrameTimeMs = useProjectStore((s) => s.extractedData.frameTimeMs);
  const excludedRanges = useProjectStore((s) => s.excludedRanges);
  const addExcludedRange = useProjectStore((s) => s.addExcludedRange);
  const removeExcludedRange = useProjectStore((s) => s.removeExcludedRange);

  const lastModeRef = useRef<Exclude<TimelineMode, 'freeze'>>('orig');
  useEffect(() => {
    if (mode !== 'freeze') lastModeRef.current = mode;
  }, [mode]);
  const effectiveMode: Exclude<TimelineMode, 'freeze'> = mode === 'freeze' ? lastModeRef.current : mode;

  // ── 视图状态 ──
  const [viewW, setViewW] = useState(0);
  const [bodyH, setBodyH] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [fit, setFit] = useState(true);
  const [pps, setPps] = useState(0);
  const [revision, setRevision] = useState(0);
  /** Alt + 拖拽创建排除区间的草稿 */
  const [rangeDraft, setRangeDraft] = useState<{ startMs: number; endMs: number } | null>(null);
  const rangeDragRef = useRef<{ startMs: number } | null>(null);
  /** 标记模式：开启后直接拖拽即可画广告区间，无需按 Alt */
  const [markMode, setMarkMode] = useState(false);
  /** 播放时是否自动跟随播放头 */
  const [followPlayhead, setFollowPlayhead] = useState(true);
  /** 跟随的真正开关（ref 同步更新）：手动滚动时立即脱离，避免下一次 timeupdate 把视口抢回去 */
  const followRef = useRef(true);
  /** 是否为「手动滚动」触发的临时脱离：播放头重新进入视口后自动恢复跟随 */
  const autoDetachRef = useRef(false);
  /** 手动滚动（滚轮 / 拖滚动条）→ 临时脱离跟随：播放不中断，可自由预览后面的内容 */
  const detachFollow = () => {
    autoDetachRef.current = true;
    if (!followRef.current) return;
    followRef.current = false;
    setFollowPlayhead(false);
  };
  /** 字幕/歌词轨右键菜单：直接标记/取消歌词 */
  const [cueMenu, setCueMenu] = useState<{ asrIndex: number; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!cueMenu) return;
    const close = () => setCueMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCueMenu(null);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [cueMenu]);
  /** 缩放时的浮动提示（滚轮触发，短暂出现后淡出） */
  const [zoomHud, setZoomHud] = useState(false);
  const zoomHudTimer = useRef<number | null>(null);

  /** 缩放 HUD：滚轮/快捷键缩放时短暂浮现，900ms 后淡出 */
  const showZoomHud = () => {
    setZoomHud(true);
    if (zoomHudTimer.current) window.clearTimeout(zoomHudTimer.current);
    zoomHudTimer.current = window.setTimeout(() => setZoomHud(false), 900);
  };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sbDragRef = useRef<{ startX: number; startScroll: number; trackW: number; thumbW: number } | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const filmRef = useRef<HTMLCanvasElement | null>(null);
  const waveRef = useRef<HTMLCanvasElement | null>(null);
  const densityRef = useRef<HTMLCanvasElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = useRef<{ sec: number; localX: number } | null>(null);
  const syncRef = useRef({ time: currentTime, at: performance.now() });

  // ── 数据：原片镜头 / 成片段 / 字幕 / 歌词 ──
  const sourceVideoPath = useMemo(
    () => mediaItems.find((i) => i.type === 'video')?.filePath || mediaItems[0]?.filePath,
    [mediaItems],
  );
  const videoMediaId = useMemo(
    () => mediaItems.find((i) => i.type === 'video')?.id,
    [mediaItems],
  );

  const origShots = useMemo<FilmShot[]>(
    () =>
      [...shots]
        .sort((a, b) => (a.start || 0) - (b.start || 0))
        .map((s, i) => ({
          id: s.id,
          label: `S${pad2(i + 1)}`,
          startMs: Math.max(0, (s.start || 0) * 1000),
          endMs: Math.max(0, (s.end || 0) * 1000),
          imagePath: s.coverPath || s.imagePath,
        }))
        .filter((s) => s.endMs > s.startMs),
    [shots],
  );

  const cutSegments = useMemo(
    () => buildCutSegments(matches, chunks, sourceVideoPath),
    [matches, chunks, sourceVideoPath],
  );

  const filmShots = useMemo<FilmShot[]>(() => {
    if (effectiveMode === 'orig') return origShots;
    return [...cutSegments]
      .sort((a, b) => a.cutIn - b.cutIn)
      .map((c, i) => ({
        id: c.id,
        label: `P${pad2(i + 1)}`,
        startMs: c.cutIn,
        endMs: c.cutOut,
        imagePath: c.imagePath,
        srcStartMs: c.srcIn,
        srcEndMs: c.srcOut,
      }))
      .filter((s) => s.endMs > s.startMs);
  }, [effectiveMode, origShots, cutSegments]);

  // 字幕轨按 ASR「整句」成条（与原型一致），词级切条只用于导出 SRT
  const sourceSubtitleCues = useMemo<TimedCue[]>(() => {
    const cues: TimedCue[] = [];
    asrLines.forEach((line, i) => {
      const startMs = Math.max(0, line.startMs || 0);
      const endMs = Math.max(startMs, line.endMs || startMs);
      if (endMs <= startMs) return;
      cues.push({ id: line.id || `asr_${i}`, startMs, endMs, text: pickAsrText(line), isLyric: Boolean(line.isLyric), asrIndex: i });
    });
    return cues.sort((a, b) => a.startMs - b.startMs);
  }, [asrLines, subtitleLang]);
  const sourceLyricCues = useMemo<TimedCue[]>(() => {
    const cues: TimedCue[] = [];
    asrLines.forEach((line, i) => {
      // 自动疑似歌词 + 用户手动标记的歌词都进歌词轨，避免重复标记
      if (!line.suspectedMusic && !line.isLyric) return;
      const startMs = Math.max(0, line.startMs || 0);
      const endMs = Math.max(startMs, line.endMs || startMs);
      if (endMs <= startMs) return;
      cues.push({ id: `ly_${line.id || i}`, startMs, endMs, text: pickAsrText(line), isLyric: Boolean(line.isLyric), asrIndex: i });
    });
    return cues;
  }, [asrLines, subtitleLang]);

  const viewSubtitleCues = useMemo(
    () =>
      effectiveMode === 'cut'
        ? mapCuesToCut(sourceSubtitleCues, cutSegments)
        : sourceSubtitleCues,
    [effectiveMode, sourceSubtitleCues, cutSegments],
  );

  const viewLyricCues = useMemo(
    () => (effectiveMode === 'cut' ? mapCuesToCut(sourceLyricCues, cutSegments) : sourceLyricCues),
    [effectiveMode, sourceLyricCues, cutSegments],
  );

  /** 排除区间（广告/无关）按当前模式投影；sourceId 保留源区间 id 供删除 */
  const viewExcludedRanges = useMemo(() => {
    const base = excludedRanges.map((r) => ({ ...r, sourceId: r.id }));
    if (effectiveMode !== 'cut') return base;
    const out: Array<ExcludedRange & { sourceId: string }> = [];
    for (const r of base) {
      for (const seg of cutSegments) {
        if (seg.srcOut <= r.startMs || seg.srcIn >= r.endMs) continue;
        const overlapStart = Math.max(r.startMs, seg.srcIn);
        const overlapEnd = Math.min(r.endMs, seg.srcOut);
        if (overlapEnd - overlapStart < 1) continue;
        const srcSpan = Math.max(1, seg.srcOut - seg.srcIn);
        const cutSpan = Math.max(1, seg.cutOut - seg.cutIn);
        out.push({
          ...r,
          startMs: seg.cutIn + ((overlapStart - seg.srcIn) / srcSpan) * cutSpan,
          endMs: seg.cutIn + ((overlapEnd - seg.srcIn) / srcSpan) * cutSpan,
        });
      }
    }
    return out.sort((a, b) => a.startMs - b.startMs);
  }, [excludedRanges, effectiveMode, cutSegments]);

  // ── 总时长 ──
  const totalSec = useMemo(() => {
    let maxMs = 0;
    if (effectiveMode === 'cut') {
      for (const c of cutSegments) maxMs = Math.max(maxMs, c.cutOut || 0);
      for (const p of paragraphs) maxMs = Math.max(maxMs, (p.startMs || 0) + (p.durationMs || 0));
    } else {
      for (const c of origShots) maxMs = Math.max(maxMs, c.endMs);
      for (const l of asrLines) maxMs = Math.max(maxMs, l.endMs || 0);
      if (playerDuration > 0) maxMs = Math.max(maxMs, playerDuration * 1000);
      // 媒体自身时长兜底：既没跑步骤1/2、播放器元数据也没到时，时间线仍要有一条可绘制的长度
      for (const item of mediaItems) {
        const sec = Number(item.duration) || 0;
        if (item.type === 'video' && sec > 0) maxMs = Math.max(maxMs, sec * 1000);
      }
    }
    return Math.max(0.001, maxMs / 1000);
  }, [effectiveMode, cutSegments, origShots, asrLines, paragraphs, playerDuration, mediaItems]);

  /**
   * 真实视频采样帧（步骤1 抽帧）：镜头自身没有封面时，用源时间的最近帧补位，
   * 这样画面轨永远显示影片真实画面，而不是黑块。
   */
  const filmFrames = useMemo<SampleFrame[]>(() => {
    const paths = Array.isArray(extractedFramePaths) ? extractedFramePaths : [];
    if (paths.length === 0) return [];
    const times = Array.isArray(extractedFrameTimeMs) ? extractedFrameTimeMs : [];
    const frames: SampleFrame[] = [];
    if (times.length === paths.length) {
      paths.forEach((p, i) => {
        const t = Number(times[i]);
        if (p && Number.isFinite(t)) frames.push({ timeMs: Math.max(0, Math.round(t)), path: p });
      });
    } else {
      // 时间戳缺失或长度不齐：按总时长均分，保证仍能取到画面
      const span = Math.max(1, totalSec * 1000);
      const step = span / Math.max(1, paths.length - 1);
      paths.forEach((p, i) => {
        if (p) frames.push({ timeMs: Math.round(step * i), path: p });
      });
    }
    return frames.sort((a, b) => a.timeMs - b.timeMs);
  }, [extractedFramePaths, extractedFrameTimeMs, totalSec]);

  // ── 缩放：fit 时跟随可视宽度；否则用存下来的 px/秒 ──
  const fitPps = viewW > 0 ? viewW / totalSec : 0;
  const ppsEff = (fit ? fitPps : pps) || 0.1;
  const maxPps = Math.max(MAX_PPS, fitPps * 4);
  const contentW = Math.max(viewW, totalSec * ppsEff);
  const showDomSubs = ppsEff >= MIN_DOM_PPS;

  // 底部自定义滚动条：滑块尺寸/位置按视口与内容宽度换算
  const sbMaxScroll = Math.max(0, contentW - viewW);
  const sbThumbPct = contentW > 0 && viewW > 0 ? clamp((viewW / contentW) * 100, 10, 100) : 100;
  const sbThumbLeftPct = sbMaxScroll > 0 ? (scrollLeft / sbMaxScroll) * (100 - sbThumbPct) : 0;

  // ── 时间线专用胶片：可视宽度 ≤ 150s（含默认 112s 窗口）时，按当前倍率请求可视区真实帧 ──
  const visibleSec = viewW > 0 ? viewW / ppsEff : 0;
  const stripEnabled =
    !!projectId && !!videoMediaId && !fit && ppsEff >= fitPps * 0.99 && visibleSec > 0 && visibleSec <= 150;
  const stripInterval = (() => {
    const desired = visibleSec / 26;
    let picked = STRIP_INTERVALS[0];
    for (const v of STRIP_INTERVALS) if (v <= desired) picked = v;
    return picked;
  })();
  const stripKey = `${projectId}|${videoMediaId}|${stripInterval}`;

  const stateRef = useRef({ pps: ppsEff, fitPps, viewW });
  stateRef.current = { pps: ppsEff, fitPps, viewW };
  /** 连续滚轮缩放的目标倍率：避免同一帧内多次事件用「新倍率 + 旧滚动位置」算锚点导致漂移 */
  const zoomTargetRef = useRef<number | null>(null);

  // ── 轨道高度：按可视高度铺满，底部不留空 ──
  const { videoH, trackH } = useMemo(() => {
    // 4 条轨道各自带 2px 上间距（刻度下方也算一段），总高必须扣掉 4 个间距
    const available = Math.max(0, bodyH - RULER_H - TRACK_GAP * 4);
    const baseTotal = VIDEO_H + TRACK_H * 3;
    if (available > 0 && available < baseTotal) {
      const k = available / baseTotal;
      const t = Math.max(22, Math.floor(TRACK_H * k));
      return { videoH: Math.max(26, available - t * 3), trackH: t };
    }
    const extra = Math.max(0, available - baseTotal);
    const t = Math.round(TRACK_H + (extra * 0.7) / 3);
    return { videoH: Math.max(VIDEO_H, available - t * 3), trackH: t };
  }, [bodyH]);
  const playheadH = videoH + trackH * 3 + TRACK_GAP * 3;

  // ── 片头/片尾（步骤1 的 OP/ED 裁剪） ──
  const { trimStartMs, trimEndMs } = useMemo(() => {
    const trim = extractionConfig?.mediaTrim;
    const video = mediaItems.find((i) => i.type === 'video');
    const per = video ? trim?.perMedia?.[video.id] : undefined;
    return {
      trimStartMs: per?.trimStartMs ?? trim?.defaultTrimStartMs ?? 0,
      trimEndMs: per?.trimEndMs ?? trim?.defaultTrimEndMs ?? 0,
    };
  }, [extractionConfig, mediaItems]);

  // ── 音轨来源：原片优先人声分离轨，成片优先 BGM ──
  const audioPath = useMemo(() => {
    if (effectiveMode === 'cut') {
      if (activeBgm?.filePath) return activeBgm.filePath;
    }
    const vocalItem = mediaItems.find((i) => i.sourceType === 'vocals');
    if (vocalItem?.filePath) return vocalItem.filePath;
    if (extractedVocalPath) return extractedVocalPath;
    const audioItem = mediaItems.find((i) => i.type === 'audio');
    return audioItem?.filePath || null;
  }, [effectiveMode, activeBgm, mediaItems, extractedVocalPath]);

  // ── 容器测量 & 滚动监听 ──
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      setViewW(el.clientWidth);
      setBodyH(el.clientHeight);
      setScrollLeft(el.scrollLeft);
    };
    update();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }
    window.addEventListener('resize', update);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);

  // 首次测量后进入「原型窗口」：112 秒铺满可视宽度；短素材仍保持适应
  const initializedRef = useRef(false);
  useLayoutEffect(() => {
    if (initializedRef.current || viewW <= 0) return;
    // ⚠️ 时长未知（媒体元数据/镜头尚未到达）时 totalSec 只有 0.001s，
    //    此时 fitPps = 视口宽 × 1000，一旦时长晚到就会固定成极端放大：
    //    表现就是画面轨全黑、滚动条滑块顶到最小。等真实时长再初始化。
    if (!(totalSec > 1)) return;
    initializedRef.current = true;
    const upper = Math.max(MAX_PPS, fitPps * 4);
    setPps(clamp(Math.max(fitPps, viewW / DEFAULT_WINDOW_SEC), 0.01, upper));
    setFit(false);
    // 长片头（如 77s）不要一打开就铺满遮罩：直接定位到成片内容起点
    pendingAnchorRef.current = { sec: Math.max(0, trimStartMs / 1000), localX: 0 };
  }, [viewW, fitPps, totalSec, trimStartMs]);

  // 时长 / 视口变化后修正越界倍率（媒体元数据晚到、切换素材），避免极端放大
  useLayoutEffect(() => {
    if (!(fitPps > 0)) return;
    const lower = Math.max(0.01, fitPps * MIN_ZOOM_OUT_RATIO);
    const upper = Math.max(MAX_PPS, fitPps * 4);
    setPps((prev) => {
      if (prev <= 0) return prev;
      if (prev < lower) return lower;
      if (prev > upper) return upper;
      return prev;
    });
  }, [fitPps]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    // 画布用 transform 钉在视口左侧：滚动时先同步位移，避免等待 React 重渲染出现闪空
    const syncOffsets = (x: number) => {
      const t = `translateX(${x}px)`;
      if (filmRef.current) filmRef.current.style.transform = t;
      if (waveRef.current) waveRef.current.style.transform = t;
      if (densityRef.current) densityRef.current.style.transform = t;
    };
    let lastCommit = 0;
    let settleTimer = 0;
    const commit = (x: number) => {
      lastCommit = performance.now();
      setScrollLeft(x);
    };
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const x = el.scrollLeft;
        syncOffsets(x);
        // 🚀 滚动期间最多 ~30fps 提交 React：
        //    画布已经用 transform 实时跟随，重绘与字幕虚拟化没必要每帧 60fps；
        //    滚动停止后再补一次最终位置，避免末尾差几像素。
        if (performance.now() - lastCommit >= 32) {
          commit(x);
        } else {
          window.clearTimeout(settleTimer);
          settleTimer = window.setTimeout(() => commit(el.scrollLeft), 60);
        }
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf) cancelAnimationFrame(raf);
      window.clearTimeout(settleTimer);
    };
  }, []);

  // 图片 / 峰值异步完成后触发重绘
  useEffect(() => {
    const fn = () => setRevision((v) => v + 1);
    redrawWaiters.add(fn);
    return () => {
      redrawWaiters.delete(fn);
    };
  }, []);

  // 请求当前可视区的真实视频帧（防抖 220ms，只抓可视区；主进程落盘后长期复用）
  useEffect(() => {
    if (!stripEnabled || !projectId || !videoMediaId) return;
    // 预读：暂停时可视区 + 前方 0.5 屏（后方 0.2 屏）；
    // 播放中只抓可视区，避免 ffmpeg 抽帧与视频解码/读盘抢资源把播放卡住。
    const aheadFactor = isPlaying ? 1 : 1.5;
    const backFactor = isPlaying ? 0 : 0.2;
    const fromSec = Math.max(0, (scrollLeft - viewW * backFactor) / ppsEff);
    const toSec = Math.min(totalSec, (scrollLeft + viewW * aheadFactor) / ppsEff);
    if (toSec - fromSec <= 0.05) return;
    const winKey = `${stripKey}|${Math.round(fromSec / stripInterval)}|${Math.round(toSec / stripInterval)}`;
    const last = stripRequested.get(winKey);
    if (last && performance.now() - last < 6000) return;
    const timer = window.setTimeout(() => {
      stripRequested.set(winKey, performance.now());
      API.media
        .timelineStrip({
          projectId,
          mediaId: videoMediaId,
          startSec: fromSec,
          endSec: toSec,
          intervalSec: stripInterval,
          width: 320,
        })
        .then((frames) => {
          if (!Array.isArray(frames) || frames.length === 0) {
            stripRequested.delete(winKey);
            return;
          }
          const prev = stripIndex.get(stripKey);
          const merged = new Map<number, string>();
          prev?.times.forEach((t, i) => merged.set(t, prev.urls[i]));
          frames.forEach((f) => merged.set(f.timeMs, f.url));
          const entries = [...merged.entries()].sort((a, b) => a[0] - b[0]);
          stripIndex.set(stripKey, {
            times: entries.map(([t]) => t),
            urls: entries.map(([, u]) => u),
          });
          // 🚀 不再在这里批量预解码整窗帧：绘制时只按可视格取图，
          //    避免一次 IPC 返回几十张图后集中解码造成明显卡顿。
          notifyRedraw();
        })
        .catch(() => stripRequested.delete(winKey));
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stripEnabled, stripKey, stripInterval, scrollLeft, viewW, ppsEff, totalSec, projectId, videoMediaId, isPlaying]);

  // ── 滚轮：Ctrl/⌘ 缩放（锚定光标下的时间），否则横向滚动 ──
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const s = stateRef.current;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const localX = e.clientX - rect.left;
        // 基准倍率必须与当前 scrollLeft 对应；连续事件用 zoomTargetRef 累乘，避免锚点漂移
        const basePps = Math.max(0.0001, s.pps);
        const anchorSec = (el.scrollLeft + localX) / basePps;
        const lower = Math.max(0.01, (s.fitPps > 0 ? s.fitPps : 0.01) * MIN_ZOOM_OUT_RATIO);
        const upper = Math.max(MAX_PPS, s.fitPps * 4, lower);
        const fromPps = zoomTargetRef.current ?? basePps;
        // 按滚轮实际位移换算倍率：鼠标一格≈1.16×，触控板连续小位移也平滑，不会一滑就飞
        const deltaY = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 300 : e.deltaY;
        const factor = clamp(Math.pow(1.0015, -deltaY), 0.8, 1.25);
        const next = clamp(fromPps * factor, lower, upper);
        if (Math.abs(next - fromPps) < 0.0001) return;
        pendingAnchorRef.current = { sec: anchorSec, localX };
        zoomTargetRef.current = next;
        setFit(false);
        setPps(next);
        showZoomHud();
        return;
      }
      // 触控板横向滑动：交回浏览器原生滚动，但同样视为手动滚动、脱离播放头跟随
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        if (el.scrollWidth > el.clientWidth + 1) detachFollow();
        return;
      }
      if (el.scrollWidth > el.clientWidth + 1) {
        e.preventDefault();
        detachFollow();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // 缩放后保持锚点时间停留在同一屏幕位置
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    const el = scrollRef.current;
    if (!anchor || !el) return;
    pendingAnchorRef.current = null;
    el.scrollLeft = clamp(
      anchor.sec * ppsEff - anchor.localX,
      0,
      Math.max(0, el.scrollWidth - el.clientWidth),
    );
    // 程序化滚动不一定立刻触发 scroll 事件，这里同步钉住画布
    const t = `translateX(${el.scrollLeft}px)`;
    if (filmRef.current) filmRef.current.style.transform = t;
    if (waveRef.current) waveRef.current.style.transform = t;
    if (densityRef.current) densityRef.current.style.transform = t;
    setScrollLeft(el.scrollLeft);
    zoomTargetRef.current = null;
  }, [ppsEff]);

  // ── 胶片层 ──
  useEffect(() => {
    const canvas = filmRef.current;
    if (!canvas || viewW <= 0) return;
    const w = viewW;
    const h = videoH;
    const ctx = prepareCanvas(canvas, w, h);
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    // 缩到「适应」以下时，内容只画到 totalSec 对应的像素位置，右侧留出空白富余量
    const contentEndX = Math.max(0, Math.min(w, totalSec * ppsEff - scrollLeft));
    if (contentEndX > 0) {
      ctx.fillStyle = '#0b0d0e';
      ctx.fillRect(0, 0, contentEndX, h);
    }

    if (filmShots.length === 0) {
      ctx.font = '10px -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.32)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        effectiveMode === 'cut'
          ? t['workbench.timeline.canvas.emptyCut']
          : t['workbench.timeline.canvas.emptyOrig'],
        w / 2,
        h / 2,
      );
      ctx.textAlign = 'left';
      return;
    }

    const drawCover = (img: HTMLCanvasElement, dx: number, dy: number, dw: number, dh: number) => {
      const scale = Math.max(dw / img.width, dh / img.height);
      const ww = img.width * scale;
      const hh = img.height * scale;
      ctx.drawImage(img, dx + (dw - ww) / 2, dy + (dh - hh) / 2, ww, hh);
    };

    // 取某源时间最近的真实画面：时间线胶片缓存优先，步骤1 抽帧兜底
    const frameAt = (srcMs: number): HTMLCanvasElement | null => {
      if (stripEnabled) {
        const idx = stripIndex.get(stripKey);
        if (idx && idx.times.length > 0) {
          const nearest = nearestIndex(idx.times, srcMs);
          // 胶片帧离目标时间太远时先别用（避免张冠李戴），交给步骤1 帧即时占位
          if (Math.abs(idx.times[nearest] - srcMs) <= stripInterval * 2500) {
            const img = ensureImage(idx.urls[nearest]);
            if (img) return img;
          }
        }
      }
      // ⚡ 步骤1 帧兜底/占位：新区域在 ffmpeg 抽帧完成前就能显示真实画面，拖拽不再是一段黑
      const frame = findFrameAt(filmFrames, srcMs);
      return frame ? ensureImage(frame.path) : null;
    };

    // 胶片：沿时间轴连续铺满可视区（不再按台词镜头留缝，静音段也不会露出黑条）
    const cellW = Math.max(18, viewW * FILM_CELL_RATIO);
    const startPx = Math.floor(scrollLeft / cellW) * cellW;
    for (let cx = startPx; cx < scrollLeft + contentEndX; cx += cellW) {
      const dx = cx - scrollLeft;
      if (dx >= contentEndX) break;
      const drawW = Math.min(cellW, contentEndX - dx);
      const displayMs = Math.min(totalSec * 1000, ((cx + cellW / 2) / ppsEff) * 1000);

      let img: HTMLCanvasElement | null = null;
      if (effectiveMode === 'cut') {
        const seg = findShotAt(filmShots, displayMs);
        if (seg) img = frameAt(toSourceMs(seg, displayMs)) || ensureImage(seg.imagePath);
      } else {
        // 采样帧尚未就绪时回退到镜头封面，避免整条胶片轨发黑「像没加载」
        const shot = findShotAt(filmShots, displayMs);
        img = frameAt(displayMs) || (shot ? ensureImage(shot.imagePath) : null);
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(dx, 0, drawW, h);
      ctx.clip();
      if (img && img.width > 0 && img.height > 0) {
        drawCover(img, dx, 0, drawW, h);
      } else {
        ctx.fillStyle = '#16191b';
        ctx.fillRect(dx, 0, drawW, h);
      }
      ctx.restore();

      // 1px 胶片格线（对齐内容坐标，滚动时不抖动）
      ctx.fillStyle = 'rgba(0,0,0,0.20)';
      ctx.fillRect(Math.round(dx), 0, 1, h);
    }

    // 统一明暗：顶部微高光 + 底部压暗，让不同亮度的帧更像一条连续胶片
    const shade = ctx.createLinearGradient(0, 0, 0, h);
    shade.addColorStop(0, 'rgba(255,255,255,0.05)');
    shade.addColorStop(0.35, 'rgba(255,255,255,0)');
    shade.addColorStop(0.72, 'rgba(0,0,0,0.10)');
    shade.addColorStop(1, 'rgba(0,0,0,0.28)');
    ctx.fillStyle = shade;
    if (contentEndX > 0) ctx.fillRect(0, 0, contentEndX, h);

    // 成片模式：剪辑点用浅色细线标记；片段够宽时才显示 P01 标签
    if (effectiveMode === 'cut') {
      for (const seg of filmShots) {
        const x0 = (seg.startMs / 1000) * ppsEff - scrollLeft;
        const x1 = (seg.endMs / 1000) * ppsEff - scrollLeft;
        if (x1 < 0 || x0 > w) continue;
        ctx.fillStyle = 'rgba(255,255,255,0.14)';
        ctx.fillRect(Math.round(x0), 0, 1, h);
        if (x1 - x0 >= 110) {
          ctx.font = MONO_FONT;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const tw = ctx.measureText(seg.label).width;
          ctx.fillStyle = 'rgba(0,0,0,0.5)';
          roundedPath(ctx, x0 + 4, 4, tw + 8, 14, 3);
          ctx.fill();
          ctx.fillStyle = 'rgba(255,255,255,0.9)';
          ctx.fillText(seg.label, x0 + 8, 11);
        }
      }
    }

    // 片头 / 片尾遮罩（仅原片）
    if (effectiveMode === 'orig') {
      const drawMask = (startSec: number, endSec: number, label: string) => {
        const x0 = startSec * ppsEff - scrollLeft;
        const x1 = endSec * ppsEff - scrollLeft;
        const left = Math.max(0, Math.min(w, x0));
        const right = Math.max(0, Math.min(w, x1));
        if (right - left < 1) return;
        ctx.fillStyle = 'rgba(0,0,0,0.58)';
        ctx.fillRect(left, 0, right - left, h);
        if (right - left > 44) {
          ctx.font = UI_FONT;
          ctx.fillStyle = 'rgba(255,255,255,0.82)';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, (left + right) / 2, h / 2);
          ctx.textAlign = 'left';
        }
      };
      if (trimStartMs > 0) drawMask(0, trimStartMs / 1000, t['workbench.timeline.mask.head']);
      if (trimEndMs > 0) drawMask(Math.max(0, totalSec - trimEndMs / 1000), totalSec, t['workbench.timeline.mask.tail']);
    }
  }, [
    viewW,
    scrollLeft,
    ppsEff,
    filmShots,
    filmFrames,
    stripEnabled,
    stripKey,
    effectiveMode,
    trimStartMs,
    trimEndMs,
    totalSec,
    videoH,
    revision,
  ]);

  // ── 音轨波形层 ──
  useEffect(() => {
    const canvas = waveRef.current;
    if (!canvas || viewW <= 0) return;
    const w = viewW;
    const h = trackH;
    const ctx = prepareCanvas(canvas, w, h);
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    const mid = h / 2;
    // 波形只覆盖真实音频时长对应的像素宽；缩到适应以下时右侧留白，不再拉伸铺满
    const contentPx = Math.max(1, totalSec * ppsEff);
    const endX = Math.max(0, Math.min(w, contentPx - scrollLeft));
    const peaks = ensurePeaks(audioPath);
    if (!peaks || peaks.length === 0) {
      if (endX > 0) {
        ctx.fillStyle = 'rgba(208,211,214,0.24)';
        ctx.fillRect(0, mid, endX, 1);
      }
      return;
    }

    let amps = amplitudeCache.get(peaks);
    if (!amps) {
      // pow 逐点只算一次：滚动时每秒要重绘上千列，不能每帧重复 Math.pow
      amps = new Float32Array(peaks.length);
      for (let i = 0; i < peaks.length; i += 1) amps[i] = Math.pow(peaks[i], 0.6);
      amplitudeCache.set(peaks, amps);
    }

    ctx.fillStyle = 'rgba(212,215,219,0.52)';
    // 单次 path + fill：比逐列 fillRect 少上千次绘制调用，滚动更稳
    ctx.beginPath();
    for (let px = 0; px < endX; px += 1) {
      const ratio = clamp((scrollLeft + px) / contentPx, 0, 1);
      const index = Math.min(amps.length - 1, Math.floor(ratio * amps.length));
      const barH = Math.max(0.8, amps[index] * mid * 0.96);
      ctx.rect(px, mid - barH, 1, barH * 2);
    }
    ctx.fill();
  }, [viewW, scrollLeft, ppsEff, totalSec, audioPath, trackH, revision]);

  // ── 可视区间虚拟化 ──
  const visFromMs = Math.max(0, ((scrollLeft - OVERSCAN_PX) / ppsEff) * 1000);
  const visToMs = ((scrollLeft + viewW + OVERSCAN_PX) / ppsEff) * 1000;
  const visibleSubs = useMemo(
    () => viewSubtitleCues.filter((c) => c.endMs >= visFromMs && c.startMs <= visToMs),
    [viewSubtitleCues, visFromMs, visToMs],
  );
  const visibleLyrics = useMemo(
    () => viewLyricCues.filter((c) => c.endMs >= visFromMs && c.startMs <= visToMs),
    [viewLyricCues, visFromMs, visToMs],
  );
  const activeCueId = useMemo(
    () => findCueAt(viewSubtitleCues, currentTime * 1000),
    [viewSubtitleCues, currentTime],
  );

  // ── 低倍率字幕密度层 ──
  useEffect(() => {
    const canvas = densityRef.current;
    if (!canvas || viewW <= 0 || showDomSubs) return;
    const w = viewW;
    const h = trackH;
    const ctx = prepareCanvas(canvas, w, h);
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#fff';
    for (const cue of viewSubtitleCues) {
      if (cue.endMs < visFromMs || cue.startMs > visToMs) continue;
      const x0 = (cue.startMs / 1000) * ppsEff - scrollLeft;
      const x1 = (cue.endMs / 1000) * ppsEff - scrollLeft;
      if (x1 < 0 || x0 > w) continue;
      // 全片概览用中性密度带；已标记歌词更淡并加顶部短线，避免和普通字幕混淆
      ctx.globalAlpha = cue.isLyric ? 0.08 : cue.id === activeCueId ? 0.4 : 0.16;
      ctx.fillRect(x0, 6, Math.max(1, x1 - x0), h - 12);
      if (cue.isLyric) {
        ctx.globalAlpha = 0.3;
        ctx.fillRect(x0, 4, Math.max(2, x1 - x0), 1.5);
      }
    }
    ctx.globalAlpha = 1;
  }, [
    showDomSubs,
    viewW,
    scrollLeft,
    ppsEff,
    viewSubtitleCues,
    visFromMs,
    visToMs,
    activeCueId,
    trackH,
    revision,
  ]);

  // ── 播放头 ──
  const placePlayhead = (seconds: number) => {
    const el = playheadRef.current;
    if (!el) return;
    const x = clamp(seconds, 0, totalSec) * ppsEff;
    el.style.transform = `translateX(${x}px)`;
  };

  // 缩放 / 视图宽度变化后立即重新落位（避免播放中滚动时被 React 重渲染带回旧值）
  useLayoutEffect(() => {
    placePlayhead(syncRef.current.time);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ppsEff, totalSec, contentW]);

  useEffect(() => {
    syncRef.current = { time: currentTime, at: performance.now() };
    if (!isPlaying) placePlayhead(currentTime);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTime, isPlaying, ppsEff]);

  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    const tick = () => {
      const s = syncRef.current;
      // 外推封顶 0.45s：视频卡顿/缓冲时 timeupdate 会停，
      // 不封顶的话播放头会一直往前跑，出现「视频冻住、轨道和文案在走」。
      placePlayhead(s.time + Math.min((performance.now() - s.at) / 1000, 0.45));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, ppsEff, totalSec]);

  // ── 显式定位（点击文稿台词 / 点击轨道 / 外部 seek）→ 重新对齐并恢复跟随 ──
  //    与「手动滚动脱离跟随」互补：浏览时视口不被抢，定位时一定联动。
  const lastTimeRef = useRef({ time: currentTime, at: performance.now() });
  useEffect(() => {
    const now = performance.now();
    const prev = lastTimeRef.current;
    const dt = (now - prev.at) / 1000;
    const delta = currentTime - prev.time;
    lastTimeRef.current = { time: currentTime, at: now };
    // 播放中按正常节拍推进不算 seek；只有明显晚于节拍的跳变，或暂停时的时间变化才算
    const jumped = isPlaying ? Math.abs(delta) > Math.max(0.8, dt * 3) : Math.abs(delta) > 0.06;
    if (jumped) {
      autoDetachRef.current = false;
      if (!followRef.current) {
        followRef.current = true;
        setFollowPlayhead(true);
      }
    }
  }, [currentTime, isPlaying]);

  // ── 跟随播放头：播放中让播放头保持在可视区右侧留白内，临近右缘就整体前推 ──
  //    手动滚动会临时脱离（autoDetachRef）；播放头重新进入视口后自动恢复跟随。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || fit || !ppsEff || viewW <= 0) return;
    const x = clamp(currentTime, 0, totalSec) * ppsEff;
    const left = el.scrollLeft;
    const edge = Math.max(56, viewW * 0.12);
    // 用户主动关闭跟随：不自动恢复
    if (!followRef.current) {
      if (!autoDetachRef.current) return;
      // 手动浏览后，播放头追上来了（重新进入视口）→ 自动恢复跟随
      if (x >= left + edge && x <= left + viewW - edge) {
        autoDetachRef.current = false;
        followRef.current = true;
        setFollowPlayhead(true);
      }
      return;
    }
    // 舒适区：播放头在 [left+edge, right-edge] 内不滚动，避免贴边
    if (x >= left + edge && x <= left + viewW - edge) return;
    const max = Math.max(0, el.scrollWidth - el.clientWidth);
    // 越过右缘（或外部定位到左侧）时重排，把播放头放到视口 ~30% 处，前方留出预读画面
    const next = clamp(x - viewW * 0.3, 0, max);
    if (Math.abs(next - left) < 0.5) return;
    el.scrollLeft = next;
  }, [currentTime, ppsEff, fit, viewW, totalSec, followPlayhead]);

  // ── 交互：点击 / 拖动按精确横坐标定位；Alt + 拖拽标记排除区间（广告等）──
  const seekAtClientX = (clientX: number) => {
    const el = contentRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const x = clamp(clientX - rect.left, 0, contentW);
    const seconds = x / ppsEff;
    const st = usePlayerStore.getState();
    if (st.duration > 0) st.seek(seconds);
    else st.setCurrentTime(seconds);
  };

  /** 客户端横坐标 → 源时间毫秒（用于排除区间） */
  const msAtClientX = (clientX: number) => {
    const el = contentRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return clamp(((clientX - rect.left) / Math.max(0.0001, ppsEff)) * 1000, 0, totalSec * 1000);
  };

  /** 横坐标 → 所在字幕/歌词条（低倍率 Canvas 模式下也按时间命中） */
  const cueAtClientX = (clientX: number) => {
    const ms = msAtClientX(clientX);
    return findCueAtMs(viewSubtitleCues, ms) ?? findCueAtMs(viewLyricCues, ms);
  };

  /**
   * 字幕/歌词轨右键：按横坐标找当前字幕条并打开歌词标记菜单。
   * 低倍率下字幕是 Canvas 密度层，没有逐条 DOM，这里用时间命中兜底，
   * 保证任何缩放倍率都能单独标记某句字幕为歌词。
   */
  const handleTrackContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const cue = cueAtClientX(e.clientX);
    if (typeof cue?.asrIndex !== 'number') return;
    setCueMenu({ asrIndex: cue.asrIndex, x: e.clientX, y: e.clientY });
  };

  /** 排除区间落库（创建/删除后调用，读取最新 store 值） */
  const persistExcludedRanges = () => {
    const pid = useProjectStore.getState().projectId;
    if (!pid) return;
    void API.project.saveData(pid, { excludedRanges: useProjectStore.getState().excludedRanges }).catch((e) => {
      console.warn('[Timeline] 排除区间落库失败:', e);
    });
    // 🚫 排除区间是步骤3/4/5的输入 → 标记下游过期
    void markArtifactsStale(['3', '4', '5']);
  };

  const handleRemoveExcludedRange = (sourceId: string) => {
    removeExcludedRange(sourceId);
    persistExcludedRanges();
  };

  /** 轨道上直接标记 / 取消歌词（与文稿同源，双向即时同步） */
  const handleToggleCueLyric = (asrIndex: number) => {
    const all = useStep1Store.getState().asrLines;
    if (!all[asrIndex]) return;
    useProjectStore.getState().saveSnapshot();
    const next = all.map((line, i) => (i === asrIndex ? { ...line, isLyric: !line.isLyric } : line));
    useStep1Store.getState().setAsrLines(next);
    const pid = useProjectStore.getState().projectId;
    if (pid) {
      void API.project.saveData(pid, { asrLines: next }).catch((e) => {
        console.warn('[Timeline] 歌词标记落库失败:', e);
      });
    }
    void markArtifactsStale(['3', '4', '5']);
    setCueMenu(null);
  };

  const dragRef = useRef(false);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // Alt + 拖拽（或标记模式下直接拖拽）：创建排除区间，不改变播放头
    if (e.altKey || markMode) {
      const startMs = msAtClientX(e.clientX);
      rangeDragRef.current = { startMs };
      setRangeDraft({ startMs, endMs: startMs });
      safeSetPointerCapture(e.currentTarget, e.pointerId);
      return;
    }
    dragRef.current = true;
    safeSetPointerCapture(e.currentTarget, e.pointerId);
    seekAtClientX(e.clientX);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (rangeDragRef.current) {
      setRangeDraft({ startMs: rangeDragRef.current.startMs, endMs: msAtClientX(e.clientX) });
      return;
    }
    if (!dragRef.current) return;
    seekAtClientX(e.clientX);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (rangeDragRef.current) {
      const startMs = rangeDragRef.current.startMs;
      const endMs = msAtClientX(e.clientX);
      rangeDragRef.current = null;
      setRangeDraft(null);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* noop */
      }
      const from = Math.min(startMs, endMs);
      const to = Math.max(startMs, endMs);
      // 过短的选择视为误触，不建区间
      if (to - from >= 200) {
        addExcludedRange({
          id: `ex_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          startMs: Math.round(from),
          endMs: Math.round(to),
          kind: 'ad',
        });
        persistExcludedRanges();
      }
      return;
    }
    if (!dragRef.current) return;
    dragRef.current = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* noop */
    }
  };

  // ── 底部自定义滚动条：拖动滑块 / 点击轨道跳转 ──
  const onSbPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || sbMaxScroll <= 0) return;
    // 拖 / 点自定义滚动条 = 手动浏览：脱离播放头跟随，播放本身不受影响
    detachFollow();
    const rect = e.currentTarget.getBoundingClientRect();
    const thumbW = Math.max(28, (viewW / Math.max(1, contentW)) * rect.width);
    const thumbLeft = (el.scrollLeft / sbMaxScroll) * Math.max(1, rect.width - thumbW);
    const x = e.clientX - rect.left;
    if (x >= thumbLeft && x <= thumbLeft + thumbW) {
      sbDragRef.current = { startX: e.clientX, startScroll: el.scrollLeft, trackW: rect.width, thumbW };
      safeSetPointerCapture(e.currentTarget, e.pointerId);
    } else {
      el.scrollLeft = clamp((x - thumbW / 2) / Math.max(1, rect.width - thumbW), 0, 1) * sbMaxScroll;
    }
  };
  const onSbPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = sbDragRef.current;
    const el = scrollRef.current;
    if (!drag || !el) return;
    const range = Math.max(1, drag.trackW - drag.thumbW);
    el.scrollLeft = drag.startScroll + ((e.clientX - drag.startX) / range) * sbMaxScroll;
  };
  const onSbPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!sbDragRef.current) return;
    sbDragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* noop */
    }
  };

  /** 缩放：以视口中心为锚点，缩放后中心时间不跑位 */
  const zoomBy = (factor: number) => {
    const el = scrollRef.current;
    const lower = Math.max(0.01, Math.max(fitPps, 0.1) * MIN_ZOOM_OUT_RATIO);
    // 用 stateRef 读取与当前滚动位置对应的倍率；连续事件通过 zoomTargetRef 累乘
    const basePps = Math.max(0.0001, stateRef.current.pps);
    const fromPps = zoomTargetRef.current ?? basePps;
    const next = clamp(fromPps * factor, lower, maxPps);
    if (Math.abs(next - fromPps) < 0.001) return;
    if (el) {
      const centerX = el.clientWidth / 2;
      const centerSec = (el.scrollLeft + centerX) / basePps;
      pendingAnchorRef.current = { sec: centerSec, localX: centerX };
    }
    zoomTargetRef.current = next;
    setFit(false);
    setPps(next);
  };

  /** 适应宽度：清掉锚点，让整片刚好铺满视口 */
  const zoomToFit = () => {
    pendingAnchorRef.current = null;
    zoomTargetRef.current = null;
    setFit(true);
    const el = scrollRef.current;
    if (el) el.scrollLeft = 0;
  };

  /** 滚轮缩放：按位移换算倍率（鼠标一格≈1.16×），并短暂显示缩放 HUD */
  const zoomByWheel = (deltaY: number) => {
    const factor = clamp(Math.pow(1.0015, -deltaY), 0.8, 1.25);
    zoomBy(factor);
    showZoomHud();
  };
  useEffect(
    () => () => {
      if (zoomHudTimer.current) window.clearTimeout(zoomHudTimer.current);
    },
    [],
  );

  const modeNote =
    (effectiveMode === 'cut'
      ? t['workbench.timeline.summary.cut'].replace('{count}', String(cutSegments.length))
      : t['workbench.timeline.summary.orig'].replace('{count}', String(origShots.length))) +
    (excludedRanges.length > 0
      ? t['workbench.timeline.summary.excluded'].replace('{count}', String(excludedRanges.length))
      : '');
  const zoomRatio = fitPps > 0 ? ppsEff / fitPps : 1;

  // 当前可视时间窗（用于头部右侧信息）
  const viewStartSec = clamp(scrollLeft / Math.max(0.0001, ppsEff), 0, totalSec);
  const viewEndSec = clamp((scrollLeft + viewW) / Math.max(0.0001, ppsEff), 0, totalSec);

  const rulerTicks = useMemo(() => {
    // 按当前 px/秒挑一个「整」的刻度间隔，保证标签间距 >= 90px；
    // 只渲染可视区附近的刻度，2 小时放大后也不会铺满 DOM。
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400];
    const step = steps.find((s) => s * ppsEff >= 90) ?? steps[steps.length - 1];
    const fromSec = Math.max(0, Math.floor((scrollLeft - OVERSCAN_PX) / ppsEff / step) * step);
    const toSec = Math.min(totalSec, (scrollLeft + viewW + OVERSCAN_PX) / ppsEff);
    const ticks: { sec: number; edge: 'start' | 'end' | 'mid' }[] = [];
    for (let sec = fromSec; sec <= toSec + 0.001; sec += step) {
      ticks.push({ sec, edge: sec <= 0 ? 'start' : sec >= totalSec - 0.001 ? 'end' : 'mid' });
    }
    return ticks;
  }, [ppsEff, scrollLeft, viewW, totalSec]);

  const subtitleClipStyle = (cue: TimedCue, active: boolean): React.CSSProperties => ({
    position: 'absolute',
    top: 2,
    bottom: 2,
    left: (cue.startMs / 1000) * ppsEff,
    width: Math.max(1, ((cue.endMs - cue.startMs) / 1000) * ppsEff - 1),
    display: 'flex',
    alignItems: 'center',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    padding: '0 5px',
    borderRadius: 4,
    fontSize: 11,
    lineHeight: '18px',
    border: cue.isLyric
      ? `1px dashed ${active ? 'rgba(255,255,255,0.55)' : 'color-mix(in srgb, var(--foreground) 34%, transparent)'}`
      : `1px solid ${active ? 'var(--accent)' : 'color-mix(in srgb, var(--accent) 52%, transparent)'}`,
    background: cue.isLyric
      ? active
        ? 'color-mix(in srgb, #fff 16%, transparent)'
        : 'color-mix(in srgb, #fff 7%, transparent)'
      : active
        ? 'color-mix(in srgb, var(--accent) 40%, transparent)'
        : 'color-mix(in srgb, var(--accent) 22%, transparent)',
    color: cue.isLyric
      ? active ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.62)'
      : active ? '#fff' : 'rgba(255,255,255,0.82)',
    boxSizing: 'border-box',
  });

  return (
    <div className="relative shrink-0 h-[244px] max-h-[52%] flex flex-col overflow-hidden">
      {/* 头部：统计 + 片头片尾（缩放已集成到底部滚动条） */}
      <div className="flex items-center gap-3 h-[26px] px-3 shrink-0 overflow-hidden whitespace-nowrap text-[11px] text-muted-foreground">
        <span className="shrink-0 text-[11px] font-medium text-foreground tracking-wider">
          {t['workbench.timeline.title']}
        </span>
        <div className="flex items-center gap-2 flex-1 min-w-0 overflow-hidden">
          <span>{modeNote}</span>
          <span>
            {t['workbench.timeline.total']}{' '}
            <b className="font-mono font-normal text-foreground/85">{fmtClock(totalSec)}</b>
          </span>
          <span>
            {t['workbench.timeline.shots']}{' '}
            <b className="font-mono font-normal text-foreground/85">
              {effectiveMode === 'cut' ? cutSegments.length : origShots.length}
            </b>{' '}
            · {t['workbench.timeline.frames']}{' '}
            <b className="font-mono font-normal text-foreground/85">{vlmCount}</b>
          </span>
          <span>
            {t['workbench.timeline.lines']}{' '}
            <b className="font-mono font-normal text-foreground/85">{asrLines.length}</b>
          </span>
          <span>
            {t['workbench.timeline.lyrics']}{' '}
            <b className="font-mono font-normal text-foreground/85">
              {effectiveMode === 'cut' ? viewLyricCues.length : sourceLyricCues.length}
            </b>
          </span>
          {effectiveMode === 'orig' && trimStartMs > 0 && (
            <span className="text-[11px] text-muted-foreground">
              {t['workbench.timeline.trim.head']}{' '}
              <b className="font-mono font-normal text-foreground/85">00:00–{fmtClock(trimStartMs / 1000)}</b>
            </span>
          )}
          {effectiveMode === 'orig' && trimEndMs > 0 && (
            <span className="text-[11px] text-muted-foreground">
              {t['workbench.timeline.trim.tail']}{' '}
              <b className="font-mono font-normal text-foreground/85">
                {fmtClock(Math.max(0, totalSec - trimEndMs / 1000))}–{fmtClock(totalSec)}
              </b>
            </span>
          )}
        </div>
        {/* 右侧：当前视口时间窗，填补头部空白并提供定位参考 */}
        <span
          className="ml-auto shrink-0 pl-2 font-mono text-[10px] tabular-nums text-fg-tertiary"
          title={t['workbench.timeline.rangeTitle']}
        >
          {t['workbench.timeline.viewport']
            .replace('{start}', fmtClock(viewStartSec))
            .replace('{end}', fmtClock(viewEndSec))}
        </span>
      </div>

      {/* 功能行：标记 / 跟随 / 缩放 */}
      <div className="flex items-center gap-1 h-[28px] px-3 shrink-0 border-t border-border/20 text-[11px] text-muted-foreground">
        <button
          type="button"
          onClick={() => setMarkMode((v) => !v)}
          className={`inline-flex items-center gap-1 h-[20px] px-1.5 rounded-[3px] transition-colors cursor-pointer ${
            markMode ? 'text-accent bg-accent/10' : 'hover:text-foreground hover:bg-white/[0.06]'
          }`}
          title={t['workbench.timeline.markModeTitle']}
        >
          <Flag size={12} />
          {t['workbench.timeline.markMode']}
        </button>
        <span className="mx-0.5 h-3 w-px bg-border/40" />
        <button
          type="button"
          onClick={() => {
            const next = !followRef.current;
            followRef.current = next;
            autoDetachRef.current = false;
            setFollowPlayhead(next);
          }}
          className={`inline-flex items-center gap-1 h-[20px] px-1.5 rounded-[3px] transition-colors cursor-pointer ${
            followPlayhead
              ? 'text-foreground/85'
              : 'text-fg-tertiary hover:text-foreground hover:bg-white/[0.06]'
          }`}
          title={t['workbench.timeline.followTitle']}
        >
          {followPlayhead ? <Pin size={12} /> : <PinOff size={12} />}
          {t['workbench.timeline.follow']}
        </button>
        <span className="mx-0.5 h-3 w-px bg-border/40" />
        <button
          type="button"
          onClick={() => {
            zoomBy(0.8);
            showZoomHud();
          }}
          className="grid place-items-center w-5 h-5 rounded-[3px] hover:text-foreground hover:bg-white/[0.06] cursor-pointer"
          title={t['workbench.timeline.zoom.out']}
        >
          <Minus size={12} />
        </button>
        <span className="w-[46px] text-center font-mono text-[10px] tabular-nums text-foreground/90">
          ×{zoomRatio.toFixed(2)}
        </span>
        <button
          type="button"
          onClick={() => {
            zoomBy(1.25);
            showZoomHud();
          }}
          className="grid place-items-center w-5 h-5 rounded-[3px] hover:text-foreground hover:bg-white/[0.06] cursor-pointer"
          title={t['workbench.timeline.zoom.in']}
        >
          <Plus size={12} />
        </button>
        <button
          type="button"
          onClick={zoomToFit}
          className="inline-flex items-center gap-1 h-[20px] px-1.5 rounded-[3px] hover:text-foreground hover:bg-white/[0.06] cursor-pointer"
          title={t['workbench.timeline.zoom.fitTitle']}
        >
          <Maximize2 size={12} />
          {t['workbench.timeline.zoom.fit']}
        </button>
        <span className="ml-auto text-[10px] text-fg-tertiary">
          {markMode ? t['workbench.timeline.hint.markMode'] : t['workbench.timeline.hint.default']}
        </span>
      </div>

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* 固定轨道标签列 */}
        <div className="shrink-0 flex flex-col" style={{ width: LABEL_W, gap: TRACK_GAP }}>
          <div style={{ height: RULER_H }} />
          {[
            { label: t['workbench.timeline.track.video'], h: videoH },
            { label: t['workbench.timeline.track.subtitle'], h: trackH },
            { label: t['workbench.timeline.track.lyric'], h: trackH },
            { label: t['workbench.timeline.track.audio'], h: trackH },
          ].map((item) => (
            <div
              key={item.label}
              className="text-right text-[11px] text-muted-foreground"
              style={{ height: item.h, lineHeight: `${item.h}px`, whiteSpace: 'nowrap' }}
            >
              {item.label}
            </div>
          ))}
        </div>
        <div style={{ width: LABEL_GAP }} className="shrink-0" />

        {/* 原生横向滚动区 */}
        <div
          ref={scrollRef}
          className="flex-1 min-w-0 min-h-0 overflow-x-auto overflow-y-hidden no-scrollbar"
          style={{ overscrollBehaviorX: 'contain' }}
        >
          <div
            ref={contentRef}
            className="relative select-none touch-none"
            style={{ width: contentW, minWidth: contentW, cursor: markMode ? 'crosshair' : 'default' }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            role="presentation"
            title={
              markMode
                ? t['workbench.timeline.overlay.markMode']
                : t['workbench.timeline.overlay.default']
            }
          >
            {/* 刻度 */}
            <div className="relative" style={{ height: RULER_H }}>
              {rulerTicks.map((tick) => (
                <span
                  key={tick.sec}
                  className="absolute top-0 font-mono text-[10px] text-muted-foreground"
                  style={{
                    left: tick.sec * ppsEff,
                    transform:
                      tick.edge === 'start' ? 'none' : tick.edge === 'end' ? 'translateX(-100%)' : 'translateX(-50%)',
                  }}
                >
                  {fmtClock(tick.sec)}
                </span>
              ))}
              {/* 排除区间标记（广告/无关片段）：标尺下沿，可删除 */}
              {viewExcludedRanges.map((range) => {
                const left = (range.startMs / 1000) * ppsEff;
                const width = Math.max(12, ((range.endMs - range.startMs) / 1000) * ppsEff);
                return (
                  <div
                    key={`ex_${range.id}`}
                    className="absolute flex items-center"
                    style={{ left, top: RULER_H - 14, height: 12, zIndex: 5 }}
                    onPointerDown={(e) => e.stopPropagation()}
                    title={t['workbench.timeline.excluded.title']
                      .replace('{start}', fmtClock(range.startMs / 1000))
                      .replace('{end}', fmtClock(range.endMs / 1000))}
                  >
                    <span
                      className="h-full flex items-center overflow-hidden whitespace-nowrap rounded-[3px] px-1 text-[9px]"
                      style={{
                        width: Math.max(12, width - 14),
                        background: 'color-mix(in srgb, #e8a33d 20%, transparent)',
                        border: '1px solid color-mix(in srgb, #e8a33d 55%, transparent)',
                        color: '#eec27f',
                      }}
                    >
                      {width > 64
                        ? t['workbench.timeline.excluded.badgeFull']
                        : width > 30
                          ? t['workbench.timeline.excluded.badge']
                          : ''}
                    </span>
                    <button
                      className="ml-0.5 grid place-items-center w-3 h-3 shrink-0 rounded-[3px] text-[10px] leading-none text-muted-foreground hover:text-foreground hover:bg-white/10 cursor-pointer"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveExcludedRange(range.sourceId);
                      }}
                      title={t['workbench.timeline.excluded.deleteTitle']}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>

            {/* 画面：胶片缩略图（Canvas，只画可视区；sticky 让滚动由合成器接管） */}
            <div
              className="relative overflow-hidden"
              style={{
                height: videoH,
                marginTop: TRACK_GAP,
                borderRadius: 4,
                background: '#0b0d0e',
                boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06)',
              }}
            >
              <canvas
                ref={filmRef}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  width: viewW,
                  height: videoH,
                  borderRadius: 4,
                  transform: `translateX(${scrollLeft}px)`,
                  willChange: 'transform',
                }}
              />
            </div>

            {/* 字幕：高倍率用 DOM 虚拟化，低倍率用 Canvas 密度层 */}
            <div
              className="relative overflow-hidden select-none"
              onContextMenu={handleTrackContextMenu}
              title={t['workbench.timeline.subtitle.trackTitle']}
              style={{
                height: trackH,
                marginTop: TRACK_GAP,
                borderRadius: 4,
                background: 'color-mix(in srgb, #000 18%, transparent)',
              }}
            >
              {showDomSubs ? (
                visibleSubs.map((cue) => {
                  const width = Math.max(1, ((cue.endMs - cue.startMs) / 1000) * ppsEff - 1);
                  return (
                    <span
                      key={cue.id}
                      className="group"
                      style={subtitleClipStyle(cue, cue.id === activeCueId)}
                      title={t['workbench.timeline.subtitle.cueTitle']
                        .replace('{text}', cue.text)
                        .replace('{start}', fmtClock(cue.startMs / 1000))
                        .replace('{end}', fmtClock(cue.endMs / 1000))
                        .replace(
                          '{lyricSuffix}',
                          cue.isLyric ? t['workbench.timeline.subtitle.lyricSuffix'] : '',
                        )}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (typeof cue.asrIndex === 'number') {
                          setCueMenu({ asrIndex: cue.asrIndex, x: e.clientX, y: e.clientY });
                        }
                      }}
                    >
                      {width >= 8 ? `${cue.isLyric ? '♪ ' : ''}${cue.text}` : ''}
                      {typeof cue.asrIndex === 'number' && width >= 14 && (
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleCueLyric(cue.asrIndex as number);
                          }}
                          className="absolute right-[2px] top-1/2 -translate-y-1/2 grid place-items-center w-[13px] h-[13px] rounded-[3px] opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer outline-none"
                          style={{
                            background: 'color-mix(in srgb, #000 48%, transparent)',
                            color: 'rgba(255,255,255,0.92)',
                            boxShadow: '0 0 0 1px color-mix(in srgb, #fff 16%, transparent)',
                          }}
                          title={
                            cue.isLyric
                              ? t['workbench.timeline.lyric.unmarkTitle']
                              : t['workbench.timeline.lyric.markTitle']
                          }
                        >
                          <Music2 size={9} />
                        </button>
                      )}
                    </span>
                  );
                })
              ) : (
                <canvas
                  ref={densityRef}
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    width: viewW,
                    height: trackH,
                    borderRadius: 4,
                    transform: `translateX(${scrollLeft}px)`,
                    willChange: 'transform',
                  }}
                />
              )}
              {viewSubtitleCues.length === 0 && (
                <span className="absolute inset-0 flex items-center justify-center text-[10px] text-fg-subtle">
                  {t['workbench.timeline.subtitle.empty']}
                </span>
              )}
            </div>

            {/* 歌词：只做标记，不写解说 */}
            <div
              className="relative overflow-hidden select-none"
              onContextMenu={handleTrackContextMenu}
              title={t['workbench.timeline.lyric.trackTitle']}
              style={{
                height: trackH,
                marginTop: TRACK_GAP,
                borderRadius: 4,
                background: 'color-mix(in srgb, #000 18%, transparent)',
              }}
            >
              {visibleLyrics.map((cue) => {
                const width = Math.max(1, ((cue.endMs - cue.startMs) / 1000) * ppsEff - 1);
                const label = cue.isLyric
                  ? width > 90
                    ? t['workbench.timeline.lyric.badgeMarkedFull']
                    : width > 26
                      ? t['workbench.timeline.lyric.badgeMarked']
                      : ''
                  : width > 90
                    ? t['workbench.timeline.lyric.badgeMarkFull']
                    : width > 26
                      ? t['workbench.timeline.lyric.badgeMark']
                      : '';
                return (
                  <span
                    key={cue.id}
                    className="group absolute flex items-center overflow-hidden whitespace-nowrap"
                    style={{
                      top: 2,
                      bottom: 2,
                      left: (cue.startMs / 1000) * ppsEff,
                      width,
                      padding: '0 5px',
                      borderRadius: 4,
                      border: cue.isLyric
                        ? '1px solid color-mix(in srgb, var(--foreground) 46%, transparent)'
                        : '1px dashed color-mix(in srgb, var(--foreground) 28%, transparent)',
                      background: cue.isLyric
                        ? 'color-mix(in srgb, var(--foreground) 10%, transparent)'
                        : 'transparent',
                      color: cue.isLyric
                        ? 'color-mix(in srgb, var(--foreground) 82%, transparent)'
                        : 'color-mix(in srgb, var(--foreground) 62%, transparent)',
                      fontSize: 11,
                      lineHeight: '18px',
                      boxSizing: 'border-box',
                    }}
                    title={t['workbench.timeline.lyric.cueTitle']
                      .replace('{text}', cue.text)
                      .replace(
                        '{state}',
                        cue.isLyric
                          ? t['workbench.timeline.lyric.stateMarked']
                          : t['workbench.timeline.lyric.stateSuspect'],
                      )}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (typeof cue.asrIndex === 'number') {
                        setCueMenu({ asrIndex: cue.asrIndex, x: e.clientX, y: e.clientY });
                      }
                    }}
                  >
                    {label}
                    {typeof cue.asrIndex === 'number' && width >= 14 && (
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleCueLyric(cue.asrIndex as number);
                        }}
                        className="absolute right-[2px] top-1/2 -translate-y-1/2 grid place-items-center w-[13px] h-[13px] rounded-[3px] opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer outline-none"
                        style={{
                          background: 'color-mix(in srgb, #000 42%, transparent)',
                          color: 'rgba(255,255,255,0.92)',
                          boxShadow: '0 0 0 1px color-mix(in srgb, #fff 14%, transparent)',
                        }}
                        title={t['workbench.timeline.lyric.unmarkTitle']}
                      >
                        <Music2 size={9} />
                      </button>
                    )}
                  </span>
                );
              })}
              {viewLyricCues.length === 0 && (
                <span className="absolute inset-0 flex items-center justify-center text-[10px] text-fg-subtle">
                  {t['workbench.timeline.lyric.empty']}
                </span>
              )}
            </div>

            {/* 音轨：真实音频峰值（Canvas，只画可视区） */}
            <div
              className="relative overflow-hidden"
              style={{
                height: trackH,
                marginTop: TRACK_GAP,
                borderRadius: 4,
                background: 'color-mix(in srgb, #000 18%, transparent)',
              }}
            >
              <canvas
                ref={waveRef}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  width: viewW,
                  height: trackH,
                  borderRadius: 4,
                  transform: `translateX(${scrollLeft}px)`,
                  willChange: 'transform',
                }}
              />
              {!audioPath && (
                <span className="absolute inset-0 flex items-center justify-center text-[10px] text-fg-subtle">
                  {t['workbench.timeline.noAudioTrack']}
                </span>
              )}
            </div>

            {/* 排除区间覆盖层：半透明斜纹贯通四条轨道，不拦截交互 */}
            {viewExcludedRanges.map((range) => (
              <div
                key={`ex_overlay_${range.id}`}
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: (range.startMs / 1000) * ppsEff,
                  top: RULER_H + TRACK_GAP,
                  width: Math.max(2, ((range.endMs - range.startMs) / 1000) * ppsEff),
                  height: playheadH,
                  background: 'repeating-linear-gradient(45deg, rgba(232,163,61,0.14) 0 5px, transparent 5px 10px)',
                  borderLeft: '1px solid color-mix(in srgb, #e8a33d 55%, transparent)',
                  borderRight: '1px solid color-mix(in srgb, #e8a33d 55%, transparent)',
                  pointerEvents: 'none',
                  zIndex: 2,
                }}
              />
            ))}
            {rangeDraft && (
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: (Math.min(rangeDraft.startMs, rangeDraft.endMs) / 1000) * ppsEff,
                  top: RULER_H + TRACK_GAP,
                  width: Math.max(2, (Math.abs(rangeDraft.endMs - rangeDraft.startMs) / 1000) * ppsEff),
                  height: playheadH,
                  background: 'repeating-linear-gradient(45deg, rgba(232,163,61,0.22) 0 5px, transparent 5px 10px)',
                  border: '1px dashed rgba(232,163,61,0.8)',
                  borderRadius: 3,
                  pointerEvents: 'none',
                  zIndex: 4,
                }}
              />
            )}

            {/* 播放头：DOM + RAF 插值 */}
            <div
              ref={playheadRef}
              aria-hidden="true"
              style={{
                position: 'absolute',
                left: 0,
                top: RULER_H + TRACK_GAP,
                height: playheadH,
                width: 1,
                background: '#fff',
                boxShadow: '0 0 5px rgba(255,255,255,0.35)',
                pointerEvents: 'none',
                zIndex: 3,
              }}
            >
              <span
                style={{
                  position: 'absolute',
                  top: -1,
                  left: -2,
                  width: 5,
                  height: 5,
                  borderRadius: 1,
                  background: '#fff',
                }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* 底部栏：滚动条本身即缩放面（拖动滚动 / 滚轮缩放） */}
      <div className="shrink-0 h-[22px] flex items-center gap-1.5 pr-2 border-t border-border/30">
        <div className="shrink-0" style={{ width: LABEL_W + LABEL_GAP }} />
        <div
          className="group/sb zt-scrollbar relative flex-1 h-[14px] flex items-center cursor-default select-none touch-none"
          onPointerDown={onSbPointerDown}
          onPointerMove={onSbPointerMove}
          onPointerUp={onSbPointerUp}
          onPointerCancel={onSbPointerUp}
          onWheel={(e) => {
            e.stopPropagation();
            zoomByWheel(e.deltaY);
          }}
          role="presentation"
          title={t['workbench.timeline.scrollbar.title']}
        >
          <span
            className="absolute inset-x-0 h-[3px] rounded-[4px] transition-[height] duration-150 ease-out group-hover/sb:h-[5px]"
            style={{ background: 'color-mix(in srgb, var(--foreground) 10%, transparent)' }}
          />
          <span
            className="zt-scrollbar-thumb absolute h-[5px] rounded-[4px] transition-[height,background-color] duration-150 ease-out group-hover/sb:h-[7px]"
            style={{ width: `${sbThumbPct}%`, left: `${sbThumbLeftPct}%` }}
          />
        </div>
        {/* 提示直接放在滚动条行内：平时显示可视时长，缩放时切换为倍率 */}
        <span
          className={`w-[44px] shrink-0 text-right font-mono text-[10px] tabular-nums transition-colors duration-150 ${
            zoomHud ? 'text-foreground' : 'text-muted-foreground'
          }`}
          title={t['workbench.timeline.zoom.hudTitle']}
        >
          {zoomHud
            ? `×${(fitPps > 0 ? ppsEff / fitPps : 1).toFixed(1)}`
            : visibleSec > 0
              ? fmtClock(visibleSec)
              : '—'}
        </span>
      </div>
      {/* 字幕/歌词轨右键菜单：直接标记或取消歌词 */}
      {cueMenu && (
        <div
          className="fixed z-[120] min-w-[168px] rounded-[4px] border border-border/60 bg-popover p-1 text-[12px] text-foreground/85 shadow-2xl"
          style={{
            left: Math.min(cueMenu.x, window.innerWidth - 190),
            top: Math.min(cueMenu.y, window.innerHeight - 52),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            className="block w-full text-left px-2 h-7 rounded-[3px] hover:bg-white/[0.08] cursor-pointer"
            onClick={() => handleToggleCueLyric(cueMenu.asrIndex)}
          >
            {asrLines[cueMenu.asrIndex]?.isLyric
              ? t['workbench.timeline.context.unmark']
              : t['workbench.timeline.context.mark']}
          </button>
        </div>
      )}
    </div>
  );
};

/** setPointerCapture 的安全封装（部分内核在元素未挂载时会抛错） */
function safeSetPointerCapture(el: Element, pointerId: number) {
  try {
    (el as HTMLElement).setPointerCapture(pointerId);
  } catch {
    /* noop */
  }
}

export default WorkbenchTimeline;
