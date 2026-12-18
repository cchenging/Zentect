// Module: editor/workbench/frontend/components/BoardRoom
// 分镜（原场记台）：只展示步骤2 的镜头与画面描述（Word 式连续文稿）。
//   · 数据：useProjectStore.shots 提供镜头边界与 S01 编号；useStep2Store.vlmFrames 提供抽帧与描述；
//   · 不展示 ASR、匹配度、确认、锁定等其它步骤字段；
//   · 描述可编辑，回写 updateVlmDescription。

import React, { useMemo } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep2Store } from '@modules/pipeline/stores/useStep2Store';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { useEditorStore } from '@renderer/store/useStore';
import { formatTime } from '@modules/editor/preview';
import { DocView, type DocBlock } from './DocView';
import { WorkbenchMonitor } from './WorkbenchMonitor';
import { RoomLayout } from './RoomLayout';
import { useWorkbenchEditPersist } from '../hooks/useWorkbenchEditPersist';
import { useI18n } from '@renderer/store/useI18n';

export interface BoardRoomProps {
  onImportClick: () => void;
  onReplaceClick: () => void;
  /** 运行步骤2（抽帧 / 视觉描述） */
  onRunStep: () => Promise<void> | void;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * 旧版画面描述兼容：历史数据把运镜甩在景别括号外（`【特写】/移 动作…`），
 * 这里只在显示时并回括号内（`【特写/移】动作…`），不改库内原文（仅编辑该行时才回写）。
 * 新跑的步骤2 已在生成端修正，不再出现裸 `/移`。
 */
const normalizeShotTag = (text: string) =>
  (text || '')
    .replace(/【([^】]*)】\/(固定|推|拉|摇|移)/g, '【$1/$2】')
    .replace(/^\/(固定|推|拉|摇|移)/, '[$1]');

export const BoardRoom: React.FC<BoardRoomProps> = ({ onImportClick, onReplaceClick, onRunStep }) => {
  const { t } = useI18n();
  const shots = useProjectStore((s) => s.shots);
  const vlmFrames = useStep2Store((s) => s.vlmFrames);
  const updateVlmDescription = useStep2Store((s) => s.updateVlmDescription);
  const selectItem = useEditorStore((s) => s.selectItem);
  const step2Running = usePipelineStore((s) => s.stepStatuses[1] === 'running');
  /** 画面描述人工修订：防抖 touchArtifact('2') + 落库（与经典步骤2 同口径） */
  const editPersist = useWorkbenchEditPersist('2');

  /** 帧 → 原始下标，供描述回写 */
  const frameIndexById = useMemo(() => {
    const map = new Map<string, number>();
    vlmFrames.forEach((_, index) => map.set(`vlm_${index}`, index));
    return map;
  }, [vlmFrames]);

  const blocks = useMemo<DocBlock[]>(() => {
    if (vlmFrames.length === 0) return [];

    const indexed = vlmFrames.map((frame, index) => ({ frame, index }));

    // 有步骤2 镜头边界：按镜头时间窗分块
    if (shots.length > 0) {
      return shots.map((shot, si) => {
        const startMs = Math.max(0, (shot.start || 0) * 1000);
        const endMs = Math.max(startMs, (shot.end || 0) * 1000);
        const inShot = indexed.filter(({ frame }) => {
          const t = typeof frame.timeMs === 'number' ? frame.timeMs : null;
          if (t === null) return false;
          return t >= startMs && t < endMs;
        });
        return {
          id: `shot_${shot.id || si}`,
          prefix: `S${pad2(si + 1)}`,
          thumb: inShot[0]?.frame.url,
          lines: inShot.map(({ frame, index }) => ({
            id: `vlm_${index}`,
            text: normalizeShotTag(frame.description || '') || t['workbench.board.noDesc'],
            editable: true,
            timeLabel: formatTime(shot.start || 0),
          })),
        };
      }).filter((block) => block.lines.length > 0);
    }

    // 无镜头边界时：一帧一段兜底
    return indexed.map(({ frame, index }, i) => ({
      id: `frame_${i}`,
      prefix: `F${pad2(i + 1)}`,
      thumb: frame.url,
      lines: [
        {
          id: `vlm_${index}`,
          text: normalizeShotTag(frame.description || '') || t['workbench.board.noDesc'],
          editable: true,
        },
      ],
    }));
  }, [shots, vlmFrames, t]);

  return (
    <RoomLayout
      initialMonitorRatio={0.5}
      docHead={
        <div className="h-[34px] shrink-0 flex items-center px-2.5">
          <span className="font-mono text-[12px] text-muted-foreground truncate">
            {t['workbench.board.shotsCount'].replace('{count}', String(shots.length))}
          </span>
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => void onRunStep()}
              disabled={step2Running}
              className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[13px] text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none disabled:opacity-60 disabled:cursor-not-allowed"
              title={t['workbench.board.runTitle']}
            >
              {step2Running ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
              {step2Running
                ? t['workbench.board.running']
                : blocks.length > 0
                  ? t['workbench.board.rerun']
                  : t['workbench.board.generate']}
            </button>
          </div>
        </div>
      }
      doc={
        /** 直接交给 DocView：它自身是 h-full + overflow-y-auto 的滚动容器，
         *  外面再包一层非 flex 容器会让高度退化成内容高度，导致整页无法滚动 */
        <DocView
          blocks={blocks}
          emptyText={t['workbench.board.empty']}
          onCommit={(lineId, text) => {
            const index = frameIndexById.get(lineId);
            if (index === undefined) return;
            useProjectStore.getState().saveSnapshot();
            updateVlmDescription(index, text);
            editPersist.schedule();
          }}
          onLineClick={(lineId) => {
            const index = frameIndexById.get(lineId);
            const timeMs = index === undefined ? undefined : vlmFrames[index]?.timeMs;
            if (typeof timeMs !== 'number') return;
            /** 选中所在镜头，属性栏回填该镜头属性 */
            const sec = timeMs / 1000;
            const hitShot = shots.find((shot) => sec >= (shot.start || 0) && sec < (shot.end || 0));
            if (hitShot) selectItem(hitShot.id, 'shot');
            const st = usePlayerStore.getState();
            const target = Math.max(0, timeMs / 1000);
            st.setCurrentTime(target);
            st.seek(target);
          }}
        />
      }
      monitor={<WorkbenchMonitor onImportClick={onImportClick} onReplaceClick={onReplaceClick} />}
    />
  );
};

export default BoardRoom;
