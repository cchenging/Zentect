// Module: editor/workbench/frontend/components/WorkbenchMonitor
// 新版工作台监看器 —— 显示窗口 / 视频窗口分离：
//   · 显示窗口：宽高比 = 工程（导出）比例，随画幅切换实时变化；
//   · 视频窗口：源画面比例（默认 16:9），在显示窗口内按「适应/填充」摆放，并支持手动缩放 + 拖拽平移。
// 不复用旧 Player 的 object-contain 画布，因为旧画布无法表达「显示窗口 ≠ 视频窗口」的两层比例关系。

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
  Minus,
  Plus,
  Maximize,
  RefreshCw,
  Film,
  Music,
  Info,
  Loader2,
} from 'lucide-react';
import { useEditorStore } from '@renderer/store/useStore';
import { useI18n } from '@renderer/store/useI18n';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { API } from '@renderer/api';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import type { MediaProbeInfo } from '../../../../../shared/types';
import { formatTime } from '@modules/editor/preview';
import { cutTotalMs, type CutSegment } from '../types/cutPlayback';
import { punctuateAsrText } from '../utils/textPunctuation';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';

type FitMode = 'contain' | 'cover';

/** 画幅可选值（与旧播放器、导出弹窗保持同一套字样） */
const RATIO_OPTIONS = ['16:9', '9:16', '4:3', '1:1'] as const;

/**
 * 命中排除区间时返回区间结束毫秒；不在区间内返回 null。
 * 播放时据此自动跳过广告/无关片段。
 */
function findExcludedEndMs(ranges: Array<{ startMs: number; endMs: number }>, ms: number): number | null {
  for (const range of ranges) {
    if (ms >= range.startMs && ms < range.endMs) return range.endMs;
  }
  return null;
}

/** 比例字符串 → 宽高比（兼容 16:9 / 16/9 两种历史写法） */
function parseAspect(ratio: string): number {
  const [w, h] = String(ratio || '16:9').split(/[:/]/).map(Number);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w / h : 16 / 9;
}

/** 秒 → HH:MM:SS:FF 时间码（与经典 PlayerControls 同口径） */
function formatTimecode(seconds: number, fps: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00:00:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const f = Math.floor((seconds % 1) * fps);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(s)}:${p(f)}`;
}

/**
 * 把源分辨率折算成易读的画幅标签。
 * 常见比例（16:9 / 4:3 / 1:1 / 9:16 / 2.39:1 / 2.35:1 / 21:9）直接给名称，
 * 其余按两位小数输出（如 1920×804 → 2.39:1）。
 */
function formatSourceRatio(dims: { width: number; height: number } | null): string {
  if (!dims) return '';
  const r = dims.width / dims.height;
  if (!Number.isFinite(r) || r <= 0) return '';
  const presets: Array<[number, string]> = [
    [16 / 9, '16:9'],
    [4 / 3, '4:3'],
    [1, '1:1'],
    [9 / 16, '9:16'],
    [2.39, '2.39:1'],
    [2.35, '2.35:1'],
    [21 / 9, '21:9'],
  ];
  for (const [value, label] of presets) {
    if (Math.abs(r - value) / value < 0.02) return label;
  }
  return `${r.toFixed(2)}:1`;
}

export interface WorkbenchMonitorProps {
  onImportClick?: () => void;
  onReplaceClick?: () => void;
  /** 成片房间：传入成片播放段后进入成片播放模式（单 video 换源） */
  cutSegments?: CutSegment[];
}

export const WorkbenchMonitor: React.FC<WorkbenchMonitorProps> = ({ onImportClick, onReplaceClick, cutSegments }) => {
  const { t } = useI18n();
  const projectRatio = useEditorStore((s) => s.projectRatio);
  const setProjectRatio = useEditorStore((s) => s.setProjectRatio);
  const activePlaySource = usePlayerStore((s) => s.activePlaySource);
  const excludedRanges = useProjectStore((s) => s.excludedRanges);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const duration = usePlayerStore((s) => s.duration);
  const manualSeekTime = usePlayerStore((s) => s.manualSeekTime);
  const setCurrentTime = usePlayerStore((s) => s.setCurrentTime);
  const setVideoDuration = usePlayerStore((s) => s.setVideoDuration);
  const setManualSeekTime = usePlayerStore((s) => s.setManualSeekTime);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ttsRef = useRef<HTMLAudioElement | null>(null);
  const bgmRef = useRef<HTMLAudioElement | null>(null);
  const lastAudioSyncRef = useRef(0);
  const prevPlayingRef = useRef(isPlaying);
  /** 真实缓冲状态：waiting / stalled 时显示，playing / canplay 时收起（延迟 180ms 防闪烁） */
  const [buffering, setBuffering] = useState(false);
  const bufferTimerRef = useRef<number>(0);
  useEffect(
    () => () => {
      window.clearTimeout(bufferTimerRef.current);
    },
    [],
  );
  const markBuffering = () => {
    window.clearTimeout(bufferTimerRef.current);
    bufferTimerRef.current = window.setTimeout(() => setBuffering(true), 180);
  };
  const clearBuffering = () => {
    window.clearTimeout(bufferTimerRef.current);
    setBuffering(false);
  };

  /** 成片播放模式：单 video 换源，按段切换并换算成片时间 */
  const cutMode = !!cutSegments && cutSegments.length > 0;
  const cutTotal = useMemo(() => cutTotalMs(cutSegments || []), [cutSegments]);
  const [segmentIndex, setSegmentIndex] = useState(0);
  const segmentIndexRef = useRef(0);
  const pendingCutSeekRef = useRef<number | null>(null);
  const switchingRef = useRef(false);

  const activeSeg = cutMode
    ? cutSegments![Math.min(segmentIndex, cutSegments!.length - 1)]
    : null;
  const cutSrc = activeSeg ? getSafeMediaUrl(activeSeg.filePath) : null;

  /** 成片混音：配音（按段落）+ BGM（循环、普通段压低） */
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const activeBgm = useStep5Store((s) => s.activeBgm);
  const ttsByMatch = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of ttsResults) {
      if (item.audioUrl) map.set(item.id, item.audioUrl);
    }
    return map;
  }, [ttsResults]);
  const bgmUrl = cutMode && activeBgm?.filePath ? getSafeMediaUrl(activeBgm.filePath) : null;
  const ttsByMatchRef = useRef(ttsByMatch);
  ttsByMatchRef.current = ttsByMatch;

  useEffect(() => {
    segmentIndexRef.current = segmentIndex;
  }, [segmentIndex]);

  /** 成片时间 → 该段源素材时间 */
  function applyCutSeekToVideo(video: HTMLVideoElement, cutMs: number, segment: CutSegment) {
    video.playbackRate = segment.rate;
    const srcMs = segment.srcIn + (cutMs - segment.cutIn) * segment.rate;
    const startSec = segment.srcIn / 1000;
    const endSec = Math.max(startSec, segment.srcOut / 1000 - 0.02);
    const target = Math.max(startSec, Math.min(endSec, srcMs / 1000));
    if (Number.isFinite(target)) video.currentTime = target;
  }

  /** 切到下一段；到最后一段则停止 */
  const advanceCut = () => {
    if (!cutMode || switchingRef.current) return;
    const segments = cutSegments!;
    const next = segmentIndexRef.current + 1;
    if (next >= segments.length) {
      switchingRef.current = true;
      usePlayerStore.getState().pause();
      setCurrentTime(cutTotal / 1000);
      setTimeout(() => {
        switchingRef.current = false;
      }, 80);
      return;
    }
    switchingRef.current = true;
    pendingCutSeekRef.current = segments[next].cutIn;
    setSegmentIndex(next);
  };

  /** 进入成片房间 / 匹配结果变化：成片从 0 开始 */
  useEffect(() => {
    if (!cutMode) return;
    segmentIndexRef.current = 0;
    setSegmentIndex(0);
    pendingCutSeekRef.current = 0;
    usePlayerStore.getState().setCurrentTime(0);
    usePlayerStore.getState().setDuration(Math.max(0.01, cutTotal / 1000));
  }, [cutMode, cutSegments, cutTotal]);

  /** 舞台可用尺寸（用于计算显示窗口在监看区内等比放置） */
  const [stage, setStage] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => setStage({ w: el.clientWidth, h: el.clientHeight });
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

  /**
   * 显示窗口：固定为工程（导出）比例，在监看区内等比放到最大。
   * 注意区分：显示窗口 ≠ 视频窗口，后者按素材比例在这个窗口内适应/填充。
   */
  const PAD = 8;
  const display = useMemo(() => {
    const availW = Math.max(0, stage.w - PAD * 2);
    const availH = Math.max(0, stage.h - PAD * 2);
    if (!availW || !availH) return { w: 0, h: 0 };
    const ratio = parseAspect(projectRatio);
    let w = availW;
    let h = w / ratio;
    if (h > availH) {
      h = availH;
      w = h * ratio;
    }
    return { w, h };
  }, [stage, projectRatio]);

  /** 视频窗口：源画面比例（默认 16:9）+ 适应/填充 + 手动缩放平移 */
  const [sourceAspect, setSourceAspect] = useState(16 / 9);
  /** 源视频真实像素尺寸（video 元素实测，优先于数据库值） */
  const [sourceMeta, setSourceMeta] = useState<{ width: number; height: number } | null>(null);
  /** ffprobe 探测结果（编码/码率/体积/音频声道），按素材缓存 */
  const [probeInfo, setProbeInfo] = useState<MediaProbeInfo | null>(null);
  /** 视频信息详情浮层 */
  const [infoOpen, setInfoOpen] = useState(false);
  const infoWrapRef = useRef<HTMLDivElement | null>(null);
  const [fitMode, setFitMode] = useState<FitMode>('contain');
  const [zoom, setZoom] = useState(1);
  /** 缩放预设菜单（点百分比展开，避免常驻按钮占空间） */
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false);
  const zoomMenuRef = useRef<HTMLDivElement | null>(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const [muted, setMuted] = useState(false);
  /** 仅静音原声（不影响配音 / BGM），由监看头部的「原声」开关控制 */
  const [originalMuted, setOriginalMuted] = useState(false);
  /** 主音量（0~1）：实时作用于视频/音频/配音/BGM */
  const [volume, setVolume] = useState(1);
  /** 音量悬浮条（fixed 定位，不占传输条空间，也不被滚动容器裁剪） */
  const [volOpen, setVolOpen] = useState(false);
  const [volAnchor, setVolAnchor] = useState({ x: 0, y: 0 });
  const volBtnRef = useRef<HTMLButtonElement | null>(null);
  const volTrackRef = useRef<HTMLDivElement | null>(null);
  const volPopRef = useRef<HTMLDivElement | null>(null);
  const volCloseTimer = useRef<number | null>(null);

  /** 滚轮调节音量（上下各 5%），并阻止事件冒泡导致传输条横向滚动 */
  const adjustVolumeBy = (dir: number) => {
    setVolume((v) => {
      const next = Math.min(1, Math.max(0, Math.round((v + dir * 0.05) * 100) / 100));
      if (next > 0) setMuted(false);
      return next;
    });
  };

  const openVolume = () => {
    if (volCloseTimer.current) {
      window.clearTimeout(volCloseTimer.current);
      volCloseTimer.current = null;
    }
    const rect = volBtnRef.current?.getBoundingClientRect();
    if (rect) setVolAnchor({ x: rect.left + rect.width / 2, y: rect.top });
    setVolOpen(true);
  };
  const scheduleCloseVolume = () => {
    if (volCloseTimer.current) window.clearTimeout(volCloseTimer.current);
    volCloseTimer.current = window.setTimeout(() => setVolOpen(false), 160);
  };
  useEffect(() => () => {
    if (volCloseTimer.current) window.clearTimeout(volCloseTimer.current);
  }, []);

  /** 浮层打开时：点击外部 / Esc 立即关闭，避免遮挡后续操作 */
  useEffect(() => {
    if (!volOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (volBtnRef.current?.contains(target) || volPopRef.current?.contains(target)) return;
      setVolOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVolOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [volOpen]);

  /** 按鼠标纵坐标设置音量（竖向滑块点击/拖动） */
  const setVolumeByClientY = (clientY: number) => {
    const el = volTrackRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const next = Math.min(1, Math.max(0, 1 - (clientY - rect.top) / Math.max(1, rect.height)));
    setVolume(next);
    if (next > 0) setMuted(false);
  };

  const volumePct = Math.round((muted ? 0 : volume) * 100);

  /** 按成片时间同步配音 / BGM：普通段压低 BGM 播 TTS，原声段静音 TTS、恢复 BGM */
  function syncCutAudio(cutMs: number, playing: boolean) {
    const segment = cutMode ? cutSegments![segmentIndexRef.current] : null;
    if (!segment) return;
    const offset = Math.max(0, (cutMs - segment.cutIn) / 1000);

    const tts = ttsRef.current;
    if (tts) {
      const url = segment.keepOriginal ? '' : ttsByMatchRef.current.get(segment.id) || '';
      if (!url) {
        tts.pause();
        if (tts.getAttribute('src')) tts.removeAttribute('src');
      } else {
        if (tts.getAttribute('src') !== url) {
          tts.dataset.offset = String(offset);
          tts.src = url;
        } else if (Math.abs(tts.currentTime - offset) > 0.25) {
          try {
            tts.currentTime = Math.max(0, Math.min(offset, tts.duration || offset));
          } catch {
            /* 元数据未就绪，等 loadedmetadata */
          }
        }
        tts.volume = muted ? 0 : volume;
        if (playing) tts.play().catch(() => {});
        else tts.pause();
      }
    }

    const bgm = bgmRef.current;
    if (bgm) {
      bgm.loop = true;
      bgm.volume = muted ? 0 : (segment.keepOriginal ? 0.3 : 0.12) * volume;
      const bgmDuration = bgm.duration || 0;
      if (bgmDuration > 0) {
        const target = (cutMs / 1000) % bgmDuration;
        if (Math.abs(bgm.currentTime - target) > 0.4) bgm.currentTime = target;
      }
      if (playing) bgm.play().catch(() => {});
      else bgm.pause();
    }
  }

  /** 切段 / 播放状态 / 静音变化时重新对齐混音 */
  useEffect(() => {
    if (!cutMode) return;
    syncCutAudio(usePlayerStore.getState().currentTime * 1000, isPlaying);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cutMode, isPlaying, activeSeg?.id, cutSrc, muted, volume, bgmUrl]);

  const videoRect = useMemo(() => {
    const dw = display.w;
    const dh = display.h;
    if (!dw || !dh || (!cutMode && activePlaySource?.type !== 'video')) return null;
    const r = sourceAspect;
    const displayAspect = dw / dh;
    let baseW: number;
    let baseH: number;
    if (fitMode === 'contain') {
      if (displayAspect >= r) { baseH = dh; baseW = dh * r; }
      else { baseW = dw; baseH = dw / r; }
    } else if (displayAspect >= r) { baseW = dw; baseH = dw / r; }
    else { baseH = dh; baseW = dh * r; }

    const w = baseW * zoom;
    const h = baseH * zoom;
    // 自由平移：不限制拖拽距离，想挪多远都可以（双击画面复位）
    return { w, h, left: (dw - w) / 2 + pan.x, top: (dh - h) / 2 + pan.y };
  }, [display, sourceAspect, fitMode, zoom, pan, activePlaySource, cutMode]);

  /** 填充相对适应的放大系数：窗口与素材同比例时为 1（两者完全一致） */
  const fillFactor = useMemo(() => {
    const dw = display.w;
    const dh = display.h;
    if (!dw || !dh || !sourceAspect) return 1;
    const displayAspect = dw / dh;
    return displayAspect >= sourceAspect ? displayAspect / sourceAspect : sourceAspect / displayAspect;
  }, [display, sourceAspect]);

  /** 百分比 = 实际呈现倍率：适应为基准 100%，填充按裁切比例放大 */
  const effectivePercent = Math.round((fitMode === 'cover' ? fillFactor : 1) * zoom * 100);

  /** 播放/暂停同步（视频/音频统一处理；成片模式跟随当前段倍速） */
  useEffect(() => {
    const media = videoRef.current || audioRef.current;
    if (!media) return;
    if (cutMode) {
      if (isPlaying) {
        if (media instanceof HTMLVideoElement && activeSeg) media.playbackRate = activeSeg.rate;
        media.play().catch(() => {});
      } else {
        media.pause();
      }
      prevPlayingRef.current = isPlaying;
      return;
    }
    if (isPlaying && !prevPlayingRef.current) media.play().catch(() => {});
    else if (!isPlaying && prevPlayingRef.current) media.pause();
    prevPlayingRef.current = isPlaying;
  }, [isPlaying, cutMode, activeSeg, cutSrc]);

  /** 切换素材 / 显示窗口首次就绪后：若处于播放态，新元素自动续播 */
  useEffect(() => {
    if (cutMode) return;
    const media = videoRef.current || audioRef.current;
    if (media && usePlayerStore.getState().isPlaying) media.play().catch(() => {});
  }, [activePlaySource, display.w, display.h, cutMode]);

  /** 进度条拖拽 → 实际跳转（成片模式换算到对应段与源时间） */
  useEffect(() => {
    if (manualSeekTime === null) return;
    const media = videoRef.current || audioRef.current;

    if (cutMode) {
      const segments = cutSegments!;
      const targetMs = Math.max(0, Math.min(cutTotal, manualSeekTime * 1000));
      let index = segments.findIndex((seg) => targetMs >= seg.cutIn && targetMs < seg.cutOut);
      if (index < 0) index = targetMs >= cutTotal ? segments.length - 1 : 0;
      const segment = segments[index];
      pendingCutSeekRef.current = targetMs;
      if (index !== segmentIndexRef.current) {
        switchingRef.current = true;
        setSegmentIndex(index);
      } else if (media instanceof HTMLVideoElement && segment) {
        applyCutSeekToVideo(media, targetMs, segment);
      }
      syncCutAudio(targetMs, usePlayerStore.getState().isPlaying);
      setManualSeekTime(null);
      return;
    }

    if (!media) return;
    media.currentTime = manualSeekTime;
    setManualSeekTime(null);
  }, [manualSeekTime, cutMode, cutSegments, cutTotal, setManualSeekTime]);

  /** 同素材相邻段：src 不变时 onLoadedMetadata 不会触发，这里补一次 pending seek */
  useEffect(() => {
    if (!cutMode) return;
    const video = videoRef.current;
    const segment = cutSegments![segmentIndex];
    const pending = pendingCutSeekRef.current;
    if (!video || !segment || pending === null) return;

    const expected = getSafeMediaUrl(segment.filePath) || '';
    if ((video.getAttribute('src') || '') !== expected) return;
    if (video.readyState < 1) return;

    pendingCutSeekRef.current = null;
    applyCutSeekToVideo(video, pending, segment);
    switchingRef.current = false;
    if (usePlayerStore.getState().isPlaying) video.play().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segmentIndex, cutMode, cutSegments, cutSrc]);

  /** 静音同步：主静音关闭全部；「原声」开关只影响素材原声，成片非原声段本就静音 */
  useEffect(() => {
    const media = videoRef.current || audioRef.current;
    if (!media) return;
    media.volume = volume;
    media.muted = muted || originalMuted || (cutMode ? !activeSeg?.keepOriginal : false);
  }, [muted, originalMuted, volume, activePlaySource, cutMode, activeSeg, cutSrc]);

  const mediaUrl = activePlaySource
    ? getSafeMediaUrl(activePlaySource.path || activePlaySource.filePath)
    : null;
  const sourceName = cutMode
    ? (activeSeg?.keepOriginal
        ? t['workbench.monitor.source.cutOriginal']
        : t['workbench.monitor.source.cut']
      )
        .replace('{current}', String(Math.min(segmentIndex + 1, cutSegments!.length)))
        .replace('{total}', String(cutSegments!.length))
    : (activePlaySource as any)?.fileName ||
      (activePlaySource as any)?.name ||
      t['workbench.monitor.source.noSource'];


  const togglePlay = () => {
    if (!activePlaySource && !cutMode) return;
    const st = usePlayerStore.getState();
    if (!st.isPlaying && st.duration > 0 && st.currentTime >= st.duration) st.seek(0);
    st.isPlaying ? st.pause() : st.play();
  };

  /** 空格快捷键播放/暂停（与经典 PlayerControls 同口径；焦点在输入/编辑区时不拦截） */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      if (!cutMode && !usePlayerStore.getState().activePlaySource) return;
      e.preventDefault();
      const st = usePlayerStore.getState();
      if (!st.isPlaying && st.duration > 0 && st.currentTime >= st.duration) st.seek(0);
      if (st.isPlaying) st.pause();
      else st.play();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cutMode]);

  const skipBy = (delta: number) => {
    const st = usePlayerStore.getState();
    st.seek(st.currentTime + delta);
  };

  const zoomBy = (delta: number) => {
    setZoom((z) => Math.max(0.25, Math.min(4, Math.round((z + delta) * 100) / 100)));
  };

  const resetView = () => {
    setFitMode('contain');
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  /** 预设菜单 / Ctrl+滚轮缩放：点击外部或 Esc 关闭菜单 */
  useEffect(() => {
    if (!zoomMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (zoomMenuRef.current?.contains(e.target as Node)) return;
      setZoomMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [zoomMenuOpen]);

  /** 画面区域 Ctrl/⌘ + 滚轮缩放（与剪辑软件一致） */
  useEffect(() => {
    const el = screenRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom((z) => Math.max(0.25, Math.min(4, Math.round((z + (e.deltaY < 0 ? 0.1 : -0.1)) * 100) / 100)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  /** 当前播放源标识：变化时把画面恢复到默认 100% */
  const activeSourceKey = cutMode
    ? 'cut'
    : (activePlaySource as any)?.path || (activePlaySource as any)?.filePath || '';

  /** 切换素材 / 进出成片：回到默认 100%（适应、无放大、无平移），并清掉上一源的尺寸信息 */
  useEffect(() => {
    setFitMode('contain');
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setSourceMeta(null);
    setInfoOpen(false);
  }, [activeSourceKey]);

  /** 信息浮层：点击外部 / Esc 关闭 */
  useEffect(() => {
    if (!infoOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (infoWrapRef.current?.contains(e.target as Node)) return;
      setInfoOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInfoOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [infoOpen]);

  /** 素材信息探测：切源时异步跑一次 ffprobe + stat，不阻塞播放 */
  useEffect(() => {
    const filePath = (activePlaySource as any)?.path || (activePlaySource as any)?.filePath;
    if (cutMode || !filePath) {
      setProbeInfo(null);
      return;
    }
    let cancelled = false;
    API.media.getInfo(filePath)
      .then((info) => { if (!cancelled) setProbeInfo(info); })
      .catch(() => { if (!cancelled) setProbeInfo(null); });
    return () => { cancelled = true; };
  }, [activeSourceKey, cutMode]);

  const asrLines = useStep1Store((s) => s.asrLines);
  /** 屏幕字幕语言与文稿一致：译文优先，缺失回退原文 */
  const subtitleLang = useStep1Store((s) => s.subtitleLang || 'translated');

  /** 屏幕字幕（原型 .f-cap）：原片取 ASR 当前句，成片取当前段文案 */
  const caption = (() => {
    const ms = currentTime * 1000;
    if (cutMode) {
      const seg = cutSegments?.find((s) => ms >= s.cutIn && ms < s.cutOut);
      return seg?.text || '';
    }
    const line = asrLines.find((l) => ms >= l.startMs && ms < l.endMs);
    if (!line) return '';
    const display = subtitleLang === 'translated' ? line.translatedText || line.text : line.text;
    return punctuateAsrText(display || '', line.words);
  })();

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!cutMode && activePlaySource?.type !== 'video') return;
    if ((e.target as HTMLElement).closest('button')) return;
    dragRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
    setDragging(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    setPan({ x: d.panX + (e.clientX - d.x), y: d.panY + (e.clientY - d.y) });
  };
  const endDrag = () => {
    dragRef.current = null;
    setDragging(false);
  };

  const handleFullscreen = () => {
    const node = screenRef.current;
    if (!node) return;
    if (!document.fullscreenElement) node.requestFullscreen?.();
    else document.exitFullscreen?.();
  };

  /** 播放到结尾：收回全局播放态（否则按钮仍显示「暂停」图标），并把播放头停在末尾 */
  const handleMediaEnded = () => {
    const st = usePlayerStore.getState();
    if (cutMode) {
      const segs = cutSegments || [];
      if (segmentIndexRef.current < segs.length - 1) {
        advanceCut();
        return;
      }
      st.setCurrentTime(Math.max(0, cutTotal) / 1000);
    } else {
      const el = videoRef.current;
      if (el && Number.isFinite(el.duration)) st.setCurrentTime(el.duration);
    }
    st.pause();
  };

  const ratioLabel = String(projectRatio || '16:9').replace('/', ':');

  /** 源尺寸：优先 video 元素实测 → 数据库宽高 → ffprobe */
  const sourceDims = (() => {
    if (sourceMeta) return sourceMeta;
    const w = Number((activePlaySource as any)?.width) || Number(probeInfo?.width);
    const h = Number((activePlaySource as any)?.height) || Number(probeInfo?.height);
    return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { width: w, height: h } : null;
  })();
  const sourceRatioLabel = formatSourceRatio(sourceDims);
  /** 帧率：数据库 → ffprobe；23.976 → 23.98fps */
  const fpsRaw = Number((activePlaySource as any)?.fps) || Number(probeInfo?.fps);
  const fpsText = Number.isFinite(fpsRaw) && fpsRaw > 0
    ? `${Number.isInteger(fpsRaw) ? fpsRaw : Number(fpsRaw.toFixed(2))}fps`
    : '';
  const infoDuration = duration || Number((activePlaySource as any)?.duration) || Number(probeInfo?.durationSec) || 0;
  const infoPath = (activePlaySource as any)?.path || (activePlaySource as any)?.filePath || '';
  /** 编码名友好化：h264 → H.264，hevc → H.265 / HEVC */
  const codecText = (() => {
    const codec = String(probeInfo?.codec || '').toLowerCase();
    if (!codec) return '';
    const map: Record<string, string> = {
      h264: 'H.264',
      hevc: 'H.265 / HEVC',
      av1: 'AV1',
      vp9: 'VP9',
      vp8: 'VP8',
      mpeg4: 'MPEG-4',
      prores: 'ProRes',
    };
    return map[codec] || codec.toUpperCase();
  })();
  const bitrateText = probeInfo?.bitrateKbps
    ? `${(probeInfo.bitrateKbps / 1000).toFixed(probeInfo.bitrateKbps >= 10000 ? 1 : 2)} Mbps`
    : '';
  const sizeText = (() => {
    const bytes = Number(probeInfo?.sizeBytes) || 0;
    if (bytes <= 0) return '';
    const gb = bytes / (1024 ** 3);
    return gb >= 1 ? `${gb.toFixed(2)} GB` : `${(bytes / (1024 ** 2)).toFixed(1)} MB`;
  })();
  const audioText =
    Number(probeInfo?.audioChannels) > 0
      ? t['workbench.monitor.source.audioChannels'].replace('{count}', String(probeInfo!.audioChannels))
      : '';

  return (
    <div className="flex flex-col h-full min-h-0 min-w-0">
      {/* 监看头（原型 .p-head，34px）：监看 + 源名 + 适应/缩放 + 原声 */}
      <div className="flex items-center gap-[7px] h-[34px] px-2.5 shrink-0">
        <span className="text-[14px] font-semibold shrink-0">{t['workbench.monitor.title']}</span>
        <span
          className="flex-1 min-w-0 font-mono text-[12px] text-muted-foreground truncate"
          title={sourceName}
        >
          {sourceName}
        </span>
        {/* 右上角：适配模式 + 缩放步进（百分比点开为预设菜单，压缩占用） */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => {
              // 切换模式时回到该模式的标准视图：100% 且居中，保证「填充」一定铺满
              setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'));
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            className={`inline-flex items-center gap-1 h-[22px] px-1.5 rounded-[4px] text-[11px] transition-colors cursor-pointer outline-none ${
              fitMode === 'cover'
                ? 'text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground hover:bg-bg-hover'
            }`}
            title={
              fitMode === 'contain'
                ? t['workbench.monitor.fit.containTitle']
                : t['workbench.monitor.fit.fillTitle']
            }
          >
            <Maximize size={11} className="opacity-70" />
            {fitMode === 'contain'
              ? t['workbench.monitor.fit.contain']
              : t['workbench.monitor.fit.fill']}
          </button>

          <div className="flex items-center h-[22px] rounded-[4px]">
            <button
              onClick={() => zoomBy(-0.1)}
              className="w-5 h-full grid place-items-center rounded-l-[4px] text-muted-foreground hover:text-foreground hover:bg-bg-hover/60 transition-colors cursor-pointer outline-none"
              title={t['workbench.monitor.zoom.outTitle']}
            >
              <Minus size={10} />
            </button>
            <div ref={zoomMenuRef} className="relative h-full">
              <button
                onClick={() => setZoomMenuOpen((o) => !o)}
                className={`h-full w-10 text-center font-mono text-[10px] tabular-nums transition-colors cursor-pointer outline-none ${
                  zoomMenuOpen
                    ? 'text-foreground font-medium'
                    : 'text-muted-foreground hover:text-foreground hover:bg-bg-hover/60'
                }`}
                title={t['workbench.monitor.zoom.presetTitle']}
              >
                {effectivePercent}%
              </button>
              {zoomMenuOpen && (
                <div className="absolute right-0 top-[26px] z-30 w-[132px] py-1 rounded-[4px] border border-border/60 bg-popover shadow-lg">
                  <button
                    onClick={() => {
                      setFitMode('contain');
                      setZoom(1);
                      setPan({ x: 0, y: 0 });
                      setZoomMenuOpen(false);
                    }}
                    className="w-full h-[26px] px-2 flex items-center justify-between text-[11px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none"
                  >
                    <span>{t['workbench.monitor.zoom.fitWindow']}</span>
                    {fitMode === 'contain' && zoom === 1 && (
                      <span className="w-[5px] h-[5px] rounded-[4px] bg-foreground" />
                    )}
                  </button>
                  <button
                    onClick={() => {
                      setFitMode('cover');
                      setZoom(1);
                      setPan({ x: 0, y: 0 });
                      setZoomMenuOpen(false);
                    }}
                    className="w-full h-[26px] px-2 flex items-center justify-between text-[11px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none"
                  >
                    <span>{t['workbench.monitor.zoom.fillWindow']}</span>
                    {fitMode === 'cover' && zoom === 1 && (
                      <span className="w-[5px] h-[5px] rounded-[4px] bg-foreground" />
                    )}
                  </button>
                  <button
                    onClick={() => {
                      setFitMode('contain');
                      setZoom(1);
                      setPan({ x: 0, y: 0 });
                      setZoomMenuOpen(false);
                    }}
                    className="w-full h-[26px] px-2 flex items-center justify-between text-[11px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none"
                  >
                    <span>{t['workbench.monitor.zoom.center']}</span>
                  </button>
                </div>
              )}
            </div>
            <button
              onClick={() => zoomBy(0.1)}
              className="w-5 h-full grid place-items-center rounded-r-[4px] text-muted-foreground hover:text-foreground hover:bg-bg-hover/60 transition-colors cursor-pointer outline-none"
              title={t['workbench.monitor.zoom.inTitle']}
            >
              <Plus size={10} />
            </button>
          </div>
          <button
            onClick={() => setOriginalMuted((m) => !m)}
            aria-pressed={!originalMuted}
            className={`h-[22px] px-1.5 rounded-[4px] text-[11px] transition-colors cursor-pointer outline-none ${
              !originalMuted
                ? 'text-foreground font-medium'
                : 'text-muted-foreground hover:text-foreground hover:bg-bg-hover'
            }`}
            title={t['workbench.monitor.originalTitle']}
          >
            {t['workbench.monitor.original']}
          </button>
        </div>
      </div>

      {/* 监看舞台：显示窗口 = 工程比例（原型 .cv-stage） */}
      <div
        ref={stageRef}
        className="relative flex-1 min-h-0 flex items-center justify-center overflow-hidden"
        style={{
          background:
            'radial-gradient(90% 70% at 50% 0%, color-mix(in srgb, #fff 3%, transparent), transparent 72%), color-mix(in srgb, #000 16%, transparent)',
        }}
      >
        <div
          ref={screenRef}
          className="group relative bg-black overflow-hidden cursor-default"
          style={{ width: display.w, height: display.h }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerLeave={() => { if (dragging) endDrag(); }}
          onDoubleClick={resetView}
        >
          {(cutMode || activePlaySource?.type === 'video') && videoRect && (
            <video
              ref={videoRef}
              preload="auto"
              src={cutMode ? cutSrc || undefined : mediaUrl || undefined}
              className="absolute max-w-none object-cover"
              style={{ width: videoRect.w, height: videoRect.h, left: videoRect.left, top: videoRect.top }}
              controls={false}
              onTimeUpdate={(e) => {
                const el = e.currentTarget;
                if (cutMode) {
                  const seg = cutSegments![segmentIndexRef.current];
                  if (!seg) return;
                  const srcMs = el.currentTime * 1000;
                  // 🚫 播放时跳过排除区间（广告/无关片段）
                  const skipEndMs = usePlayerStore.getState().isPlaying
                    ? findExcludedEndMs(excludedRanges, srcMs)
                    : null;
                  if (skipEndMs !== null) {
                    if (skipEndMs < seg.srcOut) {
                      el.currentTime = skipEndMs / 1000;
                      const cutMs = seg.cutIn + (skipEndMs - seg.srcIn) / seg.rate;
                      setCurrentTime(Math.max(0, Math.min(cutTotal, cutMs)) / 1000);
                    } else {
                      advanceCut();
                    }
                    return;
                  }
                  const cutMs = seg.cutIn + (srcMs - seg.srcIn) / seg.rate;
                  setCurrentTime(Math.max(0, Math.min(cutTotal, cutMs)) / 1000);
                  if (cutMs - lastAudioSyncRef.current > 400) {
                    lastAudioSyncRef.current = cutMs;
                    syncCutAudio(cutMs, !el.paused);
                  }
                  if (srcMs >= seg.srcOut - 40) advanceCut();
                  return;
                }
                // 🚫 原片模式：播放时跳过排除区间（广告/无关片段）
                const srcMs = el.currentTime * 1000;
                const skipEndMs = usePlayerStore.getState().isPlaying
                  ? findExcludedEndMs(excludedRanges, srcMs)
                  : null;
                if (skipEndMs !== null) {
                  el.currentTime = Math.min(skipEndMs / 1000, el.duration || skipEndMs / 1000);
                  setCurrentTime(el.currentTime);
                  return;
                }
                setCurrentTime(el.currentTime);
              }}
              onWaiting={markBuffering}
              onStalled={markBuffering}
              onPlaying={clearBuffering}
              onCanPlay={clearBuffering}
              onEnded={handleMediaEnded}
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                clearBuffering();
                if (el.videoWidth > 0 && el.videoHeight > 0) {                  setSourceAspect(el.videoWidth / el.videoHeight);
                  setSourceMeta({ width: el.videoWidth, height: el.videoHeight });
                }

                if (cutMode) {
                  const seg = cutSegments![segmentIndexRef.current];
                  if (seg) {
                    el.playbackRate = seg.rate;
                    const pending = pendingCutSeekRef.current ?? usePlayerStore.getState().currentTime * 1000;
                    pendingCutSeekRef.current = null;
                    applyCutSeekToVideo(el, pending, seg);
                    switchingRef.current = false;
                    if (usePlayerStore.getState().isPlaying) el.play().catch(() => {});
                  }
                  return;
                }

                setVideoDuration(el.duration);
                usePlayerStore.getState().setDuration(el.duration);
                const t = usePlayerStore.getState().currentTime;
                if (t > 0 && t < el.duration) el.currentTime = t;
              }}
            />
          )}

          {/* 成片混音：配音（普通段） + BGM（循环） */}
          {cutMode && (
            <audio
              ref={ttsRef}
              preload="auto"
              onLoadedMetadata={(e) => {
                const el = e.currentTarget;
                const offset = Number(el.dataset.offset || 0);
                if (Number.isFinite(offset) && offset > 0) el.currentTime = Math.min(offset, el.duration || offset);
                if (usePlayerStore.getState().isPlaying) el.play().catch(() => {});
              }}
            />
          )}
          {cutMode && bgmUrl && <audio ref={bgmRef} src={bgmUrl} preload="auto" loop />}

          {activePlaySource?.type === 'audio' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-muted-foreground p-6">
              <Music size={48} className="opacity-50" strokeWidth={1.2} />
              <span className="text-[12px] max-w-full truncate">{sourceName}</span>
              <audio
                ref={audioRef}
                preload="auto"
                src={mediaUrl || undefined}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                onEnded={() => {
                  const st = usePlayerStore.getState();
                  const el = audioRef.current;
                  if (el && Number.isFinite(el.duration)) st.setCurrentTime(el.duration);
                  st.pause();
                }}
                onLoadedMetadata={(e) => {
                  setVideoDuration(e.currentTarget.duration);
                  usePlayerStore.getState().setDuration(e.currentTarget.duration);
                }}
              />
            </div>
          )}

          {/* 真实缓冲提示：waiting / stalled 时出现，不拦截拖拽与双击 */}
          {buffering && (
            <div className="absolute inset-0 grid place-items-center pointer-events-none z-10">
              <div className="inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-[4px] bg-black/60 text-[11px] text-foreground/90 backdrop-blur-[2px]">
                <Loader2 size={12} className="animate-spin" />
                {t['workbench.monitor.buffering']}
              </div>
            </div>
          )}

          {!cutMode && !activePlaySource && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-muted-foreground p-4">
              <Film size={40} className="opacity-30" strokeWidth={1.2} />
              <span className="text-[12px]">{t['workbench.monitor.empty.title']}</span>
              {onImportClick && (
                <button
                  onClick={onImportClick}
                  className="px-3 h-7 rounded-[4px] bg-accent/10 border border-accent/30 text-accent text-[12px] hover:bg-accent/20 transition-colors cursor-pointer outline-none"
                >
                  {t['workbench.monitor.empty.import']}
                </button>
              )}
            </div>
          )}

          {/* 字幕（原型 .f-cap）：不遮挡画面的角标 / 播放按钮 / 渐隐层全部移除 */}
          {caption && (
            <div className="absolute left-3 right-3 bottom-3 text-center text-[14px] leading-[1.5] text-white drop-shadow-[0_1px_8px_rgba(0,0,0,0.85)] pointer-events-none">
              {caption}
            </div>
          )}
        </div>

        {!cutMode && activePlaySource && onReplaceClick && (
          <button
            onClick={onReplaceClick}
            className="absolute top-4 right-4 z-10 flex items-center gap-1 px-2 h-6 bg-bg-main/80 border border-border/50 rounded text-[11px] text-muted-foreground hover:text-foreground hover:bg-bg-main transition-all cursor-pointer backdrop-blur-sm opacity-0 group-hover:opacity-100 pointer-events-none group-hover:pointer-events-auto"
            title={t['workbench.monitor.replace.title']}
          >
            <RefreshCw size={10} />
            {t['workbench.monitor.replace.action']}
          </button>
        )}
      </div>

      {/* 源信息条（20px）：不遮挡画面，常显分辨率/源画幅/帧率；ⓘ 展开完整信息 */}
      <div
        ref={infoWrapRef}
        className="relative shrink-0 h-[20px] flex items-center gap-2 px-2.5 border-t border-border/30 text-[10px] font-mono text-muted-foreground whitespace-nowrap"
      >
        <div className="flex items-center gap-2 min-w-0 overflow-hidden">
          {cutMode ? (
            <span className="truncate">
              {t['workbench.monitor.info.cut']
                .replace('{ratio}', ratioLabel)
                .replace('{count}', String(cutSegments!.length))}
            </span>
          ) : activePlaySource ? (
            <>
              {sourceDims && <span className="shrink-0">{sourceDims.width}×{sourceDims.height}</span>}
              {sourceRatioLabel && (
                <>
                  <span className="shrink-0 opacity-40">·</span>
                  <span className="shrink-0">
                    {t['workbench.monitor.info.sourceRatio'].replace('{ratio}', sourceRatioLabel)}
                  </span>
                </>
              )}
              {fpsText && (
                <>
                  <span className="shrink-0 opacity-40">·</span>
                  <span className="shrink-0">{fpsText}</span>
                </>
              )}
              {!sourceDims && !fpsText && (
                <span className="truncate">
                  {activePlaySource.type === 'audio'
                    ? t['workbench.monitor.source.audio']
                    : t['workbench.monitor.source.video']}
                </span>
              )}
            </>
          ) : (
            <span className="text-fg-subtle">{t['workbench.monitor.source.noSource']}</span>
          )}
        </div>

        <div className="flex-1" />

        {!cutMode && activePlaySource && (
          <button
            onClick={() => setInfoOpen((o) => !o)}
            className={`shrink-0 grid place-items-center w-[16px] h-[16px] rounded-[4px] transition-colors cursor-pointer outline-none ${
              infoOpen
                ? 'text-foreground'
                : 'text-muted-foreground hover:text-foreground hover:bg-bg-hover'
            }`}
            title={t['workbench.monitor.info.detailTitle']}
          >
            <Info size={10} />
          </button>
        )}

        {infoOpen && !cutMode && activePlaySource && (
          <div className="absolute right-2 bottom-[24px] z-30 w-[248px] rounded-[4px] border border-border/60 bg-popover shadow-lg px-2.5 py-2 text-[11px] font-sans text-muted-foreground">
            {[
              { label: t['workbench.monitor.info.label.file'], value: sourceName },
              {
                label: t['workbench.monitor.info.label.type'],
                value:
                  activePlaySource.type === 'audio'
                    ? t['workbench.monitor.info.type.audio']
                    : t['workbench.monitor.info.type.video'],
              },
              {
                label: t['workbench.monitor.info.label.resolution'],
                value: sourceDims ? `${sourceDims.width}×${sourceDims.height}` : '—',
              },
              { label: t['workbench.monitor.info.label.sourceRatio'], value: sourceRatioLabel || '—' },
              { label: t['workbench.monitor.info.label.fps'], value: fpsText || '—' },
              { label: t['workbench.monitor.info.label.codec'], value: codecText || '—' },
              { label: t['workbench.monitor.info.label.bitrate'], value: bitrateText || '—' },
              { label: t['workbench.monitor.info.label.size'], value: sizeText || '—' },
              { label: t['workbench.monitor.info.label.audio'], value: audioText || '—' },
              {
                label: t['workbench.monitor.info.label.duration'],
                value: infoDuration > 0 ? formatTime(infoDuration) : '—',
              },
              { label: t['workbench.monitor.info.label.frame'], value: ratioLabel },
            ].map((row) => (
              <div key={row.label} className="flex items-start gap-2 leading-[1.6]">
                <span className="w-[52px] shrink-0 text-fg-tertiary">{row.label}</span>
                <span className="min-w-0 flex-1 text-foreground/85 break-all">{row.value}</span>
              </div>
            ))}
            {infoPath && (
              <div className="mt-1 pt-1 border-t border-border/40 text-[10px] text-fg-tertiary break-all leading-[1.5]">
                {infoPath}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 传输条（原型 .transport，34px）：上一句 / 播放 / 时间 / 画幅 / 音量 / 全屏 */}
      <div className="shrink-0 h-[34px] flex items-center gap-0.5 px-2 border-t border-border/40 overflow-x-auto no-scrollbar">
        <button
          onClick={() => skipBy(-3)}
          className="w-6 h-[22px] flex items-center justify-center rounded-[4px] text-muted-foreground hover:text-foreground hover:bg-bg-hover cursor-pointer outline-none"
          title={t['workbench.monitor.transport.prevTitle']}
        >
          <SkipBack size={12} />
        </button>
        <button
          onClick={togglePlay}
          className="w-7 h-[22px] flex items-center justify-center rounded-[4px] text-foreground hover:bg-bg-hover cursor-pointer outline-none"
          title={t['workbench.monitor.transport.playTitle']}
        >
          {isPlaying ? <Pause size={12} fill="currentColor" /> : <Play size={12} fill="currentColor" className="ml-0.5" />}
        </button>
        <button
          onClick={() => skipBy(3)}
          className="w-6 h-[22px] flex items-center justify-center rounded-[4px] text-muted-foreground hover:text-foreground hover:bg-bg-hover cursor-pointer outline-none"
          title={t['workbench.monitor.transport.nextTitle']}
        >
          <SkipForward size={12} />
        </button>
        <span
          className="ml-[7px] font-mono text-[11px] tabular-nums text-muted-foreground whitespace-nowrap"
          title={t['workbench.monitor.transport.timecodeTitle']
            .replace('{current}', formatTimecode(currentTime, fpsRaw > 0 ? fpsRaw : 30))
            .replace('{duration}', formatTimecode(duration, fpsRaw > 0 ? fpsRaw : 30))}
        >
          <b className="text-foreground font-medium">{formatTime(currentTime)}</b> / {formatTime(duration)}
        </span>

        <div className="flex-1" />

        <span className="w-px h-[12px] bg-border/50 mx-1 shrink-0" />

        <div className="flex items-center gap-[1px] mr-1"> 

          {RATIO_OPTIONS.map((opt) => {
            const active = ratioLabel === opt;
            return (
              <button
                key={opt}
                onClick={() => setProjectRatio(opt)}
                className={`h-[22px] min-w-7 px-[5px] rounded font-mono text-[11px] transition-colors cursor-pointer outline-none ${
                  active
                    ? 'text-foreground font-medium'
                    : 'text-muted-foreground hover:text-foreground hover:bg-bg-hover/60'
                }`}
                title={t['workbench.monitor.transport.ratioTitle'].replace('{ratio}', opt)}
              >
                {opt}
              </button>
            );
          })}
        </div>

        <span className="w-px h-[12px] bg-border/50 mx-1 shrink-0" />

        {/* 音量：平时只占图标位；悬停在上方弹出竖向音量条，滚轮上下调节 */}
        <button
          ref={volBtnRef}
          onClick={() => setMuted((m) => !m)}
          onMouseEnter={openVolume}
          onMouseLeave={scheduleCloseVolume}
          onWheel={(e) => {
            e.stopPropagation();
            adjustVolumeBy(e.deltaY > 0 ? -1 : 1);
          }}
          className="w-6 h-[22px] flex items-center justify-center rounded-[4px] text-muted-foreground hover:text-foreground hover:bg-bg-hover cursor-pointer outline-none"
          title={t['workbench.monitor.transport.volumeTitle'].replace('{percent}', String(volumePct))}
        >
          {muted || volume === 0 ? (
            <VolumeX size={13} />
          ) : volume < 0.5 ? (
            <Volume1 size={13} />
          ) : (
            <Volume2 size={13} />
          )}
        </button>
        {volOpen &&
          createPortal(
            <div
              ref={volPopRef}
              className="fixed z-[1000] -translate-x-1/2 flex flex-col items-center justify-between w-[34px] h-[110px] px-1 py-1.5 rounded-[4px] border border-border/60 bg-popover shadow-xl"
              style={{
                left: Math.min(window.innerWidth - 24, Math.max(24, volAnchor.x)),
                top: Math.max(8, volAnchor.y - 108),
              }}
              onMouseEnter={openVolume}
              onMouseLeave={scheduleCloseVolume}
              onWheel={(e) => {
                e.stopPropagation();
                adjustVolumeBy(e.deltaY > 0 ? -1 : 1);
              }}
            >
              <span className="text-[10px] font-mono tabular-nums text-muted-foreground">{volumePct}%</span>
              <div
                ref={volTrackRef}
                className="relative w-[14px] h-[78px] flex items-center justify-center cursor-pointer touch-none"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId);
                  } catch {
                    /* noop */
                  }
                  setVolumeByClientY(e.clientY);
                }}
                onPointerMove={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) setVolumeByClientY(e.clientY);
                }}
                onPointerUp={(e) => {
                  try {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  } catch {
                    /* noop */
                  }
                }}
                role="slider"
                aria-label={t['workbench.monitor.transport.volumeAria']}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={volumePct}
              >
                <span
                  className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-[3px] rounded-[4px]"
                  style={{ background: 'color-mix(in srgb, var(--foreground) 12%, transparent)' }}
                />
                <span
                  className="absolute bottom-0 left-1/2 -translate-x-1/2 w-[3px] rounded-[4px]"
                  style={{
                    height: `${volumePct}%`,
                    background: 'color-mix(in srgb, var(--foreground) 72%, transparent)',
                  }}
                />
                <span
                  className="absolute left-1/2 w-[9px] h-[9px] rounded-[4px] bg-foreground shadow"
                  style={{ bottom: `calc(${volumePct}% - 4.5px)`, transform: 'translateX(-50%)' }}
                />
              </div>
            </div>,
            document.body,
          )}
        <button
          onClick={handleFullscreen}
          className="w-6 h-[22px] flex items-center justify-center rounded-[4px] text-muted-foreground hover:text-foreground hover:bg-bg-hover cursor-pointer outline-none"
          title={t['workbench.monitor.transport.fullscreenTitle']}
        >
          <Maximize size={12} />
        </button>
      </div>
    </div>
  );
};

export default WorkbenchMonitor;
