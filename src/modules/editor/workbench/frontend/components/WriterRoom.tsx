// Module: editor/workbench/frontend/components/WriterRoom
// 剧本（原编剧室）：步骤3 解说文案的 Word 式文稿 + 监看。
//   · 只展示 scriptParagraphs（narration 正文 / originalAudio 淡色），不掺 ASR；
//   · 文案可编辑，失焦回写 updateScriptParagraph；
//   · 本页不接时间线联动（轨道保持不动）。

import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles, Loader2, Check, Copy, BookOpen } from 'lucide-react';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { formatTime } from '@modules/editor/preview';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep2Store } from '@modules/pipeline/stores/useStep2Store';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { DocView, type DocBlock } from './DocView';
import { WorkbenchMonitor } from './WorkbenchMonitor';
import { RoomLayout } from './RoomLayout';
import { useWorkbenchEditPersist } from '../hooks/useWorkbenchEditPersist';
import { DENSITY_RATIO_BY_AUDIO_STRATEGY } from '../../../../../shared/types/entities/editor';
import { matchParagraphsToFrames } from '../../../../pipeline/step3-script/frontend/bidirectionalMatcher';
import { useI18n } from '@renderer/store/useI18n';

/** 段落情绪标签可选值（与经典步骤3 卡片情绪下拉同一套） */
const EMOTIONS = ['激昂', '温馨', '幽默', '平静', '紧张', '感慨', '震撼', '庄重'];

export interface WriterRoomProps {
  onImportClick: () => void;
  onReplaceClick: () => void;
  /** 运行步骤3（生成/重跑解说稿） */
  onRunStep: () => Promise<void> | void;
}

export const WriterRoom: React.FC<WriterRoomProps> = ({ onImportClick, onReplaceClick, onRunStep }) => {
  const { t } = useI18n();
  /** 情绪值落库保持中文原值，展示层走 i18n 映射 */
  const emotionLabel = (em: string) => t[`workbench.writer.emotion.${em}`] || em;
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const updateScriptParagraph = useStep3Store((s) => s.updateScriptParagraph);
  const setScriptParagraphs = useStep3Store((s) => s.setScriptParagraphs);
  const setParagraphProof = useStep3Store((s) => s.setParagraphProof);
  const step3Running = usePipelineStore((s) => s.stepStatuses[2] === 'running');
  /** 章粒度流式进度：与经典步骤3 的「正在推演第 k/N 章」同源 */
  const streamMeta = useStep3Store((s) => s.streamMeta);
  /** 解说文案人工修订：防抖 touchArtifact('3') + 落库（与经典步骤3 同口径） */
  const editPersist = useWorkbenchEditPersist('3');
  /** 段落右键菜单：设情绪标签 / 校对状态（经典步骤3 卡片能力对齐） */
  const [menu, setMenu] = useState<{ x: number; y: number; paragraphId: string } | null>(null);
  /** 文案总览折叠面板（经典步骤3「总览」对齐） */
  const [overviewOpen, setOverviewOpen] = useState(false);
  const pending = paragraphs.filter((p) => (p as any).proofState === 'pending').length;
  const overviewText = useMemo(
    () =>
      paragraphs
        .map((p) => (p.type === 'narration' ? p.text : p.audioSource?.transcript || ''))
        .filter(Boolean)
        .join('\n'),
    [paragraphs],
  );

  const applyEmotion = (paragraphId: string, emotion: string) => {
    const cur = useStep3Store.getState().scriptParagraphs;
    setScriptParagraphs(cur.map((p) => (p.id === paragraphId ? ({ ...p, emotion } as any) : p)));
    useProjectStore.getState().saveSnapshot();
    editPersist.schedule();
    setMenu(null);
  };
  const markProof = (paragraphId: string, state: 'pending' | 'confirmed') => {
    setParagraphProof(paragraphId, state);
    useProjectStore.getState().saveSnapshot();
    editPersist.schedule();
    setMenu(null);
  };

  const blocks = useMemo<DocBlock[]>(
    () =>
      paragraphs.map((p) => {
        const isNarration = p.type === 'narration';
        /** 行首常显徽标：情绪标签 / 已校对（经典步骤3 卡片头部情绪 Badge 对齐） */
        const badges: NonNullable<DocBlock['lines'][number]['badges']> = [];
        if ((p as any).emotion) {
          badges.push({
            text: emotionLabel(String((p as any).emotion)),
            tone: 'accent',
            title: t['workbench.writer.badge.emotionTitle'],
          });
        }
        if ((p as any).proofState === 'confirmed') {
          badges.push({
            text: t['workbench.writer.badge.proof'],
            tone: 'muted',
            title: t['workbench.writer.badge.proofTitle'],
          });
        }
        return {
          id: p.id,
          /** 原声保留段徽标（经典步骤3「原声保留」锁定标识对齐） */
          tag: isNarration
            ? undefined
            : {
                text: t['workbench.writer.badge.original'],
                tone: 'amber' as const,
                title: t['workbench.writer.badge.originalTitle'],
              },
          lines: [
            {
              id: p.id,
              text: isNarration
                ? p.text || t['workbench.writer.placeholder.emptyNarration']
                : p.audioSource.transcript || t['workbench.writer.placeholder.original'],
              editable: isNarration,
              className: isNarration ? '' : 'text-foreground/85 italic',
              /** 原声保留段提示（经典步骤3 原声台词提示条对齐） */
              note: isNarration ? undefined : t['workbench.writer.note.original'],
              badges: badges.length > 0 ? badges : undefined,
              /** 段落字数、时长与情绪标签（经典步骤3 卡片对齐，悬浮段首可见） */
              timeLabel: (() => {
                const chars = isNarration ? (p.text || '').length : 0;
                const durSec = ((p as any).durationMs ?? ((p as any).duration ?? 0) * 1000) / 1000;
                const parts: string[] = [];
                if (isNarration) parts.push(t['workbench.writer.meta.chars'].replace('{count}', String(chars)));
                if (durSec > 0) parts.push(`${durSec.toFixed(1)}s`);
                if ((p as any).emotion) parts.push(emotionLabel(String((p as any).emotion)));
                return parts.length > 0 ? parts.join(' · ') : undefined;
              })(),
            },
          ],
        };
      }),
    [paragraphs, t],
  );

  /** 画面帧候选面板（经典步骤3「匹配画面帧」候选条对齐：双向匹配 + 时间吻合度/关键词命中/建议帧） */
  const vlmFrames = useStep2Store((s) => s.vlmFrames);
  /** 段落 ↔ 画面帧双向匹配结果（与经典步骤3 共用同一纯函数，文案/帧变化才重算） */
  const frameMatchByParagraph = useMemo(() => {
    const map = new Map<string, ReturnType<typeof matchParagraphsToFrames>['matches'][number]>();
    for (const m of matchParagraphsToFrames(paragraphs, vlmFrames).matches) {
      map.set(m.paragraphId, m);
    }
    return map;
  }, [paragraphs, vlmFrames]);
  const [frameCandidates, setFrameCandidates] = useState<{
    paragraphId: string;
    targetMs: number;
    frames: {
      frame: (typeof vlmFrames)[number];
      index: number;
      timeMs: number;
      timeScore?: number;
      keywordHits?: string[];
      assigned?: boolean;
    }[];
  } | null>(null);
  const openFrameCandidates = (paragraphId: string) => {
    const p = useStep3Store.getState().scriptParagraphs.find((x) => x.id === paragraphId);
    if (!p || vlmFrames.length === 0) {
      AppNotifier.warning(t['workbench.writer.warn.noFrames']);
      return;
    }
    const startMs = p.type === 'narration' ? (p as any).startMs : p.audioSource.sourceStartMs;
    const target = typeof startMs === 'number' ? startMs : 0;
    /** 优先用双向匹配候选（含时间吻合度 / 关键词命中 / 建议帧）；无候选时回退按时间距离取最近 9 帧 */
    const matched = frameMatchByParagraph.get(paragraphId);
    const fromMatch = (matched?.candidates || []).map((c) => ({
      frame: c.frame,
      index: c.index,
      timeMs: typeof c.frame.timeMs === 'number' ? c.frame.timeMs : 0,
      timeScore: c.timeScore,
      keywordHits: c.keywordHits,
      assigned: c.assigned,
    }));
    const list =
      fromMatch.length > 0
        ? fromMatch
        : vlmFrames
            .map((frame, index) => ({
              frame,
              index,
              timeMs: typeof frame.timeMs === 'number' ? frame.timeMs : NaN,
            }))
            .filter((x) => Number.isFinite(x.timeMs))
            .sort((a, b) => Math.abs(a.timeMs - target) - Math.abs(b.timeMs - target))
            .slice(0, 9);
    if (list.length === 0) {
      AppNotifier.warning(t['workbench.writer.warn.noFrameTs']);
      return;
    }
    setMenu(null);
    setFrameCandidates({ paragraphId, targetMs: target, frames: list });
  };
  const seekToFrame = (timeMs: number) => {
    const sec = Math.max(0, timeMs / 1000);
    const st = usePlayerStore.getState();
    st.setCurrentTime(sec);
    st.seek(sec);
    setFrameCandidates(null);
  };

  const menuPara = menu ? paragraphs.find((p) => p.id === menu.paragraphId) : null;

  /** 字数与写作预算（与经典步骤3 同一公式：篇幅 × 语速 × 解说密度 × 0.85） */
  const pipelineParams = useStep3Store((s) => s.pipelineParams);
  const speechRate = useStep3Store((s) => s.speechRate);
  const totalChars = useMemo(
    () => paragraphs.reduce((n, p) => n + (p.type === 'narration' ? p.text?.length || 0 : 0), 0),
    [paragraphs],
  );
  const totalDurationSec = useMemo(
    () =>
      paragraphs.reduce(
        (s, p) => s + (((p as any).durationMs ?? ((p as any).duration ?? 0) * 1000) / 1000),
        0,
      ),
    [paragraphs],
  );
  const budgetChars = useMemo(() => {
    const t =
      (pipelineParams.targetDurationSec ?? 0) > 0
        ? pipelineParams.targetDurationSec!
        : Math.round(totalDurationSec);
    const dr = DENSITY_RATIO_BY_AUDIO_STRATEGY[pipelineParams.audioStrategy ?? 'smart_keep'];
    return t > 0 ? Math.floor(t * speechRate * dr * 0.85) : null;
  }, [pipelineParams.targetDurationSec, pipelineParams.audioStrategy, totalDurationSec, speechRate]);
  const overBudgetPct =
    budgetChars !== null && budgetChars > 0 && totalChars > budgetChars
      ? Math.round(((totalChars - budgetChars) / budgetChars) * 100)
      : null;

  /** 播放头所在段落（按段首时间取最后一个已开始的段落），用于文稿高亮 */
  const currentTime = usePlayerStore((s) => s.currentTime);
  const focusParagraphId = useMemo(() => {
    const t = currentTime * 1000;
    let hit: string | null = null;
    for (const p of paragraphs) {
      const startMs = p.type === 'narration' ? (p as any).startMs : p.audioSource.sourceStartMs;
      if (typeof startMs === 'number' && startMs <= t) hit = p.id;
    }
    return hit;
  }, [paragraphs, currentTime]);

  return (
    <>
    <RoomLayout
      initialMonitorRatio={0.4}
      docHead={
        <div className="h-[34px] shrink-0 flex items-center px-2.5">
          <span
            className={`font-mono text-[12px] truncate ${
              overBudgetPct !== null ? 'text-amber-300/90' : 'text-muted-foreground'
            }`}
            title={
              overBudgetPct !== null
                ? t['workbench.writer.head.overBudget']
                    .replace('{chars}', String(totalChars))
                    .replace('{budget}', String(budgetChars))
                    .replace('{pct}', String(overBudgetPct))
                : (budgetChars
                    ? t['workbench.writer.head.budget']
                        .replace('{chars}', String(totalChars))
                        .replace('{budget}', String(budgetChars))
                    : t['workbench.writer.head.budgetPlain'].replace('{chars}', String(totalChars)))
            }
          >
            {t['workbench.writer.head.sentenceCount'].replace('{count}', String(paragraphs.length))} ·{' '}
            {t['workbench.writer.meta.chars'].replace('{count}', String(totalChars))}
            {overBudgetPct !== null
              ? t['workbench.writer.head.overSuffix'].replace('{pct}', String(overBudgetPct))
              : ''}
            {pending > 0 ? t['workbench.writer.head.pendingSuffix'].replace('{count}', String(pending)) : ''}
            {t['workbench.writer.head.rightClickHint']}
          </span>
          {step3Running && streamMeta && streamMeta.totalChapters > 0 && (
            <span
              className="shrink-0 ml-2 w-[72px] h-[3px] rounded-full bg-white/[0.10] overflow-hidden"
              title={t['workbench.writer.stream.title']
                .replace('{current}', String(streamMeta.chapterIndex))
                .replace('{total}', String(streamMeta.totalChapters))}
            >
              <i
                className="block h-full rounded-full bg-foreground/70"
                style={{
                  width: `${Math.min(100, Math.max(0, (streamMeta.chapterIndex / streamMeta.totalChapters) * 100))}%`,
                  transition: 'width 240ms linear',
                }}
              />
            </span>
          )}
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => setOverviewOpen((v) => !v)}
              disabled={paragraphs.length === 0}
              className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-40 disabled:cursor-not-allowed"
              title={t['workbench.writer.overview.title']}
            >
              <BookOpen size={12} />
              {overviewOpen
                ? t['workbench.writer.overview.collapse']
                : t['workbench.writer.overview.show']}
            </button>
            <button
              onClick={() => {
                const text = paragraphs
                  .map((p) => (p.type === 'narration' ? p.text : p.audioSource?.transcript || ''))
                  .filter(Boolean)
                  .join('\n');
                if (!text) return;
                void navigator.clipboard
                  .writeText(text)
                  .then(() => AppNotifier.success(t['workbench.writer.toast.copySuccess']))
                  .catch(() => AppNotifier.error(t['workbench.writer.toast.copyFail']));
              }}
              disabled={paragraphs.length === 0}
              className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-40 disabled:cursor-not-allowed"
              title={t['workbench.writer.overview.copyTitle']}
            >
              <Copy size={12} />
              {t['workbench.writer.overview.copy']}
            </button>
            <button
              onClick={() => void onRunStep()}
              disabled={step3Running}
              className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              title={t['workbench.writer.run.title']}
            >
              {step3Running ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              {step3Running ? t['workbench.writer.run.running'] : t['workbench.writer.run.generate']}
            </button>
          </div>
        </div>
      }
      doc={
        <div className="h-full flex flex-col">
          {overviewOpen && overviewText && (
            <div className="shrink-0 max-h-[32%] overflow-y-auto px-3 py-2 border-b border-white/[0.06] bg-white/[0.02]">
              <div className="text-[11px] text-fg-tertiary mb-1">
                {t['workbench.writer.overview.heading']
                  .replace('{paragraphs}', String(paragraphs.length))
                  .replace('{chars}', String(totalChars))}
              </div>
              <div className="text-[12px] leading-[1.8] text-foreground/85 whitespace-pre-wrap">{overviewText}</div>
            </div>
          )}
          <div className="flex-1 min-h-0">
        {/* DocView 自身即滚动容器（h-full + overflow-y-auto），外面不要再包非 flex 容器 */}
        <DocView
          blocks={blocks}
          header={{
            title: t['workbench.writer.doc.title'],
            badge: step3Running
              ? streamMeta
                ? t['workbench.writer.stream.title']
                    .replace('{current}', String(streamMeta.chapterIndex))
                    .replace('{total}', String(streamMeta.totalChapters))
                : t['workbench.writer.status.generating']
              : t['workbench.writer.status.editable'],
          }}
          emptyText={
            step3Running
              ? streamMeta
                ? t['workbench.writer.stream.titleEllipsis']
                    .replace('{current}', String(streamMeta.chapterIndex))
                    .replace('{total}', String(streamMeta.totalChapters))
                : t['workbench.writer.empty.generating']
              : t['workbench.writer.empty.hint']
          }
          onCommit={(id, text) => {
            useProjectStore.getState().saveSnapshot();
            updateScriptParagraph(id, text);
            editPersist.schedule();
          }}
          onLineContextMenu={(lineId, e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, paragraphId: lineId });
          }}
          onLineClick={(lineId) => {
            const p = useStep3Store.getState().scriptParagraphs.find((x) => x.id === lineId);
            if (!p) return;
            const startMs = p.type === 'narration' ? (p as any).startMs : p.audioSource.sourceStartMs;
            if (typeof startMs !== 'number') return;
            const target = Math.max(0, startMs / 1000);
            const st = usePlayerStore.getState();
            st.setCurrentTime(target);
            st.seek(target);
          }}
          highlightId={focusParagraphId}
        />
          </div>
        </div>
      }
      monitor={<WorkbenchMonitor onImportClick={onImportClick} onReplaceClick={onReplaceClick} />}
    />
    {menu && menuPara && createPortal(
      <div
        className="fixed inset-0 z-[400]"
        onClick={() => setMenu(null)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(null);
        }}
      >
        <div
          className="fixed w-[204px] rounded-lg border border-border bg-bg-primary shadow-lg p-1.5"
          style={{
            left: Math.min(menu.x, Math.max(0, window.innerWidth - 216)),
            top: Math.min(menu.y, Math.max(0, window.innerHeight - 420)),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-1.5 pb-1 text-[10px] text-fg-tertiary">
            {t['workbench.writer.menu.emotionHeading']}
          </div>
          <div className="grid grid-cols-3 gap-1">
            {['', ...EMOTIONS].map((em) => {
              const active = ((menuPara as any).emotion || '') === em;
              return (
                <button
                  key={em || 'none'}
                  onClick={() => applyEmotion(menu.paragraphId, em)}
                  className={`h-[24px] px-1 rounded-[4px] text-[11px] cursor-pointer outline-none transition-colors ${
                    active
                      ? 'bg-foreground text-background font-medium'
                      : 'bg-white/[0.04] text-foreground/80 hover:bg-white/[0.09] hover:text-foreground'
                  }`}
                >
                  {em ? emotionLabel(em) : t['workbench.writer.menu.noTag']}
                </button>
              );
            })}
          </div>
          <div className="my-1.5 h-px bg-white/[0.07]" />
          <div className="px-1.5 pb-1 text-[10px] text-fg-tertiary">
            {t['workbench.writer.menu.frameHeading']}
          </div>
          <button
            onClick={() => openFrameCandidates(menu.paragraphId)}
            className="w-full h-[26px] px-1.5 rounded-[4px] text-[11px] text-left text-foreground/85 hover:bg-white/[0.08] cursor-pointer outline-none"
          >
            {t['workbench.writer.menu.frameMatch'].replace('{count}', String(vlmFrames.length))}
          </button>
          <div className="my-1.5 h-px bg-white/[0.07]" />
          <div className="px-1.5 pb-1 text-[10px] text-fg-tertiary">
            {t['workbench.writer.menu.proofHeading']}
          </div>
          {(menuPara as any).proofState === 'confirmed' ? (
            <button
              onClick={() => markProof(menu.paragraphId, 'pending')}
              className="w-full h-[26px] px-1.5 rounded-[4px] text-[11px] text-left text-foreground/85 hover:bg-white/[0.08] cursor-pointer outline-none"
            >
              {t['workbench.writer.menu.undoProof']}
            </button>
          ) : (
            <button
              onClick={() => markProof(menu.paragraphId, 'confirmed')}
              className="w-full h-[26px] px-1.5 rounded-[4px] text-[11px] text-left text-foreground/85 hover:bg-white/[0.08] cursor-pointer outline-none inline-flex items-center gap-1.5"
            >
              <Check size={12} />
              {t['workbench.writer.menu.markProof']}
            </button>
          )}
        </div>
      </div>,
      document.body,
    )}
    {frameCandidates && createPortal(
      <div
        className="fixed inset-0 z-[420] bg-black/60 flex items-center justify-center p-6"
        onClick={() => setFrameCandidates(null)}
      >
        <div
          className="w-[560px] max-w-[92vw] max-h-[80vh] overflow-y-auto rounded-xl border border-border bg-bg-primary shadow-2xl p-3"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between mb-2">
            <div className="text-[12px] text-foreground">
              {t['workbench.writer.frames.heading'].replace(
                '{time}',
                formatTime(Math.max(0, frameCandidates.targetMs / 1000)),
              )}
            </div>
            <button
              onClick={() => setFrameCandidates(null)}
              className="h-[22px] px-2 rounded-md text-[12px] text-muted-foreground hover:text-foreground hover:bg-bg-hover cursor-pointer outline-none"
            >
              {t['workbench.writer.frames.close']}
            </button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {frameCandidates.frames.map(({ frame, index, timeMs, timeScore, keywordHits, assigned }) => (
              <button
                key={index}
                onClick={() => seekToFrame(timeMs)}
                title={frame.description || t['workbench.writer.frames.frameTitle']}
                className={`text-left rounded-lg overflow-hidden border bg-white/[0.03] cursor-pointer outline-none ${
                  assigned ? 'border-accent/60 ring-1 ring-accent/25' : 'border-white/[0.08] hover:border-white/30'
                }`}
              >
                <div className="aspect-video bg-black overflow-hidden relative">
                  {frame.url ? (
                    <img
                      src={getSafeMediaUrl(frame.url)}
                      alt=""
                      className="w-full h-full object-cover"
                      draggable={false}
                    />
                  ) : (
                    <div className="w-full h-full grid place-items-center text-[10px] text-fg-subtle">
                      #{index + 1}
                    </div>
                  )}
                  <span className="absolute left-1 top-1 px-1 rounded bg-black/65 text-[10px] font-mono text-white">
                    {formatTime(Math.max(0, timeMs / 1000))}
                  </span>
                  {assigned && (
                    <span className="absolute right-1 top-1 px-1 rounded bg-accent text-[10px] font-medium text-background">
                      {t['workbench.writer.frames.suggested']}
                    </span>
                  )}
                </div>
                <div className="px-1.5 py-1">
                  <div className="text-[10px] font-mono text-fg-secondary">
                    #{index + 1}
                    {typeof timeScore === 'number' && (
                      <span className="ml-1 text-accent/85">
                        {t['workbench.writer.frames.timeScore'].replace(
                          '{pct}',
                          String(Math.round(timeScore * 100)),
                        )}
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-fg-tertiary truncate">
                    {frame.description || t['workbench.writer.frames.noDesc']}
                  </div>
                  {keywordHits && keywordHits.length > 0 && (
                    <div className="text-[10px] text-accent/80 truncate" title={keywordHits.join(' · ')}>
                      {keywordHits.join(' · ')}
                    </div>
                  )}
                </div>
              </button>
            ))}
          </div>
        </div>
      </div>,
      document.body,
    )}
    </>
  );
};

export default WriterRoom;
