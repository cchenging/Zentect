// Module: editor/shell/frontend/components/UiVariantSwitch
// 经典编辑器 ↔ 新版工作台 的界面切换控件。
// 由壳层挂载（经典模式浮于 TopBar 中部空白拖拽区；工作台模式放在自绘头部右侧），不侵入旧 TopBar。

import React from 'react';
import { useUiVariantStore, type UiVariant } from '@modules/editor/stores/useUiVariantStore';

const OPTIONS: { key: UiVariant; label: string; title: string }[] = [
  { key: 'classic', label: '经典', title: '切换到经典 5 步编辑器（旧版）' },
  { key: 'workbench', label: '工作台', title: '切换到新版工作台' },
];

export const UiVariantSwitch: React.FC<{ className?: string }> = ({ className = '' }) => {
  const variant = useUiVariantStore((s) => s.variant);
  const setVariant = useUiVariantStore((s) => s.setVariant);

  return (
    <div
      className={`flex items-center gap-0.5 bg-bg-secondary/90 backdrop-blur border border-border/50 rounded-full p-[2px] shadow-sm [-webkit-app-region:no-drag] ${className}`}
    >
      {OPTIONS.map((opt) => {
        const active = variant === opt.key;
        return (
          <button
            key={opt.key}
            onClick={() => setVariant(opt.key)}
            title={opt.title}
            className={`h-6 px-2.5 rounded-full text-[11px] font-medium transition-colors cursor-pointer outline-none ${
              active ? 'bg-accent text-background shadow-sm' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
};
