/**
 * useAutoPilotStore — 工作台 Auto-Pilot（全自动推进）状态
 *
 * @description
 * 只记录「开关 / 防循环计数 / 暂停原因」，不存任何产物。
 * 该跑哪一步由产物版本模型（evaluateProjectArtifacts）实时判定，
 * 避免在此重复维护一份"步骤完成度"造成两套真源。
 *
 * 语义：
 *   · off  — 手动模式（默认），只有导入时的步骤1 自动入队；
 *   · full — 空闲即自动推进到下一步（1→2→3→4→5），全部有效后停在成片预览；
 *   · pausedReason 非空 = 已暂停（失败 / 连续重跑超限），需用户「继续」或手动执行。
 */

import { create } from 'zustand';

export type AutoPilotMode = 'off' | 'full';

/** 同一环节连续自动重跑的硬上限：超过即暂停，等人介入（防输入反复变化导致死循环烧钱） */
export const AUTO_PILOT_MAX_RUNS = 2;

interface AutoPilotStore {
  mode: AutoPilotMode;
  pausedReason: string | null;
  /** 每个步骤本轮自动启动次数（用户手动执行时清零） */
  autoRuns: Record<number, number>;

  /** 切换模式：同时清空暂停与计数，切回 full 可立即续跑 */
  setMode: (mode: AutoPilotMode) => void;
  pause: (reason: string) => void;
  /** 用户「继续」：清暂停 + 清计数 */
  resume: () => void;
  /** 用户手动执行某步：只清计数，不动暂停/开关 */
  resetCounts: () => void;
  /** 记一次自动启动并返回累计次数 */
  noteAutoRun: (step: number) => number;
  reset: () => void;
}

export const useAutoPilotStore = create<AutoPilotStore>()((set, get) => ({
  mode: 'off',
  pausedReason: null,
  autoRuns: {},

  setMode: (mode) => set({ mode, pausedReason: null, autoRuns: {} }),
  pause: (reason) => set({ pausedReason: reason }),
  resume: () => set({ pausedReason: null, autoRuns: {} }),
  resetCounts: () => set({ autoRuns: {} }),
  noteAutoRun: (step) => {
    const next = (get().autoRuns[step] || 0) + 1;
    set((s) => ({ autoRuns: { ...s.autoRuns, [step]: next } }));
    return next;
  },
  reset: () => set({ mode: 'off', pausedReason: null, autoRuns: {} }),
}));
