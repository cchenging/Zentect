// Module: editor/workbench/frontend/components/AsrRoom
// 原声页：步骤1 ASR 识别文案的连续文稿 + 原视频监看。
//   · 文稿按 ~260 字聚合成连续段落，段落内每条 ASR 仍是行内可编辑 span（保留行级时间）；
//   · 首段开头内联源视频首帧缩略图（34×19），不单独占行；
//   · 时间线播放头进入某条 ASR 时高亮该行；
//   · 行内右键可「插入视频」，记录锚点并在字符位内联 34×19 缩略图（本期不影响匹配/导出）。

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Languages, Loader2, Plus, Play, UndoDot, Trash2 } from 'lucide-react';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { formatTime } from '@modules/editor/preview';
import { API } from '@renderer/api';
import { markArtifactsStale } from '@modules/editor/shell/utils/pipelineArtifactState';
import type { AsrLine } from '../../../../../shared/types/entities/editor';
import { DocView, type DocBlock, type DocLine } from './DocView';
import { WorkbenchMonitor } from './WorkbenchMonitor';
import { RoomLayout } from './RoomLayout';
import { useWorkbenchAnchorStore } from '../stores/useWorkbenchAnchorStore';
import { buildPunctuatedAsr, type AsrWordRange } from '../utils/textPunctuation';
import { useI18n } from '@renderer/store/useI18n';

export interface AsrRoomProps {
  onImportClick: () => void;
  onReplaceClick: () => void;
}

interface AsrLineRef {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  /** 校对状态：通知中心的「台词待校对」按此计数，右键可切换 */
  proofState?: 'pending' | 'confirmed';
  /** 用户标记为歌词：下游文案/配音/匹配参考排除 */
  isLyric?: boolean;
  /** 音频门控判定为疑似歌词（音乐段落，仅展示提示，不改数据） */
  isSuspected?: boolean;
  /** 词级字符区间：用于播放时的单字/词级高亮 */
  wordRanges: AsrWordRange[];
}

interface ContextMenuState {
  lineId: string;
  charIndex: number;
  x: number;
  y: number;
}

/** 每个文稿段落最多容纳的字符数：控制在 2~3 句，避免整篇挤成一大块 */
const GROUP_CHARS = 120;

/** 台词时间码：毫秒 → HH:MM:SS:FF（与经典步骤1 同口径，帧号按素材真实 fps 计算） */
const formatAsrTimecode = (ms: number, fps: number): string => {
  if (!ms || ms <= 0) return '00:00:00:00';
  const sec = ms / 1000;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const f = Math.floor((sec % 1) * fps);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(s)}:${p(f)}`;
};

export const AsrRoom: React.FC<AsrRoomProps> = ({ onImportClick, onReplaceClick }) => {
  const { t } = useI18n();
  const asrLines = useStep1Store((s) => s.asrLines);
  const updateAsrLine = useStep1Store((s) => s.updateAsrLine);
  const updateAsrLineTranslation = useStep1Store((s) => s.updateAsrLineTranslation);
  const subtitleLang = useStep1Store((s) => s.subtitleLang || 'translated');
  const setSubtitleLang = useStep1Store((s) => s.setSubtitleLang);
  const setAsrLineProof = useStep1Store((s) => s.setAsrLineProof);
  const setAsrLines = useStep1Store((s) => s.setAsrLines);
  const removeAsrLine = useStep1Store((s) => s.removeAsrLine);
  const shots = useProjectStore((s) => s.shots);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const extractedData = useProjectStore((s) => s.extractedData);
  const currentTime = usePlayerStore((s) => s.currentTime);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const activePlaySource = usePlayerStore((s) => s.activePlaySource);

  /** 语音识别子任务进度：注意 whisper 从步骤1 开始就被标 running，
   *  必须等前序子任务（抽帧/分离）完成或首个 whisper 进度事件到达，才算真的在转写 */
  const whisperStatus = usePipelineStore((s) => s.subStepStatuses.whisper);
  const whisperProgress = usePipelineStore((s) => s.subStepProgresses.whisper || 0);
  const framesStatus = usePipelineStore((s) => s.subStepStatuses.frames);
  const audioStatus = usePipelineStore((s) => s.subStepStatuses.audio);
  const whisperActive =
    whisperStatus === 'running' &&
    (whisperProgress > 0 || (framesStatus === 'completed' && audioStatus === 'completed'));
  const transcribing = whisperActive && whisperProgress < 100;
  const asrFinishing = whisperActive && whisperProgress >= 100;

  /**
   * 播放时钟补间：timeupdate 约 4Hz，直接用它切字会有 250ms 台阶。
   * 以每次 currentTime 更新为基准，间隔 80ms 用 performance.now 外推，
   * 得到约 12Hz 的平滑展示时间；暂停时直接使用真实 currentTime。
   */
  const [playTime, setPlayTime] = useState(currentTime);
  const clockRef = useRef({ t: currentTime, at: 0 });
  useEffect(() => {
    clockRef.current = { t: currentTime, at: performance.now() };
    setPlayTime(currentTime);
  }, [currentTime]);
  useEffect(() => {
    if (!isPlaying) return;
    const timer = setInterval(() => {
      const { t, at } = clockRef.current;
      // 外推封顶 0.45s：视频卡顿/缓冲时 timeupdate 会停，不能让台词自己往前跑
      setPlayTime(t + Math.min((performance.now() - at) / 1000, 0.45));
    }, 80);
    return () => clearInterval(timer);
  }, [isPlaying]);
  const displayTime = isPlaying ? playTime : currentTime;

  const anchors = useWorkbenchAnchorStore((s) => s.anchors);
  const addAnchor = useWorkbenchAnchorStore((s) => s.addAnchor);

  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  /** 🎵 疑似歌词提示与隐藏开关（仅影响文稿展示，不改数据/下游） */
  const suspectedMusicCount = useMemo(() => asrLines.filter((l) => l.suspectedMusic).length, [asrLines]);
  const [hideSuspectedMusic, setHideSuspectedMusic] = useState(false);

  /** 从头播放时让文稿滚回开头：记录播放状态从暂停 → 播放，且播放头在起点附近 */
  const [scrollResetKey, setScrollResetKey] = useState(0);
  const prevPlayingRef = useRef(isPlaying);
  useEffect(() => {
    if (!prevPlayingRef.current && isPlaying && usePlayerStore.getState().currentTime < 0.3) {
      setScrollResetKey((k) => k + 1);
    }
    prevPlayingRef.current = isPlaying;
  }, [isPlaying]);

  /**
   * 文稿开头首帧缩略图：优先源视频自身封面，再退到步骤2 首镜头抽帧 / 步骤1 抽帧列表。
   * （extractedData 在 useProjectStore，之前误读 UI store 导致缩略图始终为空）
   */
  const firstVideo = mediaItems.find((item) => item.type === 'video');
  /** 帧率：优先取视频素材真实 fps（ffprobe），缺失或非法回退 30fps（与经典步骤1 一致） */
  const asrFps = (() => {
    const fps = (firstVideo as any)?.fps;
    return typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : 30;
  })();
  const firstFrame =
    firstVideo?.thumbnail ||
    firstVideo?.coverPath ||
    shots[0]?.coverPath ||
    shots[0]?.imagePath ||
    extractedData?.framePaths?.[0];

  const lines = useMemo<AsrLineRef[]>(
    () =>
      asrLines.map((line, index) => {
        /** 译文优先显示：原文仍在 line.text，切回「原文」立即可见 */
        const showTranslated = subtitleLang === 'translated' && !!line.translatedText;
        const displayText = showTranslated ? line.translatedText! : line.text || '';
        /** 译文与词级时间戳不对应，交给整句时长均分兜底高亮 */
        const built = buildPunctuatedAsr(displayText, showTranslated ? undefined : line.words);
        return {
          id: line.id || `asr_${index}`,
          text: built.text,
          startMs: line.startMs || 0,
          endMs: line.endMs || line.startMs || 0,
          proofState: line.proofState,
          isLyric: line.isLyric,
          isSuspected: line.suspectedMusic,
          wordRanges: built.wordRanges,
        };
      }),
    [asrLines, subtitleLang],
  );

  const idToIndex = useMemo(() => {
    const map = new Map<string, number>();
    lines.forEach((line, index) => map.set(line.id, index));
    return map;
  }, [lines]);

  const charCount = useMemo(() => lines.reduce((sum, line) => sum + line.text.length, 0), [lines]);

  const anchorsByLine = useMemo(() => {
    const map = new Map<string, typeof anchors>();
    for (const anchor of anchors) {
      const list = map.get(anchor.lineId) || [];
      list.push(anchor);
      map.set(anchor.lineId, list);
    }
    return map;
  }, [anchors]);

  /** 当前行：取「已经开始的最后一句」——句间静音期仍保持上一句选中，直到下一句开始 */
  const focusLineId = useMemo(() => {
    const t = displayTime * 1000;
    let hit: AsrLineRef | null = null;
    for (const line of lines) {
      if (line.startMs <= t && (!hit || line.startMs >= hit.startMs)) hit = line;
    }
    return hit ? hit.id : null;
  }, [lines, displayTime]);

  /**
   * 单字级高亮：
   * - 有词级时间戳时，按词内「时长 / 字数」线性插值到当前单字；
   * - 无词级时间戳（老工程 / 改过文案导致词表失效）时，按整句时长在字符上均匀插值兜底。
   * 已过本行末尾或未开始朗读时返回 null（保留整句高亮）。
   */
  const activeCharRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!focusLineId) return null;
    const line = lines.find((l) => l.id === focusLineId);
    if (!line || line.text.length === 0) return null;
    const t = displayTime * 1000;
    if (t > line.endMs) return null;

    if (line.wordRanges.length > 0) {
      let word: AsrWordRange | null = null;
      for (const range of line.wordRanges) {
        if (range.startMs <= t) word = range;
        else break;
      }
      if (!word) return null;
      const span = Math.max(1, word.endMs - word.startMs);
      const ratio = Math.min(1, Math.max(0, (t - word.startMs) / span));
      const chars = word.end - word.start;
      if (chars <= 0) return null;
      const offset = Math.min(chars - 1, Math.floor(ratio * chars));
      return { start: word.start + offset, end: word.start + offset + 1 };
    }

    // 兜底：整句时长按字符数均匀分配
    const span = line.endMs - line.startMs;
    if (span <= 0 || t < line.startMs) return null;
    const ratio = Math.min(1, Math.max(0, (t - line.startMs) / span));
    const offset = Math.min(line.text.length - 1, Math.floor(ratio * line.text.length));
    return { start: offset, end: offset + 1 };
  }, [focusLineId, lines, displayTime]);

  /** 播放头跳到指定台词行起点（行尾悬浮「跳转」/ 点击行 / 右键菜单共用） */
  const seekToLine = (lineId: string) => {
    const line = lines.find((l) => l.id === lineId);
    if (!line) return;
    const seconds = Math.max(0, line.startMs / 1000);
    const st = usePlayerStore.getState();
    if (st.duration > 0) st.seek(seconds);
    else st.setCurrentTime(seconds);
  };
  /** 删除指定台词行（行尾悬浮「删除」/ 右键菜单共用） */
  const deleteLine = (lineId: string) => {
    const index = idToIndex.get(lineId);
    if (index === undefined) return;
    useProjectStore.getState().saveSnapshot();
    removeAsrLine(index);
    persistAsr(true);
  };
  /** 还原为原始识别文本（行尾悬浮「还原」/ 右键菜单共用） */
  const restoreOriginalLine = (lineId: string) => {
    const index = idToIndex.get(lineId);
    if (index === undefined) return;
    const line = useStep1Store.getState().asrLines[index];
    if (!line || line.originalText === undefined) return;
    useProjectStore.getState().saveSnapshot();
    updateAsrLine(index, line.originalText);
    persistAsr();
  };

  const blocks = useMemo<DocBlock[]>(() => {
    const result: DocBlock[] = [];
    let current: DocBlock | null = null;
    let chars = 0;

    lines.forEach((line) => {
      if (hideSuspectedMusic && line.isSuspected) return;
      const text = line.text.trim();
      if (!current || chars >= GROUP_CHARS) {
        current = { id: `asr_block_${result.length}`, lines: [], addable: true };
        result.push(current);
        chars = 0;
      }
      const lineAnchors = anchorsByLine.get(line.id);
      const rawLine = useStep1Store.getState().asrLines[idToIndex.get(line.id) ?? -1];
      const isModified = rawLine?.originalText !== undefined && rawLine.text !== rawLine.originalText;
      /** 行尾悬浮快捷操作：跳转 / 还原（仅已修改）/ 删除（经典步骤1 ASR 行操作对齐） */
      const actions: NonNullable<DocLine['actions']> = [
        {
          icon: <Play size={11} />,
          title: t['workbench.asr.action.jumpTitle'],
          onClick: () => seekToLine(line.id),
        },
      ];
      if (isModified) {
        actions.push({
          icon: <UndoDot size={11} />,
          title: t['workbench.asr.action.restoreTitle'],
          onClick: () => restoreOriginalLine(line.id),
        });
      }
      actions.push({
        icon: <Trash2 size={11} />,
        title: t['workbench.asr.action.deleteTitle'],
        danger: true,
        onClick: () => deleteLine(line.id),
      });
      const docLine: DocLine = {
        id: line.id,
        text: line.text,
        editable: true,
        className: line.isLyric
          ? 'text-fg-tertiary'
          : line.isSuspected
            ? 'text-amber-200/80'
            : 'text-foreground/[0.9]',
        leadingBadge: line.isLyric
          ? '♪'
          : line.isSuspected
            ? '♫'
            : isModified
              ? '✎'
              : line.proofState === 'confirmed'
                ? '✓'
                : undefined,
        actions,
        timeLabel: formatAsrTimecode(line.startMs || 0, asrFps),
        anchors: lineAnchors?.map((anchor) => ({
          id: anchor.id,
          charIndex: anchor.charIndex,
          thumb: anchor.thumb,
          label: t['workbench.asr.anchorTemplate']
            .replace('{label}', anchor.label || t['workbench.asr.anchorLabel'])
            .replace('{time}', formatTime(anchor.srcMs / 1000)),
          onClick: () => {
            const st = usePlayerStore.getState();
            const seconds = anchor.srcMs / 1000;
            if (st.duration > 0) st.seek(seconds);
            else st.setCurrentTime(seconds);
          },
        })),
      };
      current.lines.push(docLine);
      chars += text.length;
    });

    if (result[0] && firstFrame) result[0].thumb = firstFrame;
    return result;
  }, [lines, anchorsByLine, firstFrame, hideSuspectedMusic, asrFps, t]);

  /**
   * ASR 台词是步骤 3/4/5 的输入：改 / 删 / 加后写回 metadata，避免重启被旧识别结果覆盖。
   * 后端对空数组默认不覆盖（防止 ASR 失败把已有结果清空）；
   * 用户显式删光所有台词时传 clearAsrLines 标志，允许真正清空。
   */
  const persistAsr = (allowEmpty = false, staleDownstream = true) => {
    const pid = useProjectStore.getState().projectId;
    const next = useStep1Store.getState().asrLines;
    if (pid && (next.length > 0 || allowEmpty)) {
      const payload = next.length > 0
        ? { asrLines: next }
        : { asrLines: [], clearAsrLines: true };
      void API.project.saveData(pid, payload).catch((e) => {
        console.warn('[AsrRoom] 台词订正落库失败:', e);
      });
    }
    // 🎫 台词变更属于步骤 3/4/5 的输入变更 → 标记下游过期（纯译文改动不影响管线输入，跳过）
    if (staleDownstream) void markArtifactsStale(['3', '4', '5']);
  };

  /** 新增行后聚焦，并把光标落到行尾，用户可直接输入 */
  const focusLine = (id: string) => {
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-line-id="${id}"]`) as HTMLElement | null;
      if (!el) return;
      // 整篇文稿共用同一个 editing host，先聚焦宿主再落光标
      const host = el.closest('[contenteditable="true"]') as HTMLElement | null;
      host?.focus();
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    });
  };

  /** 在指定时间插入一条空台词（自动避开已有行的时间区间，默认占 2 秒） */
  const insertLineAt = (hintMs: number) => {
    const all = useStep1Store.getState().asrLines;
    const sorted = [...all].sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    let startMs = Math.max(0, Math.round(hintMs));
    for (const l of sorted) {
      const s = l.startMs || 0;
      const e = l.endMs || s;
      if (startMs >= s && startMs < e) {
        startMs = e;
        break;
      }
    }
    const next = sorted.find((l) => (l.startMs || 0) > startMs);
    const endMs = next
      ? Math.max(startMs + 300, Math.min(next.startMs, startMs + 3000))
      : startMs + 2000;
    const id = `asr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const newLine: AsrLine = {
      id,
      text: '',
      start: '',
      end: '',
      startMs,
      endMs,
      editing: false,
    };
    useProjectStore.getState().saveSnapshot();
    setAsrLines([...all, newLine].sort((a, b) => (a.startMs || 0) - (b.startMs || 0)));
    persistAsr();
    focusLine(id);
  };

  /** 改字：回写 ASR 台词 → 时间线字幕自动同源刷新
   *  译文视图下改的是译文（原文保留），原文视图下改原文（旧译文自动失效） */
  const handleCommit = (lineId: string, text: string) => {
    const index = idToIndex.get(lineId);
    if (index === undefined) return;
    useProjectStore.getState().saveSnapshot();
    const line = useStep1Store.getState().asrLines[index];
    if (subtitleLang === 'translated' && line?.translatedText) {
      updateAsrLineTranslation(index, text);
      /** 只改译文不影响管线输入，不触发下游过期 */
      persistAsr(false, false);
      return;
    }
    updateAsrLine(index, text);
    persistAsr();
  };

  /** 台词批量翻译：按批调用 LLM（translate 任务模型），逐批回填并推进度 */
  const [translating, setTranslating] = useState(false);
  const [translateProgress, setTranslateProgress] = useState(0);
  const hasTranslated = asrLines.some((line) => !!line.translatedText);
  const translateAll = async () => {
    const all = useStep1Store.getState().asrLines;
    const targets = all
      .map((line, index) => ({ index, text: (line.text || '').trim(), done: !!line.translatedText }))
      .filter((item) => item.text && !item.done);
    if (targets.length === 0) {
      setSubtitleLang('translated');
      return;
    }
    setTranslating(true);
    setTranslateProgress(0);
    const merged = [...all];
    const BATCH = 24;
    try {
      for (let k = 0; k < targets.length; k += BATCH) {
        const slice = targets.slice(k, k + BATCH);
        const res = await API.ai.translateBatch({
          texts: slice.map((item) => item.text),
          target: '简体中文',
        });
        const arr = res?.translations || [];
        slice.forEach((item, j) => {
          if (arr[j]) merged[item.index] = { ...merged[item.index], translatedText: arr[j] };
        });
        setAsrLines([...merged]);
        setTranslateProgress(Math.round(((k + slice.length) / targets.length) * 100));
      }
      setSubtitleLang('translated');
      /** 仅译文落盘：管线仍读原文，不标记 3/4/5 过期，避免导出被误拦 */
      persistAsr(false, false);
    } catch (err: any) {
      console.error('[AsrRoom] 台词翻译失败:', err);
    } finally {
      setTranslating(false);
    }
  };

  /** 删行：误识别/杂音条目；删光时允许真正清空落库 */
  const handleDelete = (lineId: string) => deleteLine(lineId);

  /** 加行：块内接着末尾补，或从当前播放头位置补 */
  const handleAdd = (blockId?: string | null) => {
    if (blockId) {
      const block = blocks.find((b) => b.id === blockId);
      const lastId = block?.lines[block.lines.length - 1]?.id;
      const last = lastId ? lines.find((l) => l.id === lastId) : undefined;
      insertLineAt(last ? last.endMs + 120 : usePlayerStore.getState().currentTime * 1000);
      return;
    }
    insertLineAt(usePlayerStore.getState().currentTime * 1000);
  };

  /** 点击台词行 → 播放头跳到该行起点（时间线 / 监看同步） */
  const handleLineClick = (lineId: string) => seekToLine(lineId);

  /** 右键：记录行内字符位，弹出插入菜单 */
  const handleLineContextMenu = useCallback((lineId: string, e: React.MouseEvent) => {
    e.preventDefault();
    const target = e.currentTarget as HTMLElement;

    let charIndex = target.textContent?.length || 0;
    const doc = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    const range = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (range && target.contains(range.startContainer)) {
      const pre = document.createRange();
      pre.selectNodeContents(target);
      pre.setEnd(range.startContainer, range.startOffset);
      charIndex = pre.toString().length;
    }

    setMenu({ lineId, charIndex, x: e.clientX, y: e.clientY });
  }, []);

  const handleInsertAnchor = () => {
    if (!menu) return;
    const line = lines.find((item) => item.id === menu.lineId);
    const mediaId =
      (activePlaySource as { id?: string } | null)?.id || (mediaItems[0] as { id?: string } | undefined)?.id;

    addAnchor({
      lineId: menu.lineId,
      charIndex: menu.charIndex,
      mediaId,
      srcMs: line?.startMs ?? Math.round(currentTime * 1000),
      thumb: firstFrame,
      label: t['workbench.asr.insertVideoLabel'],
    });
    setMenu(null);
  };

  const handleLocate = () => {
    if (!menu) return;
    handleLineClick(menu.lineId);
    setMenu(null);
  };

  /** 右键切换校对状态：通知中心的「台词待校对」随之减少/增加 */
  const handleToggleProof = () => {
    if (!menu) return;
    const index = idToIndex.get(menu.lineId);
    if (index === undefined) return;
    const confirmed = lines.find((item) => item.id === menu.lineId)?.proofState === 'confirmed';
    setAsrLineProof(index, confirmed ? 'pending' : 'confirmed');
    /** 校对标记属于人工编辑结果，必须写回 metadata，否则重开项目丢失（不影响下游产物） */
    persistAsr(false, false);
    setMenu(null);
  };

  /** 标记 / 取消标记歌词：不参与步骤3 文案、步骤4 配音与步骤5 匹配参考 */
  const handleToggleLyric = () => {
    if (!menu) return;
    const index = idToIndex.get(menu.lineId);
    if (index === undefined) return;
    const all = useStep1Store.getState().asrLines;
    const next = all.map((line, i) => (i === index ? { ...line, isLyric: !line.isLyric } : line));
    useProjectStore.getState().saveSnapshot();
    setAsrLines(next);
    persistAsr();
    setMenu(null);
  };

  /** 还原为原始识别文本（人工改字后回退，与经典步骤1 的「还原」同口径） */
  const handleRestoreOriginal = () => {
    if (!menu) return;
    restoreOriginalLine(menu.lineId);
    setMenu(null);
  };

  return (
    <>
      <RoomLayout
      initialMonitorRatio={0.5}
      docHead={
        <div className="h-[34px] shrink-0 flex items-center gap-2 px-2.5">
          <span className="font-mono text-[12px] text-muted-foreground truncate">
            {t['workbench.asr.head.approxChars'].replace('{chars}', String(charCount))}
          </span>
          {transcribing && (
            <>
              <span className="shrink-0 font-mono text-[11px] text-fg-secondary">
                {t['workbench.asr.head.transcribing'].replace('{pct}', String(Math.round(whisperProgress)))}
              </span>
              <span className="shrink-0 w-[72px] h-[3px] rounded-full bg-white/[0.10] overflow-hidden">
                <i
                  className="block h-full rounded-full bg-foreground/70"
                  style={{ width: `${whisperProgress}%`, transition: 'width 240ms linear' }}
                />
              </span>
            </>
          )}
          {asrFinishing && (
            <span className="shrink-0 text-[11px] text-fg-secondary">
              {t['workbench.asr.head.finishing']}
            </span>
          )}
          {(() => {
            /** 已人工修订句数（与经典步骤1 ASR 列表「已修改」标记同口径） */
            const modifiedCount = asrLines.filter(
              (l) => l.originalText !== undefined && l.text !== l.originalText,
            ).length;
            const confirmedCount = asrLines.filter((l) => l.proofState === 'confirmed').length;
            if (modifiedCount === 0 && confirmedCount === 0) return null;
            return (
              <>
                {modifiedCount > 0 && (
                  <span
                    className="shrink-0 text-[11px] text-rose-300/90"
                    title={t['workbench.asr.head.modifiedTitle']}
                  >
                    {t['workbench.asr.head.modifiedCount'].replace('{count}', String(modifiedCount))}
                  </span>
                )}
                {confirmedCount > 0 && (
                  <span
                    className="shrink-0 text-[11px] text-emerald-300/90"
                    title={t['workbench.asr.head.confirmedTitle']}
                  >
                    {t['workbench.asr.head.confirmedCount'].replace('{count}', String(confirmedCount))}
                  </span>
                )}
              </>
            );
          })()}
          {!transcribing && suspectedMusicCount > 0 && (
            <button
              onClick={() => setHideSuspectedMusic((v) => !v)}
              title={t['workbench.asr.head.suspectedTitle'].replace('{count}', String(suspectedMusicCount))}
              className="shrink-0 h-6 px-2 rounded-[4px] border border-amber-500/30 bg-amber-500/[0.08] text-[11px] text-amber-200/90 hover:bg-amber-500/[0.16] transition-colors cursor-pointer outline-none"
            >
              {t['workbench.asr.head.suspectedToggle']
                .replace('{count}', String(suspectedMusicCount))
                .replace(
                  '{action}',
                  hideSuspectedMusic ? t['workbench.asr.head.show'] : t['workbench.asr.head.hide'],
                )}
            </button>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {!transcribing && asrLines.length > 0 && (
              <>
                {hasTranslated && (
                  <span className="inline-flex h-6 rounded-[4px] border border-white/[0.12] overflow-hidden">
                    <button
                      onClick={() => setSubtitleLang('source')}
                      className={`px-2 text-[11px] transition-colors cursor-pointer ${
                        subtitleLang === 'source'
                          ? 'bg-white/[0.10] text-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                      title={t['workbench.asr.head.sourceTitle']}
                    >
                      {t['workbench.asr.head.source']}
                    </button>
                    <button
                      onClick={() => setSubtitleLang('translated')}
                      className={`px-2 text-[11px] transition-colors cursor-pointer ${
                        subtitleLang === 'translated'
                          ? 'bg-white/[0.10] text-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                      title={t['workbench.asr.head.translatedTitle']}
                    >
                      {t['workbench.asr.head.translated']}
                    </button>
                  </span>
                )}
                <button
                  onClick={() => void translateAll()}
                  disabled={translating}
                  className="inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border border-white/[0.12] text-[11px] text-muted-foreground hover:text-foreground hover:bg-white/[0.08] transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-default"
                  title={t['workbench.asr.head.translateTitle']}
                >
                  {translating ? (
                    <Loader2 size={11} className="animate-spin" />
                  ) : (
                    <Languages size={11} />
                  )}
                  {translating
                    ? t['workbench.asr.head.translating'].replace('{pct}', String(translateProgress))
                    : hasTranslated
                      ? t['workbench.asr.head.retranslate']
                      : t['workbench.asr.head.translate']}
                </button>
              </>
            )}
            <button
              onClick={() => handleAdd(null)}
              className="inline-flex items-center gap-1 h-6 px-2 rounded-[4px] border border-white/[0.12] text-[11px] text-muted-foreground hover:text-foreground hover:bg-white/[0.08] transition-colors cursor-pointer"
              title={t['workbench.asr.head.addTitle']}
            >
              <Plus size={11} />
              {t['workbench.asr.head.add']}
            </button>
          </div>
        </div>
      }
      doc={
        <DocView
          blocks={blocks}
          header={{
            thumb: firstFrame,
            title: t['workbench.asr.doc.title'],
            meta: t['workbench.asr.doc.meta'],
            badge: t['workbench.asr.doc.badge'],
          }}
          emptyText={
            transcribing
              ? t['workbench.asr.doc.emptyTranscribing'].replace(
                  '{pct}',
                  String(Math.round(whisperProgress)),
                )
              : asrFinishing
                ? t['workbench.asr.doc.emptyFinishing']
                : t['workbench.asr.doc.empty']
          }
          onCommit={handleCommit}
          onLineContextMenu={handleLineContextMenu}
          onLineClick={handleLineClick}
          onLineAdd={handleAdd}
          onLineDiscard={handleDelete}
          highlightId={focusLineId}
          activeRange={activeCharRange}
          scrollResetKey={scrollResetKey}
          onInteract={() => usePlayerStore.getState().pause()}
        />
      }
      monitor={<WorkbenchMonitor onImportClick={onImportClick} onReplaceClick={onReplaceClick} />}
      />
      {menu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div
            className="fixed z-50 min-w-[178px] p-[5px] rounded-[9px] border border-white/[0.12] bg-[color-mix(in_srgb,var(--bg-tertiary)_96%,transparent)] shadow-[0_16px_38px_rgba(0,0,0,0.42)] text-[12px] backdrop-blur-[16px]"
            style={{ left: Math.min(menu.x, window.innerWidth - 150), top: Math.min(menu.y, window.innerHeight - 170) }}
            onContextMenu={(e) => e.preventDefault()}
          >
            {(() => {
              const cur = lines.find((item) => item.id === menu.lineId) as any;
              if (!cur?.isSuspected) return null;
              return (
                <div
                  className="px-2 pb-1.5 mb-1 text-[10px] leading-[1.5] text-amber-200/85 border-b border-white/[0.06]"
                  title={t['workbench.asr.menu.suspectedTitle']}
                >
                  {t['workbench.asr.menu.suspectedDesc'].replace('{share}', String(cur.musicShare ?? '-'))}
                </div>
              );
            })()}
            <button
              className="block w-full text-left px-2 h-7 rounded-md hover:bg-white/[0.08] cursor-pointer"
              onClick={handleInsertAnchor}
            >
              {t['workbench.asr.menu.insertVideo']}
            </button>
            <button
              className="block w-full text-left px-2 h-7 rounded-md hover:bg-white/[0.08] cursor-pointer"
              onClick={handleToggleProof}
            >
              {lines.find((item) => item.id === menu.lineId)?.proofState === 'confirmed'
                ? t['workbench.asr.menu.unmarkProof']
                : t['workbench.asr.menu.markProof']}
            </button>
            <button
              className="block w-full text-left px-2 h-7 rounded-md hover:bg-white/[0.08] cursor-pointer"
              onClick={handleToggleLyric}
            >
              {lines.find((item) => item.id === menu.lineId)?.isLyric
                ? t['workbench.asr.menu.unmarkLyric']
                : t['workbench.asr.menu.markLyric']}
            </button>
            <button
              className="block w-full text-left px-2 h-7 rounded-md hover:bg-white/[0.08] cursor-pointer"
              onClick={handleLocate}
            >
              {t['workbench.asr.menu.locate']}
            </button>
            {(() => {
              const idx = idToIndex.get(menu.lineId);
              const raw = idx === undefined ? undefined : useStep1Store.getState().asrLines[idx];
              if (!raw || raw.originalText === undefined || raw.text === raw.originalText) return null;
              return (
                <button
                  className="block w-full text-left px-2 h-7 rounded-md hover:bg-white/[0.08] cursor-pointer"
                  onClick={handleRestoreOriginal}
                >
                  {t['workbench.asr.menu.restore']}
                </button>
              );
            })()}
            <button
              className="block w-full text-left px-2 h-7 rounded-md hover:bg-white/[0.08] text-accent-rose cursor-pointer"
              onClick={() => {
                handleDelete(menu.lineId);
                setMenu(null);
              }}
            >
              {t['workbench.asr.menu.delete']}
            </button>
          </div>
        </>
      )}
    </>
  );
};

export default AsrRoom;
