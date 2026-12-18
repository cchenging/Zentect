// 首页输入框右上角：动态效果（其余粒子）选择 + 强度档位（对齐原型 .cmp-fx / .pop-fx-lv）
import React from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover';

const FX_ICONS: Record<string, React.ReactNode> = {
  dandelion: (
    <svg className="w-[17px] h-[17px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
      <path d="M12 21v-7" />
      <circle cx="12" cy="9" r="1.6" />
      <path d="M12 7.4V4M10.6 8l-2-2M13.4 8l2-2M10.4 9.6l-2.8-.8M13.6 9.6l2.8-.8M11 10.5l-1.2 3M13 10.5l1.2 3" />
    </svg>
  ),
  stardust: (
    <svg className="w-[17px] h-[17px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
    </svg>
  ),
  dust: (
    <svg className="w-[17px] h-[17px]" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="7" cy="9" r="1.4" />
      <circle cx="15" cy="7" r="1" />
      <circle cx="12" cy="14" r="1.7" />
      <circle cx="18" cy="16" r="1.1" />
      <circle cx="6" cy="17" r="1" />
    </svg>
  ),
  firefly: (
    <svg className="w-[17px] h-[17px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6}>
      <circle cx="12" cy="12" r="2.6" />
      <path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2" />
    </svg>
  ),
  snow: (
    <svg className="w-[17px] h-[17px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round">
      <path d="M12 2v20M3.5 7l17 10M20.5 7l-17 10" />
      <path d="M12 5.5 9.8 7.4M12 5.5l2.2 1.9M12 18.5l-2.2-1.9M12 18.5l2.2-1.9" />
    </svg>
  ),
  none: (
    <svg className="w-[17px] h-[17px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  ),
};

const EFFECT_OPTIONS = [
  { id: 'dandelion', label: '蒲公英' },
  { id: 'stardust', label: '星空' },
  { id: 'dust', label: '微尘' },
  { id: 'firefly', label: '萤火' },
  { id: 'snow', label: '雪花' },
  { id: 'none', label: '关闭' },
];

const INTENSITY_LEVELS = [
  { label: '弱', value: 0.6 },
  { label: '中', value: 1 },
  { label: '强', value: 1.5 },
];

const CARD_BASE =
  'flex flex-col items-center justify-center gap-[7px] w-[62px] px-1 pt-[9px] pb-[7px] rounded-[9px] text-[11px] leading-tight text-center text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer outline-none';

interface EffectMenuProps {
  /** 当前粒子预设 id */
  current: string;
  intensity: number;
  onChange: (presetId: string) => void;
  onIntensityChange: (value: number) => void;
}

export const EffectMenu: React.FC<EffectMenuProps> = ({ current, intensity, onChange, onIntensityChange }) => {
  const currentName = EFFECT_OPTIONS.find((o) => o.id === current)?.label || '蒲公英';

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="动态效果"
          title={`动态效果 · ${currentName}`}
          onClick={(e) => e.stopPropagation()}
          className="absolute top-2.5 right-2.5 z-[2] grid place-items-center w-[26px] h-[26px] rounded-[7px] text-muted-foreground opacity-60 hover:opacity-100 hover:bg-muted hover:text-foreground data-[state=open]:opacity-100 data-[state=open]:bg-muted data-[state=open]:text-foreground transition-all cursor-pointer outline-none"
        >
          <svg
            className="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.13-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.13a.5.5 0 0 1 .96 0L14.06 8.5a2 2 0 0 0 1.44 1.44l6.13 1.58a.5.5 0 0 1 0 .96l-6.13 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.13a.5.5 0 0 1-.96 0Z" />
            <path d="M19.5 3.4v3.2M21.1 5h-3.2M4.2 17.4v2.4M5.4 18.6H3" />
          </svg>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-auto p-2.5 rounded-[14px] border-border bg-popover/95 backdrop-blur-xl shadow-2xl"
      >
        <div className="px-1 pb-2 text-[11px] text-muted-foreground">动态效果 · 输入框背景</div>
        <div className="flex gap-0.5">
          {EFFECT_OPTIONS.map((o) => (
            <button
              key={o.id}
              type="button"
              title={o.label}
              onClick={() => onChange(o.id)}
              className={`${CARD_BASE} ${current === o.id ? 'bg-muted text-foreground' : ''}`}
            >
              <span className="grid place-items-center h-6">{FX_ICONS[o.id]}</span>
              <span>{o.label}</span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 mt-1.5 pt-2 px-1 border-t border-border">
          <span className="mr-0.5 text-[11px] text-muted-foreground">强度</span>
          {INTENSITY_LEVELS.map((lv) => (
            <button
              key={lv.label}
              type="button"
              onClick={() => onIntensityChange(lv.value)}
              className={`h-[22px] px-2 rounded-md text-[11px] leading-none transition-colors cursor-pointer outline-none ${
                Math.abs(intensity - lv.value) < 0.01
                  ? 'bg-muted text-foreground'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              {lv.label}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
};
