// 输入区：文本输入 + 拖拽视频暂存（拖拽与文本输入互不干扰）
import React, { useState } from 'react';

const VIDEO_EXT = /\.(mp4|mov|mkv|avi|wmv|flv|webm|m4v|ts|mts|m2ts)$/i;

interface ComposerInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  onDropPaths: (paths: string[]) => void;
}

export const ComposerInput: React.FC<ComposerInputProps> = ({ value, onChange, disabled, onDropPaths }) => {
  const [dragging, setDragging] = useState(false);

  const handleDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    setDragging(false);
    if (disabled) return;
    const paths = Array.from(e.dataTransfer.files)
      .map((file) => {
        try {
          return window.api.system.getPathForFile(file);
        } catch {
          return (file as File & { path?: string }).path || '';
        }
      })
      .filter((p) => !!p && VIDEO_EXT.test(p));
    if (paths.length > 0) onDropPaths(paths);
  };

  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      placeholder="拖入视频文件，或点击上传视频开始你的创作之旅。"
      className={`flex-1 min-w-0 min-h-[108px] p-1 pt-2 pr-[34px] rounded-xl border-none outline-none resize-none bg-transparent text-[14px] leading-[1.7] text-foreground placeholder:text-muted-foreground focus:placeholder:text-transparent transition-colors ${
        dragging ? 'ring-1 ring-accent/50 bg-accent/5' : ''
      }`}
    />
  );
};
