// Module: editor/workbench/frontend/components/WorkbenchNotifications
// 工作台通知中心：按原型 .notif-pop 实现「待处理事项」聚合，不做假数据。
//   · 台词待校对：ASR 行中未确认（proofState !== 'confirmed'），括号内为低置信句数；
//   · 配音未合成：解说段中还没有 TTS 音频的句数；
//   · 匹配段未确认：步骤5 匹配结果里 confirmed=false 的段数；
//   · 后台任务进行中：管线运行状态。
// 点击每项直达对应页签 / 任务面板。

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { useArtifactEvaluations } from '@modules/editor/shell/frontend/hooks/useArtifactEvaluations';
import { useI18n } from '@renderer/store/useI18n';

/** ASR 低置信阈值（与工作台校对提示保持一致） */
const LOW_CONFIDENCE = 0.8;

export type NotifyRoomKey = 'asr' | 'writer' | 'script' | 'edit';

export interface WorkbenchNotificationsProps {
  onOpenRoom: (room: NotifyRoomKey) => void;
  onOpenQueue: () => void;
  /** 直达右侧指定面板（如「配音未合成」直达播音面板、「产物过期」直达素材面板流水线） */
  onOpenPane?: (pane: 'voice' | 'lib') => void;
}

interface NotifyItem {
  id: string;
  label: string;
  count: string;
  onClick: () => void;
}

export const WorkbenchNotifications: React.FC<WorkbenchNotificationsProps> = ({
  onOpenRoom,
  onOpenQueue,
  onOpenPane,
}) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const asrLines = useStep1Store((s) => s.asrLines);
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const matches = useStep5Store((s) => s.matchResults);
  const pipelineRunning = usePipelineStore((s) => s.pipelineRunning);
  /** 产物有效性（与经典 StepPanel 同源）：输入已变更/被标记失效的步骤提示重跑 */
  const evaluations = useArtifactEvaluations();

  /** 待处理事项：全部由真实状态派生，计数为 0 的项不出现 */
  const items = useMemo<NotifyItem[]>(() => {
    const list: NotifyItem[] = [];

    const pendingProof = asrLines.filter((line) => line.proofState !== 'confirmed');
    const lowConfidence = pendingProof.filter(
      (line) => typeof line.confidence === 'number' && line.confidence < LOW_CONFIDENCE,
    ).length;
    if (pendingProof.length > 0) {
      list.push({
        id: 'asr-proof',
        label: t['workbench.notifications.asrProof'].replace('{count}', String(lowConfidence)),
        count: t['workbench.notifications.count.sentences'].replace('{count}', String(pendingProof.length)),
        onClick: () => {
          // 直达第一句待校对：播放头定位后 DocView 会自动滚动高亮
          const first = pendingProof[0];
          const st = usePlayerStore.getState();
          const target = Math.max(0, (first.startMs || 0) / 1000);
          st.setCurrentTime(target);
          st.seek(target);
          onOpenRoom('asr');
        },
      });
    }

    const ttsIds = new Set(ttsResults.filter((item) => !!item.audioUrl).map((item) => item.id || item.shotId));
    const missingTts = paragraphs.filter((p) => p.type === 'narration' && !ttsIds.has(p.id)).length;
    if (missingTts > 0) {
      list.push({
        id: 'tts-missing',
        label: t['workbench.notifications.ttsMissing'],
        count: t['workbench.notifications.count.sentences'].replace('{count}', String(missingTts)),
        onClick: () => {
          if (onOpenPane) onOpenPane('voice');
          else onOpenRoom('writer');
        },
      });
    }

    const unconfirmed = matches.filter((m) => !m.confirmed).length;
    if (unconfirmed > 0) {
      list.push({
        id: 'match-unconfirmed',
        label: t['workbench.notifications.matchUnconfirmed'],
        count: t['workbench.notifications.count.segments'].replace('{count}', String(unconfirmed)),
        onClick: () => onOpenRoom('edit'),
      });
    }

    const staleCount = evaluations.filter((e) => e.state === 'stale' || e.state === 'unverified').length;
    if (staleCount > 0) {
      list.push({
        id: 'artifacts-stale',
        label: t['workbench.notifications.stale'],
        count: t['workbench.notifications.count.items'].replace('{count}', String(staleCount)),
        onClick: () => {
          if (onOpenPane) onOpenPane('lib');
          else onOpenQueue();
        },
      });
    }

    if (pipelineRunning) {
      list.push({
        id: 'pipeline-running',
        label: t['workbench.notifications.pipelineRunning'],
        count: t['workbench.notifications.count.one'],
        onClick: onOpenQueue,
      });
    }

    return list;
  }, [asrLines, paragraphs, ttsResults, matches, evaluations, pipelineRunning, onOpenRoom, onOpenQueue, onOpenPane, t]);

  /** 点击面板外部 / Esc 关闭 */
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className="relative" ref={rootRef}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-7 h-[26px] flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-white/[0.04] transition-colors cursor-pointer outline-none"
        title={t['workbench.notifications.title']}
      >
        <Bell size={17} />
      </button>

      {open && (
        <div className="absolute right-0 top-[calc(100%+10px)] z-50 w-[300px] max-h-[60vh] overflow-auto p-2 rounded-[10px] border border-white/[0.12] bg-[color-mix(in_srgb,var(--bg-tertiary)_96%,transparent)] backdrop-blur-[18px] shadow-[0_18px_40px_rgba(0,0,0,0.45)]">
          <h5 className="mx-1 mt-0.5 mb-1.5 text-[11px] font-medium text-muted-foreground">
            {t['workbench.notifications.heading']}
          </h5>
          {items.length === 0 ? (
            <div className="px-2 py-3 text-[11px] text-muted-foreground text-center">
              {t['workbench.notifications.empty']}
            </div>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                onClick={() => {
                  setOpen(false);
                  item.onClick();
                }}
                className="w-full flex items-center gap-[6px] px-2 py-[7px] rounded-[7px] text-left text-[12px] hover:bg-white/[0.08] transition-colors cursor-pointer outline-none"
              >
                <span className="min-w-0 flex-1 truncate text-foreground/85">{item.label}</span>
                <b className="shrink-0 font-mono text-[11px] font-normal text-accent-warm">{item.count}</b>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
};

export default WorkbenchNotifications;
