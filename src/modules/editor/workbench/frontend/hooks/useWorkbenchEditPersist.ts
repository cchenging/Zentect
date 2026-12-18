// Module: editor/workbench/frontend/hooks/useWorkbenchEditPersist
// 工作台人工修订统一落库：防抖后 touchArtifact（产物版本 rev+1、下游过期）并 persistProjectSnapshot。
// 与经典界面口径一致：画面描述编辑 → '2'，解说文案编辑 → '3'，匹配人工调整 → '5'。

import { useCallback, useEffect, useRef } from 'react';
import { touchArtifact } from '@modules/editor/shell/utils/pipelineArtifactState';
import { persistProjectSnapshot } from '@modules/editor/shell/utils/persistSnapshot';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import type { ArtifactKey } from '@modules/editor/shell/utils/pipelineArtifactMeta';

export function useWorkbenchEditPersist(key: ArtifactKey, delay = 800) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef(false);

  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!pendingRef.current) return;
    pendingRef.current = false;
    const pid = useProjectStore.getState().projectId;
    void (async () => {
      try {
        await touchArtifact(key);
        if (pid) await persistProjectSnapshot(pid);
      } catch (e) {
        console.warn(`[工作台] 产物 ${key} 人工修订落库失败:`, e);
      }
    })();
  }, [key]);

  const schedule = useCallback(() => {
    pendingRef.current = true;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      flush();
    }, delay);
  }, [flush, delay]);

  /** 立即落库（用于确认/加入成片等一次性操作） */
  const flushNow = useCallback(async () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingRef.current = false;
    const pid = useProjectStore.getState().projectId;
    try {
      await touchArtifact(key);
      if (pid) await persistProjectSnapshot(pid);
    } catch (e) {
      console.warn(`[工作台] 产物 ${key} 立即落库失败:`, e);
    }
  }, [key]);

  useEffect(() => () => {
    flush();
  }, [flush]);

  return { schedule, flush, flushNow };
}
