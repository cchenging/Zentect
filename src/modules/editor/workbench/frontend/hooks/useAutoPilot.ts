// Module: editor/workbench/frontend/hooks/useAutoPilot
// Auto-Pilot 推进器：把「产物是否有效」变成「自动执行下一步」。
//
// 设计约束（与产品约定一致）：
//   · 依赖判定只用产物版本模型（evaluateProjectArtifacts），不另存完成度；
//   · 已完成但输入指纹变化（stale）⇒ 自动回补；
//   · 失败 / 连续自动重跑超限 ⇒ 暂停并通知，由人介入；
//   · 用户正在输入（contenteditable/input）时不抢占焦点、不切房间；
//   · 导出永不自动，跑完全部有效后停在成片预览。

import { useEffect, useRef } from 'react';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { AUTO_PILOT_MAX_RUNS, useAutoPilotStore } from '@modules/pipeline/stores/useAutoPilotStore';
import { evaluateProjectArtifacts } from '@modules/editor/shell/utils/pipelineArtifactState';
import { useI18n } from '@renderer/store/useI18n';

export interface UseAutoPilotOptions {
  /** 执行指定步骤（内部自行 setCurrentStep + startCurrentStep） */
  runStep: (step: number) => void | Promise<void>;
  /** 自动进入某步骤时同步房间，让成果跟随可见 */
  onStepStart?: (step: number) => void;
  /** 全部步骤产物有效：停在成片预览 */
  onFinished?: () => void;
}

/** 用户是否正在输入：此时不抢占焦点、不自动切房间 */
function isUserEditing(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

export function useAutoPilot({ runStep, onStepStart, onFinished }: UseAutoPilotOptions) {
  const { t } = useI18n();
  const mode = useAutoPilotStore((s) => s.mode);
  const pausedReason = useAutoPilotStore((s) => s.pausedReason);
  const pipelineRunning = usePipelineStore((s) => s.pipelineRunning);
  const hydrationStatus = usePipelineStore((s) => s.hydrationStatus);
  const stepStatuses = usePipelineStore((s) => s.stepStatuses);
  const pipelineError = usePipelineStore((s) => s.pipelineError);

  /** 只在「刚刚失败」时暂停：避免历史 failed 状态永久卡住自动模式 */
  const prevStatusesRef = useRef<string[]>(stepStatuses);
  /** 本轮自动推进是否真的跑过步骤：只有跑过才在收尾时切到成片，避免无端抢房间 */
  const hadWorkRef = useRef(false);
  useEffect(() => {
    const prev = prevStatusesRef.current;
    prevStatusesRef.current = [...stepStatuses];
    if (mode !== 'full') return;
    const failedIndex = stepStatuses.findIndex((st, i) => st === 'failed' && prev[i] !== 'failed');
    if (failedIndex < 0) return;
    useAutoPilotStore
      .getState()
      .pause(
        pipelineError ||
          t['workbench.autopilot.failed'].replace('{step}', String(failedIndex + 1)),
      );
  }, [stepStatuses, pipelineError, mode, t]);

  useEffect(() => {
    if (mode !== 'full' || pausedReason || pipelineRunning) return;
    if (hydrationStatus !== 'READY') return;

    const timer = window.setTimeout(() => {
      /** 回调内重新取最新状态，避免闭包旧值导致重复入队 */
      const ps = usePipelineStore.getState();
      const auto = useAutoPilotStore.getState();
      if (ps.pipelineRunning || auto.mode !== 'full' || auto.pausedReason) return;
      if (isUserEditing()) return;

      /** 没有视频素材的空白项目不参与自动推进 */
      const hasVideo = useProjectStore.getState().mediaItems.some((m) => m.type === 'video');
      if (!hasVideo) return;

      const statuses = ps.stepStatuses;
      const next = evaluateProjectArtifacts().find(({ key, state }) => {
        const status = statuses[Number(key) - 1];
        if (status === 'failed') return true;
        if (status !== 'completed') return true;
        /** 已完成但输入指纹变化（上游改过）⇒ 自动回补 */
        return state === 'stale';
      });

      if (!next) {
        if (hadWorkRef.current) {
          hadWorkRef.current = false;
          onFinished?.();
        }
        return;
      }

      const step = Number(next.key);
      hadWorkRef.current = true;
      if (auto.noteAutoRun(step) > AUTO_PILOT_MAX_RUNS) {
        auto.pause(
          t['workbench.autopilot.loopPaused']
            .replace('{step}', String(step))
            .replace('{max}', String(AUTO_PILOT_MAX_RUNS)),
        );
        return;
      }

      console.info(`[AutoPilot] 自动执行步骤${step} state=${next.state} status=${statuses[step - 1]}`);
      onStepStart?.(step);
      void runStep(step);
    }, 900);

    return () => window.clearTimeout(timer);
  }, [mode, pausedReason, pipelineRunning, hydrationStatus, stepStatuses, runStep, onStepStart, onFinished, t]);
}
