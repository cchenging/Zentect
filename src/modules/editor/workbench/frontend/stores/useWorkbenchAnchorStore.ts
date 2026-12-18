// Module: editor/workbench/frontend/stores/useWorkbenchAnchorStore
// 原声文稿里的「插入视频」锚点：记录某条 ASR 行的某个字符位对应哪个视频/切片。
// 本期只做 UI 与内存记录，不写入 matchResults、不影响步骤5 与导出；
// 结构预留持久化（asrLineId / charIndex / mediaId / srcMs）。

import { create } from 'zustand';

export interface WorkbenchAnchor {
  id: string;
  /** 所属 ASR 行 id */
  lineId: string;
  /** 行内字符下标 */
  charIndex: number;
  /** 目标媒体 / 切片 id */
  mediaId?: string;
  /** 源时间（毫秒） */
  srcMs: number;
  /** 行内缩略图路径 */
  thumb?: string;
  /** 展示名 */
  label?: string;
}

interface WorkbenchAnchorState {
  anchors: WorkbenchAnchor[];
  addAnchor: (anchor: Omit<WorkbenchAnchor, 'id'>) => void;
  removeAnchor: (id: string) => void;
  clearAnchors: () => void;
}

let seq = 0;

export const useWorkbenchAnchorStore = create<WorkbenchAnchorState>((set) => ({
  anchors: [],
  addAnchor: (anchor) =>
    set((state) => ({
      anchors: [...state.anchors, { ...anchor, id: `anchor_${Date.now()}_${(seq += 1)}` }],
    })),
  removeAnchor: (id) => set((state) => ({ anchors: state.anchors.filter((a) => a.id !== id) })),
  clearAnchors: () => set({ anchors: [] }),
}));
