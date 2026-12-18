// 首页参数胶囊：扁平触发项 + 一排图示卡片弹层（对齐原型 .trig / .opt-card）
import React from 'react';
import type { LucideIcon } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover';

export interface ParamOption {
  key: string;
  label: string;
  icon: LucideIcon;
}

interface ParamMenuProps {
  title: string;
  /** 触发项左侧图标 */
  icon: LucideIcon;
  /** 当前值文案 */
  value: string;
  options: ParamOption[];
  onChange: (key: string) => void;
}

const CARD_BASE =
  'flex flex-col items-center justify-center gap-[7px] w-[62px] px-1 pt-[9px] pb-[7px] rounded-[9px] text-[11px] leading-tight text-center text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer outline-none';

export const ParamMenu: React.FC<ParamMenuProps> = ({ title, icon: Icon, value, options, onChange }) => (
  <Popover>
    <PopoverTrigger asChild>
      <button
        type="button"
        title={title}
        className="inline-flex items-center gap-[5px] h-7 px-[7px] rounded-[7px] text-[11px] leading-none text-muted-foreground hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground transition-colors cursor-pointer outline-none"
      >
        <Icon size={13} className="shrink-0 opacity-85" />
        <span>{title}</span>
      </button>
    </PopoverTrigger>
    <PopoverContent
      align="start"
      sideOffset={6}
      className="w-auto p-2.5 rounded-[14px] border-border bg-popover/95 backdrop-blur-xl shadow-2xl"
    >
      <div className="px-1 pb-2 text-[11px] text-muted-foreground">{title}</div>
      <div className="flex gap-0.5">
        {options.map((o) => {
          const OIcon = o.icon;
          const active = o.label === value;
          return (
            <button
              key={o.key}
              type="button"
              title={o.label}
              onClick={() => onChange(o.key)}
              className={`${CARD_BASE} ${active ? 'bg-muted text-foreground' : ''}`}
            >
              <span className="grid place-items-center h-6">
                <OIcon size={17} />
              </span>
              <span>{o.label}</span>
            </button>
          );
        })}
      </div>
    </PopoverContent>
  </Popover>
);
