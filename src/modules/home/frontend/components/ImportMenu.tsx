// 参数行最左：上传入口（上传视频 / 上传文件夹）
import React, { useState } from 'react';
import { FolderOpen, Plus, Upload } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover';

interface ImportMenuProps {
  disabled?: boolean;
  onPickFiles: () => void;
  onPickFolder: () => void;
}

export const ImportMenu: React.FC<ImportMenuProps> = ({ disabled, onPickFiles, onPickFolder }) => {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="上传"
          title="上传视频 / 上传文件夹"
          disabled={disabled}
          className="grid place-items-center w-7 h-7 rounded-[7px] text-muted-foreground hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer outline-none"
        >
          <Plus size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-auto min-w-[212px] p-1.5 rounded-[14px] border-border bg-popover/95 backdrop-blur-xl shadow-2xl"
      >
        <button
          type="button"
          onClick={() => { setOpen(false); onPickFiles(); }}
          className="flex w-full items-center gap-2.5 h-9 px-2.5 rounded-lg text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer outline-none"
        >
          <Upload size={15} className="shrink-0" />
          <span className="flex-1 text-left">上传视频</span>
          <span className="text-[10px] text-muted-foreground/60">可多选</span>
        </button>
        <button
          type="button"
          onClick={() => { setOpen(false); onPickFolder(); }}
          className="flex w-full items-center gap-2.5 h-9 px-2.5 rounded-lg text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer outline-none"
        >
          <FolderOpen size={15} className="shrink-0" />
          <span className="flex-1 text-left">上传文件夹</span>
          <span className="text-[10px] text-muted-foreground/60">自动扫描视频</span>
        </button>
      </PopoverContent>
    </Popover>
  );
};
