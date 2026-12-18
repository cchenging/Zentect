// Module: editor/workbench/frontend/components/EditRoom
// 成片（原剪辑室）：步骤5 匹配后的成片文稿（P01…）+ 监看。
//   · 解说段取步骤3 对应段落，可编辑并回写 updateScriptParagraph；
//   · 原声段逐行取步骤1 的 ASR 台词（改 / 删 / 加），回写后时间线字幕同步更新；
//   · 成片轨道与播放见 WorkbenchTimeline / WorkbenchMonitor。

import React, { useMemo, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { API } from '@renderer/api';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { formatTime } from '@modules/editor/preview';
import type { AsrLine } from '../../../../../shared/types/entities/editor';
import { buildCutSegments } from '../types/cutPlayback';
import { DocView, type DocBlock } from './DocView';
import { WorkbenchMonitor } from './WorkbenchMonitor';
import { RoomLayout } from './RoomLayout';
import { ReplaceChunkModal, MatchPreviewModal } from './WorkbenchMatchModals';
import { useWorkbenchEditPersist } from '../hooks/useWorkbenchEditPersist';
import { markArtifactsStale } from '@modules/editor/shell/utils/pipelineArtifactState';
import { useI18n } from '@renderer/store/useI18n';

export interface EditRoomProps {
  onImportClick: () => void;
  onReplaceClick: () => void;
  /** 运行步骤5（无匹配结果时生成） */
  onRunStep: () => Promise<void> | void;
  /** 运行步骤4（缺失配音时补生成，否则导出会被「未配音台词」拦截） */
  onRunVoice?: () => Promise<void> | void;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 文稿行 → 数据归属：解说行按段落，原声行按 ASR 台词 */
type LineMeta =
  | { kind: 'narration'; paragraphId: string }
  | { kind: 'original'; paragraphId: string; startMs: number; endMs: number };

export const EditRoom: React.FC<EditRoomProps> = ({ onImportClick, onReplaceClick, onRunStep, onRunVoice }) => {
  const { t } = useI18n();
  const matches = useStep5Store((s) => s.matchResults);
  const chunks = useStep5Store((s) => s.videoChunks);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const updateScriptParagraph = useStep3Store((s) => s.updateScriptParagraph);
  const asrLines = useStep1Store((s) => s.asrLines);
  const step5Running = usePipelineStore((s) => s.stepStatuses[4] === 'running');
  /** 配音缺失：有解说文案但缺可用配音 → 导出会被拒，这里直接给补生成入口 */
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const step4Running = usePipelineStore((s) => s.stepStatuses[3] === 'running');
  const ttsIds = useMemo(
    () => new Set(ttsResults.filter((t) => !!t.audioUrl).map((t) => t.id || t.shotId)),
    [ttsResults],
  );
  const unvoiced = paragraphs.filter(
    (p) => p.type === 'narration' && !!(p as { text?: string }).text && !ttsIds.has(p.id),
  ).length;
  const needVoice = unvoiced > 0;
  const currentTime = usePlayerStore((s) => s.currentTime);
  /** 成片房间改解说词 = 步骤3 文案人工修订：防抖 touchArtifact('3') + 落库 */
  const narrationPersist = useWorkbenchEditPersist('3');
  /** 成片房间内的预览 / 替换弹窗目标（优先播放头所在段，否则第一段） */
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);

  /** 成片播放段：普通段=命中切片，原声段=源视频 + ASR 台词窗 */
  const cutSegments = useMemo(
    () => buildCutSegments(matches, chunks, mediaItems[0]?.filePath),
    [matches, chunks, mediaItems],
  );

  /** 成片播放头命中的段落（与监看共用同一条成片时间轴） */
  const focusMatchId = useMemo(() => {
    const t = currentTime * 1000;
    const hit = cutSegments.find((seg) => t >= seg.cutIn && t < seg.cutOut);
    return hit ? hit.id : null;
  }, [cutSegments, currentTime]);

  const paragraphById = useMemo(() => {
    const map = new Map<string, (typeof paragraphs)[number]>();
    for (const p of paragraphs) map.set(p.id, p);
    return map;
  }, [paragraphs]);

  const { blocks, lineMeta } = useMemo(() => {
    const meta = new Map<string, LineMeta>();
    const result: DocBlock[] = matches.map((m, i) => {
      const paragraph = paragraphById.get(m.id);
      const cutIn = cutSegments[i]?.cutIn ?? 0;
      const prefix = `P${pad2(i + 1)}`;

      /** 段首缩略图：优先匹配封面，回退切片封面（与经典步骤5 卡片同源） */
      const blockThumb =
        m.thumbnail || (m.chunkData as any)?.coverPath || (m.chunkData as any)?.thumbnail || undefined;

      // 原声段：逐行展开 ASR 台词，与时间线字幕共用同一份数据
      if (paragraph?.type === 'original_audio') {
        const winStart = paragraph.audioSource.sourceStartMs;
        const winEnd = paragraph.audioSource.sourceEndMs;
        const inWindow = asrLines
          .filter((l) => l.endMs > winStart && l.startMs < winEnd)
          .sort((a, b) => a.startMs - b.startMs);

        if (inWindow.length > 0) {
          return {
            id: m.id,
            prefix,
            thumb: blockThumb,
            addable: true,
            lines: inWindow.map((l, idx) => {
              meta.set(l.id || `asr_${i}_${idx}`, {
                kind: 'original',
                paragraphId: m.id,
                startMs: l.startMs,
                endMs: l.endMs,
              });
              return {
                id: l.id || `asr_${i}_${idx}`,
                text: l.text || '',
                editable: true,
                deletable: true,
                className: 'text-foreground/85',
                timeLabel: idx === 0 ? formatTime(l.startMs / 1000) : undefined,
              };
            }),
          };
        }

        // 老工程没有 ASR 行：退回段落自带的分行文本
        const subLines = paragraph.audioSource.asrSubLines || [];
        if (subLines.length > 0) {
          return {
            id: m.id,
            prefix,
            thumb: blockThumb,
            addable: true,
            lines: subLines.map((l, idx) => {
              const id = `${m.id}#sub${idx}`;
              meta.set(id, { kind: 'original', paragraphId: m.id, startMs: l.startMs, endMs: l.endMs });
              return {
                id,
                text: l.text,
                editable: true,
                deletable: true,
                className: 'text-foreground/85',
                timeLabel: idx === 0 ? formatTime(l.startMs / 1000) : undefined,
              };
            }),
          };
        }

        const id = `${m.id}#whole`;
        meta.set(id, { kind: 'original', paragraphId: m.id, startMs: winStart, endMs: winEnd });
        return {
          id: m.id,
          prefix,
          thumb: blockThumb,
          addable: true,
          lines: [
            {
              id,
              text: paragraph.audioSource.transcript || '',
              editable: true,
              deletable: true,
              className: 'text-foreground/85',
              timeLabel: formatTime(winStart / 1000),
            },
          ],
        };
      }

      // 解说段：单行正文，可编辑
      const text = paragraph?.type === 'narration' ? paragraph.text : m.text || '';
      meta.set(m.id, { kind: 'narration', paragraphId: m.id });
      return {
        id: m.id,
        prefix,
        thumb: blockThumb,
        lines: [
          {
            id: m.id,
            text: text || t['workbench.edit.noText'],
            editable: paragraph?.type === 'narration',
            timeLabel: formatTime(cutIn / 1000),
          },
        ],
      };
    });
    return { blocks: result, lineMeta: meta };
  }, [matches, paragraphById, cutSegments, asrLines, t]);

  /** ASR 台词是步骤 3/4/5 的输入，编辑后必须写回 metadata，避免重启被旧结果覆盖 */
  const persistAsr = () => {
    const pid = useProjectStore.getState().projectId;
    const lines = useStep1Store.getState().asrLines;
    if (pid) {
      const payload = lines.length > 0 ? { asrLines: lines } : { asrLines: [], clearAsrLines: true };
      void API.project.saveData(pid, payload).catch((e) => {
        console.warn('[EditRoom] 台词订正落库失败:', e);
      });
    }
    /** 台词是步骤3/4/5 的输入：与 AsrRoom 同口径标记下游过期 */
    void markArtifactsStale(['3', '4', '5']);
  };

  /** 把 ASR 台词行同步回原声段（transcript + 逐行时间戳），供导出字幕使用 */
  const syncOriginalParagraph = (paragraphId: string) => {
    const p = useStep3Store.getState().scriptParagraphs.find((x) => x.id === paragraphId);
    if (!p || p.type !== 'original_audio') return;
    const start = p.audioSource.sourceStartMs;
    const end = p.audioSource.sourceEndMs;
    const lines = useStep1Store
      .getState()
      .asrLines.filter((l) => l.endMs > start && l.startMs < end)
      .sort((a, b) => a.startMs - b.startMs)
      .map((l) => ({ text: l.text, startMs: l.startMs, endMs: l.endMs }));
    useStep3Store.getState().updateOriginalAudioLines(paragraphId, lines);
  };

  /** 提交一行文本：解说回写段落，原声回写 ASR 台词并同步段落 */
  const handleCommit = (lineId: string, text: string) => {
    const meta = lineMeta.get(lineId);
    if (!meta) return;
    useProjectStore.getState().saveSnapshot();
    if (meta.kind === 'narration') {
      updateScriptParagraph(lineId, text);
      narrationPersist.schedule();
      return;
    }
    const asrAll = useStep1Store.getState().asrLines;
    let idx = asrAll.findIndex((l) => l.id === lineId);
    // 老工程的 ASR 行可能没有 id：退回按时间窗匹配
    if (idx < 0) idx = asrAll.findIndex((l) => l.startMs === meta.startMs && l.endMs === meta.endMs);
    if (idx >= 0) {
      useStep1Store.getState().updateAsrLine(idx, text);
    } else {
      useStep3Store
        .getState()
        .updateOriginalAudioLines(meta.paragraphId, [{ text, startMs: meta.startMs, endMs: meta.endMs }]);
      return;
    }
    persistAsr();
    syncOriginalParagraph(meta.paragraphId);
  };

  /** 删除一行原声台词 */
  const handleDelete = (lineId: string) => {
    const meta = lineMeta.get(lineId);
    if (!meta || meta.kind !== 'original') return;
    useProjectStore.getState().saveSnapshot();
    const st1 = useStep1Store.getState();
    let idx = st1.asrLines.findIndex((l) => l.id === lineId);
    if (idx < 0) idx = st1.asrLines.findIndex((l) => l.startMs === meta.startMs && l.endMs === meta.endMs);
    if (idx >= 0) st1.removeAsrLine(idx);
    persistAsr();
    syncOriginalParagraph(meta.paragraphId);
  };

  /** 在原声段末尾补录一行台词（默认占用 1.5s，紧接上一行） */
  const handleAdd = (paragraphId: string) => {
    const p = useStep3Store.getState().scriptParagraphs.find((x) => x.id === paragraphId);
    if (!p || p.type !== 'original_audio') return;
    useProjectStore.getState().saveSnapshot();
    const start = p.audioSource.sourceStartMs;
    const end = p.audioSource.sourceEndMs;
    const st1 = useStep1Store.getState();
    const inWindow = st1.asrLines
      .filter((l) => l.endMs > start && l.startMs < end)
      .sort((a, b) => a.startMs - b.startMs);
    const lastEnd = inWindow.length > 0 ? inWindow[inWindow.length - 1].endMs : start;
    const lineStart = Math.min(Math.max(start, lastEnd + 120), Math.max(start, end - 300));
    const lineEnd = Math.min(end, lineStart + 1500);
    const id = `asr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const newLine: AsrLine = {
      id,
      text: '',
      start: '',
      end: '',
      startMs: lineStart,
      endMs: Math.max(lineStart + 100, lineEnd),
      editing: false,
    };
    st1.setAsrLines([...st1.asrLines, newLine].sort((a, b) => a.startMs - b.startMs));
    persistAsr();
    syncOriginalParagraph(paragraphId);
    // 新行直接聚焦，用户接着输入即可（整篇共用一个 editing host，先聚焦宿主再落光标）
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-line-id="${id}"]`) as HTMLElement | null;
      if (!el) return;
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

  /** 定位：原声行按源时间映射到成片时间，解说行落在段首 */
  const handleLineClick = (lineId: string) => {
    const meta = lineMeta.get(lineId);
    if (!meta) return;
    const index = matches.findIndex((m) => m.id === meta.paragraphId);
    const seg = index >= 0 ? cutSegments[index] : undefined;
    const st = usePlayerStore.getState();
    let target = 0;
    if (seg) {
      const srcSpan = Math.max(1, seg.srcOut - seg.srcIn);
      const cutSpan = Math.max(1, seg.cutOut - seg.cutIn);
      const srcMs = meta.kind === 'original' ? meta.startMs : seg.srcIn;
      target = (seg.cutIn + ((srcMs - seg.srcIn) / srcSpan) * cutSpan) / 1000;
    } else if (meta.kind === 'original') {
      target = meta.startMs / 1000;
    }
    target = Math.max(0, target);
    st.setCurrentTime(target);
    st.seek(target);
  };

  const modalTargetId = focusMatchId || matches[0]?.id || null;

  return (
    <>
    <RoomLayout
      initialMonitorRatio={0.5}
      docHead={
        <div className="h-[34px] shrink-0 flex items-center px-2.5">
          <span className="font-mono text-[12px] text-muted-foreground truncate">
            {t['workbench.edit.head.summary']
              .replace('{paragraphs}', String(paragraphs.length))
              .replace('{matches}', String(matches.length))}
          </span>
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => modalTargetId && setPreviewId(modalTargetId)}
              disabled={!modalTargetId}
              className="inline-flex items-center h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-50 disabled:cursor-not-allowed"
              title={t['workbench.edit.action.previewTitle']}
            >
              {t['workbench.edit.action.preview']}
            </button>
            <button
              onClick={() => modalTargetId && setReplacingId(modalTargetId)}
              disabled={!modalTargetId}
              className="inline-flex items-center h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-50 disabled:cursor-not-allowed"
              title={t['workbench.edit.action.replaceTitle']}
            >
              {t['workbench.edit.action.replace']}
            </button>
            {needVoice && (
              <button
                onClick={() => void onRunVoice?.()}
                disabled={step4Running}
                className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-60 disabled:cursor-not-allowed"
                title={t['workbench.edit.action.voiceTitle']}
              >
                {step4Running ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                {step4Running
                  ? t['workbench.edit.action.voiceRunning']
                  : t['workbench.edit.action.voice']}
              </button>
            )}
            <button
              onClick={() => {
                if (unvoiced > 0) {
                  AppNotifier.warning(
                    t['workbench.edit.warn.unvoiced'].replace('{count}', String(unvoiced)),
                  );
                  return;
                }
                void onRunStep();
              }}
              disabled={step5Running || step4Running}
              className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              title={
                unvoiced > 0
                  ? t['workbench.edit.action.matchBlockedTitle'].replace('{count}', String(unvoiced))
                  : t['workbench.edit.action.matchTitle']
              }
            >
              {step5Running ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              {step5Running
                ? t['workbench.edit.action.matching']
                : blocks.length > 0
                  ? t['workbench.edit.action.rematch']
                  : t['workbench.edit.action.match']}
            </button>
          </div>
        </div>
      }
      doc={
        /** DocView 自身即滚动容器（h-full + overflow-y-auto），外层不要包非 flex 容器 */
        <DocView
          blocks={blocks}
          emptyText={t['workbench.edit.empty']}
          onCommit={handleCommit}
          onLineClick={handleLineClick}
          onLineDelete={handleDelete}
          onLineAdd={handleAdd}
          highlightId={focusMatchId}
        />
      }
      monitor={
        <WorkbenchMonitor
          onImportClick={onImportClick}
          onReplaceClick={onReplaceClick}
          cutSegments={cutSegments}
        />
      }
    />
    {replacingId && <ReplaceChunkModal matchId={replacingId} onClose={() => setReplacingId(null)} />}
    {previewId && <MatchPreviewModal matchId={previewId} onClose={() => setPreviewId(null)} />}
    </>
  );
};

export default EditRoom;
