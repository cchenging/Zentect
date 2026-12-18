// Module: editor/workbench/frontend/components/RoomLayout
// 房间内布局：严格对齐原型 workbench-v4 的 wa-top。
//   · 文稿在左（order 1，flex），播放器在右（order 3，可拖拽调整宽度）；
//   · 中间 7px 分隔条，拖拽改播放器宽度，范围 340px ~ 容器 66%；
//   · 不使用 glass-card，外层统一面板由 WorkbenchShell 提供。

import React, { useCallback, useRef, useState } from 'react';
import { useI18n } from '@renderer/store/useI18n';

export interface RoomLayoutProps {
  /** 左侧文稿区 */
  doc: React.ReactNode;
  /** 右侧播放器 / 监看区 */
  monitor: React.ReactNode;
  /** 播放器初始宽度占比（0~1），原型：原声/分镜/成片 0.5，剧本 0.4 */
  initialMonitorRatio?: number;
  /** 文稿上方的 34px 计数/工具行 */
  docHead?: React.ReactNode;
}

const SPLITTER_WIDTH = 7;

export const RoomLayout: React.FC<RoomLayoutProps> = ({
  doc,
  monitor,
  initialMonitorRatio = 0.5,
  docHead,
}) => {
  const { t } = useI18n();
  const [monitorRatio, setMonitorRatio] = useState(initialMonitorRatio);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ startX: number; startRatio: number; hostWidth: number } | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      dragRef.current = {
        startX: e.clientX,
        startRatio: monitorRatio,
        hostWidth: hostRef.current?.clientWidth || window.innerWidth,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [monitorRatio],
  );

  const handlePointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const next = drag.startRatio - (e.clientX - drag.startX) / Math.max(1, drag.hostWidth);
    setMonitorRatio(Math.min(Math.max(0.3, next), 0.66));
  }, []);

  const handlePointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  return (
    <div ref={hostRef} className="flex-1 min-h-0 min-w-0 flex">
      {/* 文案在左 */}
      <div className="flex-1 min-w-[280px] min-h-0 flex flex-col">
        {docHead}
        <div className="flex-1 min-h-0">{doc}</div>
      </div>

      {/* 分隔条 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t['workbench.room.splitterAria']}
        className="relative shrink-0 cursor-col-resize touch-none z-10"
        style={{ width: SPLITTER_WIDTH }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
      />

      {/* 播放器在右 */}
      <div
        className="shrink-0 min-h-0 flex flex-col"
        style={{ width: `calc(${(monitorRatio * 100).toFixed(2)}% - 4px)` }}
      >
        {monitor}
      </div>
    </div>
  );
};

export default RoomLayout;
