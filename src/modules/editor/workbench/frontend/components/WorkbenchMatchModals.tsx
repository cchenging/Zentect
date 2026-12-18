// Module: editor/workbench/frontend/components/WorkbenchMatchModals
// 步骤5 经典能力的弹窗复用：替换片段（候选池）与预览成品（视频 + 配音 + 台词）。
// 供右侧「成片」面板与「成片」房间共用，行为对齐经典 step5 View。

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Film, Pause, Play, Volume2, VolumeX, X } from 'lucide-react';
import { API } from '@renderer/api';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';
import { touchArtifact } from '@modules/editor/shell/utils/pipelineArtifactState';
import { persistProjectSnapshot } from '@modules/editor/shell/utils/persistSnapshot';
import { useI18n } from '@renderer/store/useI18n';

const formatIntSeconds = (ms?: number | null): string => (!ms || ms <= 0 ? '' : `${Math.round(ms / 1000)}s`);
/** 替换候选每批渲染数量（对齐经典步骤5 替换弹窗滚动分批加载，避免大项目一次渲染全部切片） */
const REPLACE_PAGE_SIZE = 9;

/** 替换片段弹窗：按当前段文案检索相关候选，失败回退全部切片；显示「已用」角标 */
export const ReplaceChunkModal: React.FC<{ matchId: string; onClose: () => void }> = ({ matchId, onClose }) => {
  const { t } = useI18n();
  const matches = useStep5Store((s) => s.matchResults);
  const chunks = useStep5Store((s) => s.videoChunks);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const match = matches.find((m) => m.id === matchId) || null;
  const [related, setRelated] = useState<any[] | null>(null);
  const [showRelated, setShowRelated] = useState(true);
  const [searching, setSearching] = useState(false);
  /** 候选分批加载页码（滚到底部或点「加载更多」追加） */
  const [page, setPage] = useState(1);
  useEffect(() => {
    setPage(1);
  }, [showRelated, related, chunks.length]);

  useEffect(() => {
    let alive = true;
    const text = String(match?.text || '').trim();
    const mediaId = String(mediaItems?.[0]?.id || '');
    if (!text || !mediaId) {
      setRelated([]);
      return;
    }
    setSearching(true);
    setRelated(null);
    API.engine
      .searchSlices(mediaId, text, 24)
      .then((res: any) => {
        if (!alive) return;
        const cands = Array.isArray(res?.candidates) ? res.candidates : [];
        setRelated(cands.map((c: any) => c.chunk).filter(Boolean));
      })
      .catch(() => {
        if (alive) setRelated([]);
      })
      .finally(() => {
        if (alive) setSearching(false);
      });
    return () => {
      alive = false;
    };
  }, [matchId, match?.text, mediaItems]);

  const pool = useMemo(() => {
    if (showRelated && related && related.length > 0) return related;
    return chunks.length > 0 ? chunks : mediaItems.filter((m: any) => m.type === 'video_chunk' || m.type === 'frame');
  }, [showRelated, related, chunks, mediaItems]);

  const visiblePool = useMemo(() => pool.slice(0, page * REPLACE_PAGE_SIZE), [pool, page]);

  /** 已用角标：按 parentChunkId 归并各镜头当前被多少个匹配段占用 */
  const usedCount = useMemo(() => {
    const cnt = new Map<string, number>();
    for (const it of matches) {
      if (it.id === matchId) continue;
      const pid = (it.chunkData as any)?.parentChunkId;
      if (!pid) continue;
      cnt.set(String(pid), (cnt.get(String(pid)) || 0) + 1);
    }
    return cnt;
  }, [matches, matchId]);

  const pick = async (chunk: any) => {
    const coverPath = chunk.coverPath || chunk.filePath || chunk.thumbnail;
    const s5 = useStep5Store.getState();
    s5.replaceMatch(matchId, chunk.id);
    const updated = s5.matchResults.map((m: any) =>
      m.id === matchId
        ? { ...m, mediaId: chunk.id, thumbnail: coverPath, chunkData: chunk.chunkData || chunk, confirmed: false, isUserLocked: true }
        : m,
    );
    s5.setMatchResults(updated);
    await touchArtifact('5');
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
    AppNotifier.success(t['workbench.match.replace.success']);
    onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[500] bg-black/60 flex items-center justify-center" onClick={onClose}>
      <div
        className="bg-bg-primary border border-border rounded-xl shadow-lg w-[680px] max-h-[80vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-border bg-bg-secondary/60">
          <span className="text-[14px] font-semibold">{t['workbench.match.replace.title']}</span>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground cursor-pointer outline-none">
            <X size={18} />
          </button>
        </div>
        <div className="shrink-0 px-4 py-2 border-b border-border bg-bg-primary/40 flex items-center gap-3">
          <span className="flex-1 min-w-0 text-[12px] text-muted-foreground truncate">
            {match?.text
              ? t['workbench.match.replace.currentText'].replace('{text}', match.text)
              : t['workbench.match.replace.noText']}
          </span>
          <button
            onClick={() => {
              if (related === null) return;
              setShowRelated((v) => !v);
            }}
            disabled={related === null}
            className="shrink-0 text-[12px] px-2.5 py-1 rounded border border-border/60 text-muted-foreground hover:text-accent hover:border-accent/40 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-wait outline-none"
          >
            {searching
              ? t['workbench.match.replace.searching']
              : showRelated && related && related.length > 0
                ? t['workbench.match.replace.relatedCount'].replace('{count}', String(related.length))
                : t['workbench.match.replace.allChunks']}
          </button>
        </div>
        <div
          className="visible-scrollbar overflow-y-auto p-4 grid grid-cols-3 gap-3 content-start"
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 160 && pool.length > page * REPLACE_PAGE_SIZE) {
              setPage((p) => p + 1);
            }
          }}
        >
          {pool.length === 0 ? (
            <div className="col-span-3 py-8 text-center text-[12px] text-muted-foreground">
              {t['workbench.match.replace.empty']}
            </div>
          ) : (
            <>
            {visiblePool.map((chunk: any, idx: number) => {
              const coverSrc =
                chunk.coverPath || chunk.thumbnail ? getSafeMediaUrl(chunk.coverPath || chunk.thumbnail) : '';
              const startMs = typeof chunk.startMs === 'number' ? chunk.startMs : null;
              const endMs = typeof chunk.endMs === 'number' ? chunk.endMs : startMs;
              const used = usedCount.get(String(chunk.parentChunkId || chunk.id)) || 0;
              const dur = startMs != null && endMs != null ? formatIntSeconds(endMs - startMs) : '';
              return (
                <div
                  key={chunk.id || `c-${idx}-${startMs ?? 0}`}
                  onClick={() => void pick(chunk)}
                  className="cursor-pointer border border-border/60 hover:border-accent rounded-lg overflow-hidden transition-all bg-bg-secondary p-1.5 flex flex-col gap-1"
                >
                  <div className="w-full aspect-video rounded bg-black overflow-hidden relative">
                    {coverSrc ? (
                      <img src={coverSrc} alt="" draggable={false} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center gap-1 px-1.5 text-center">
                        <Film size={18} className="text-muted-foreground/30 shrink-0" />
                        <span className="text-[10px] text-muted-foreground leading-tight line-clamp-2">
                          {chunk.name || chunk.id || t['workbench.match.replace.unnamedChunk']}
                        </span>
                      </div>
                    )}
                    {used > 0 && (
                      <span className="absolute top-1 left-1 bg-accent/90 px-1 py-0.5 rounded text-[10px] text-background font-medium">
                        {t['workbench.match.replace.used'].replace('{count}', String(used))}
                      </span>
                    )}
                    {dur && (
                      <span className="absolute bottom-1 right-1 bg-black/80 px-1 rounded text-[10px] text-white font-mono">
                        {dur}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] truncate text-center text-foreground/85 px-1">
                    {chunk.name || chunk.id || t['workbench.match.replace.unnamedChunk']}
                  </div>
                </div>
              );
            })}
            {pool.length > visiblePool.length && (
              <div className="col-span-3 py-1 text-center text-[11px] text-muted-foreground">
                {t['workbench.match.replace.loadedMore']
                  .replace('{loaded}', String(visiblePool.length))
                  .replace('{total}', String(pool.length))}
              </div>
            )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};

/** 预览成品弹窗：命中切片视频 + 配音音频 + 台词，评估匹配度 */
export const MatchPreviewModal: React.FC<{ matchId: string; onClose: () => void }> = ({ matchId, onClose }) => {
  const { t } = useI18n();
  const matches = useStep5Store((s) => s.matchResults);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const match = matches.find((m) => m.id === matchId) || null;
  const [playing, setPlaying] = useState(false);
  const [copied, setCopied] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const chunk = (match?.chunkData as any) || null;
  const isOriginal = match?.keepOriginalAudio === true;
  const primaryVideoPath = String(mediaItems?.[0]?.filePath || '');
  const hasMatchedChunk = !!chunk;
  const videoPath = isOriginal
    ? hasMatchedChunk
      ? primaryVideoPath
      : ''
    : hasMatchedChunk
      ? chunk?.filePath || primaryVideoPath
      : '';
  const videoUrl = videoPath ? getSafeMediaUrl(videoPath) : '';
  const startMs = isOriginal ? match?.videoTimelineStartMs ?? chunk?.startMs ?? 0 : chunk?.startMs ?? 0;
  const endMs = isOriginal ? match?.videoTimelineEndMs ?? chunk?.endMs ?? 0 : chunk?.endMs ?? 0;
  const tts = isOriginal ? undefined : ttsResults.find((t) => (t.id || t.shotId) === matchId);
  const audioUrl = tts?.audioUrl || '';

  const stopPlayback = useCallback(() => {
    videoRef.current?.pause();
    audioRef.current?.pause();
    setPlaying(false);
  }, []);

  useEffect(() => () => {
    videoRef.current?.pause();
    audioRef.current?.pause();
  }, []);

  const handleEnded = useCallback(() => {
    const v = videoRef.current;
    const a = audioRef.current;
    v?.pause();
    a?.pause();
    if (v && startMs > 0) v.currentTime = startMs / 1000;
    if (a) a.currentTime = 0;
    setPlaying(false);
  }, [startMs]);

  const togglePlay = () => {
    if (playing) {
      stopPlayback();
      return;
    }
    if (videoRef.current && videoUrl) {
      const v = videoRef.current;
      const startSec = startMs / 1000;
      const endSec = endMs / 1000;
      if (v.readyState >= 1) {
        if (v.currentTime < startSec - 0.3 || (endSec > 0 && v.currentTime >= endSec)) {
          v.currentTime = startSec;
        }
      }
      void v.play().catch(() => {});
    }
    if (audioRef.current && audioUrl) {
      void audioRef.current.play().catch(() => {});
    }
    setPlaying(true);
  };

  if (!match) return null;

  /** 关闭弹窗：先停止视频/音频播放再卸载（避免关闭后声音继续） */
  const closeModal = () => {
    stopPlayback();
    onClose();
  };

  return createPortal(
    <div className="fixed inset-0 z-[500] bg-black/60 flex items-center justify-center" onClick={closeModal}>
      <div
        className="bg-bg-primary border border-border rounded-xl shadow-lg w-[640px] max-h-[80vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-bg-secondary/60">
          <span className="text-[14px] font-semibold flex items-center gap-2">
            {t['workbench.match.preview.title']}
            <span className="text-[11px] font-normal text-muted-foreground">
              {t['workbench.match.preview.score'].replace('{percent}', String(Math.round((match.score ?? 0) * 100)))}
            </span>
          </span>
          <button onClick={closeModal} className="text-muted-foreground hover:text-foreground cursor-pointer outline-none">
            <X size={18} />
          </button>
        </div>
        <div className="visible-scrollbar flex-1 overflow-y-auto p-4 flex flex-col gap-3">
          <div className="w-full aspect-video rounded-lg bg-black overflow-hidden relative shrink-0">
            {videoUrl ? (
              <video
                key={match.id}
                ref={videoRef}
                src={videoUrl}
                className="w-full h-full object-contain"
                onEnded={handleEnded}
                onLoadedMetadata={(e) => {
                  if (startMs > 0) e.currentTarget.currentTime = startMs / 1000;
                }}
                onTimeUpdate={(e) => {
                  if (endMs > 0 && e.currentTarget.currentTime * 1000 >= endMs) handleEnded();
                }}
              />
            ) : match.thumbnail ? (
              <img src={getSafeMediaUrl(match.thumbnail)} alt="" className="w-full h-full object-contain" />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-muted-foreground/40">
                <Film size={40} />
                <span className="text-[12px]">{t['workbench.match.preview.noChunk']}</span>
              </div>
            )}
            <div className="absolute bottom-0 inset-x-0 px-3 py-2 bg-gradient-to-t from-black/80 to-transparent flex items-center gap-3">
              <button
                onClick={togglePlay}
                disabled={!videoUrl && !audioUrl}
                className="w-9 h-9 rounded-full bg-accent text-accent-foreground flex items-center justify-center hover:opacity-90 transition-all cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed outline-none"
              >
                {playing ? <Pause size={16} /> : <Play size={16} />}
              </button>
              <div className="flex items-center gap-1.5 text-[12px] text-white/90">
                {!videoUrl && !audioUrl ? (
                  <>
                    <VolumeX size={13} />
                    <span>{t['workbench.match.preview.noPlayable']}</span>
                  </>
                ) : isOriginal ? (
                  <>
                    <Volume2 size={13} />
                    <span>{t['workbench.match.preview.originalPlay']}</span>
                  </>
                ) : audioUrl ? (
                  <>
                    <Volume2 size={13} />
                    <span>{t['workbench.match.preview.syncPlay']}</span>
                  </>
                ) : (
                  <>
                    <VolumeX size={13} />
                    <span>{t['workbench.match.preview.noTts']}</span>
                  </>
                )}
              </div>
              <span className="ml-auto text-[12px] text-white/70">
                {chunk?.endMs ? formatIntSeconds(chunk.endMs - chunk.startMs) : ''}
              </span>
            </div>
          </div>
          {audioUrl && (
            <audio ref={audioRef} src={audioUrl} preload="auto" onEnded={handleEnded} />
          )}
          <div className="rounded-lg bg-bg-secondary/50 border border-border p-3">
            <div className="text-[12px] text-muted-foreground mb-1.5 flex items-center justify-between gap-2">
              <span>
                {isOriginal
                  ? t['workbench.match.preview.lineOriginal']
                  : t['workbench.match.preview.lineNarration']}
              </span>
              <div className="flex items-center gap-2">
                {!isOriginal &&
                  typeof match.appliedSpeedFactor === 'number' &&
                  Math.abs(match.appliedSpeedFactor - 1) > 0.01 && (
                    <span className="text-accent-rose">
                      {t['workbench.match.preview.speed'].replace(
                        '{factor}',
                        match.appliedSpeedFactor.toFixed(2),
                      )}
                    </span>
                  )}
                {match.text && (
                  <button
                    onClick={() => {
                      void navigator.clipboard
                        ?.writeText(match.text || '')
                        .then(() => {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1500);
                        })
                        .catch(() => undefined);
                    }}
                    className="flex items-center gap-1 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-accent rounded transition-all cursor-pointer outline-none"
                    title={t['workbench.match.preview.copyTitle']}
                  >
                    {copied ? <Check size={11} /> : <Copy size={11} />}
                    {copied ? t['workbench.match.preview.copied'] : t['workbench.match.preview.copy']}
                  </button>
                )}
              </div>
            </div>
            <p className="text-[13px] leading-relaxed text-foreground whitespace-pre-wrap">
              {match.text || t['workbench.match.preview.noCopy']}
            </p>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
};
