/**
 * useUiVariantStore — 编辑器界面变体（经典 5 步向导 / 新版工作台）
 *
 * @description
 * 只决定「挂载哪套界面外壳」，不持有任何业务数据：
 * 切换时 ClassicEditorView / WorkbenchShell 重新挂载，但 project / pipeline / step stores
 * 全部保持不变，因此数据不重载、不丢失。
 *
 * - 默认 classic（旧界面为默认入口，出问题可随时切回对照）
 * - 持久化：localStorage key `zentect.ui.variant`
 * - 强制覆盖：构建/调试时设置 VITE_ZENTECT_UI=classic|workbench，忽略本地历史选择
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type UiVariant = 'classic' | 'workbench';

const ENV_VARIANT: UiVariant | null = (() => {
  const raw = (import.meta.env.VITE_ZENTECT_UI as string | undefined)?.toLowerCase();
  return raw === 'classic' || raw === 'workbench' ? raw : null;
})();

interface UiVariantStore {
  variant: UiVariant;
  setVariant: (variant: UiVariant) => void;
  toggleVariant: () => void;
}

export const useUiVariantStore = create<UiVariantStore>()(
  persist(
    (set, get) => ({
      variant: ENV_VARIANT ?? 'classic',
      setVariant: (variant) => set({ variant }),
      toggleVariant: () => set({ variant: get().variant === 'classic' ? 'workbench' : 'classic' }),
    }),
    {
      name: 'zentect.ui.variant',
      version: 1,
      partialize: (s) => ({ variant: s.variant }),
      // 环境变量强制时覆盖本地历史选择，避免「设了 VITE_ZENTECT_UI 仍被 localStorage 顶掉」
      merge: (persisted, current) => ({
        ...current,
        ...(persisted as Partial<UiVariantStore> | undefined),
        ...(ENV_VARIANT ? { variant: ENV_VARIANT } : {}),
      }),
    },
  ),
);
