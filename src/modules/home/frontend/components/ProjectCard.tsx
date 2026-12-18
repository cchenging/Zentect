// 📁 路径：src/modules/home/frontend/components/ProjectCard.tsx
import React, { useState, useEffect } from 'react';
import { Film } from 'lucide-react';
import type { ProjectRecord } from '../../types';
import { AppIcon } from '@renderer/components/app-icon';
import { useI18n } from '@renderer/store/useI18n';
import { formatDurationStandard } from '@renderer/utils/timeUtils';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@renderer/components/ui/dropdown-menu';

interface ProjectCardProps {
  project: ProjectRecord;
  onClick: (id: string) => void;
  onRename: (proj: ProjectRecord) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string, name: string) => void;
  /** 🎬 P3-3 关联剧集回调 */
  onBindShow: (proj: ProjectRecord) => void;
}

/**
 * 按字符宽度智能截断
 * 中文字符宽度为 2，英文为 1
 * 取前一半宽度 + 后一半宽度的字符，超出用 .. 连接
 */
const truncateMiddleSmart = (text: string, maxCharWidth = 28) => {
  if (!text) return '';
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    total += text.charCodeAt(i) > 255 ? 2 : 1;
  }
  if (total <= maxCharWidth) return text;
  // 头部取 maxCharWidth 的一半宽度
  const targetHalf = maxCharWidth / 2;

  let front = '';
  let currentLen = 0;
  for (let i = 0; i < text.length; i++) {
    const charLen = text.charCodeAt(i) > 255 ? 2 : 1;
    if (currentLen + charLen > Math.ceil(targetHalf)) break;
    front += text[i];
    currentLen += charLen;
  }

  let back = '';
  currentLen = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const charLen = text.charCodeAt(i) > 255 ? 2 : 1;
    if (currentLen + charLen > Math.floor(targetHalf)) break;
    back = text[i] + back;
    currentLen += charLen;
  }

  return `${front}..${back}`;
};

const formatBytes = (bytes?: number) => {
  if (bytes === undefined || bytes === null || isNaN(bytes)) return '-- MB';
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
};

/** 步骤5 状态 → 角标文案（states 来自 metadata.stepStatuses[4]：idle / running / completed / failed） */
const STEP5_STATE_TITLES: Record<string, string> = {
  completed: '已完成',
  running: '处理中',
  failed: '处理失败',
  idle: '未开始',
};

export const ProjectCard: React.FC<ProjectCardProps> = ({ project, onClick, onRename, onDuplicate, onDelete, onBindShow }) => {
  const { t } = useI18n();
  const [imgError, setImgError] = useState(false);
  const [isLoaded, setIsLoaded] = useState(false);

  // 🔧 修复 P2：防御性转换，应对后端漏转 magic URL 的情况
  //   后端 getList() 已做转换，但若 coverPath 为裸相对路径，getSafeMediaUrl 会兜底转 magic URL
  const coverUrl = getSafeMediaUrl(project.coverPath) || '';
  const displayName = truncateMiddleSmart(project.name);
  // 四态：已完成 / 处理中 / 处理失败 / 未开始。此前只有「已完成 vs 其他」两态，
  // 导致处理中与失败都显示同一个时钟图标，无法区分。
  const step5State = ['completed', 'running', 'failed'].includes(project.step5Status || '')
    ? (project.step5Status as string)
    : 'idle';

  // 🎬 封面路径变化时重置加载状态,触发渐现过渡
  // 配合 cache-busting ?t=timestamp,新封面加载完成后淡入,旧封面不闪烁
  useEffect(() => {
    setImgError(false);
    setIsLoaded(false);
  }, [project.coverPath]);

  return (
    // 项目卡：图片铺满 + 底部遮罩（对齐原型 .pcard），名称与元信息压在封面上
    <div
      className="group relative w-full aspect-[16/10] shrink-0 cursor-pointer overflow-hidden rounded-[14px] bg-bg-tertiary transition-all duration-300 [-webkit-app-region:no-drag]"
      onClick={() => onClick(project.id)}
    >
      {coverUrl && !imgError ? (
        // 🎬 渐现过渡:opacity-0 → opacity-100,onLoad 触发,避免封面切换闪烁
        <img
          src={coverUrl}
          alt={project.name}
          onLoad={() => setIsLoaded(true)}
          onError={() => setImgError(true)}
          className={`absolute inset-0 w-full h-full object-cover transition-all duration-500 ease-out group-hover:scale-105 ${
            isLoaded ? 'opacity-100' : 'opacity-0'
          }`}
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-muted/50 to-muted">
          <AppIcon name="Video" size={28} className="text-muted-foreground/30" />
        </div>
      )}

      {/* 底部遮罩：从 45% 起压暗，保证白色标题可读 */}
      <div className="absolute inset-0 bg-gradient-to-b from-transparent via-transparent to-black/85 pointer-events-none" />

      {/* 项目状态角标 — 四态共用 14px 细圈，仅图标与颜色不同；无底色，靠投影保证亮封面可读 */}
      <div className="absolute top-1.5 right-1.5 z-[2]">
        <div
          title={STEP5_STATE_TITLES[step5State]}
          className="w-[22px] h-[22px] flex items-center justify-center drop-shadow-[0_1px_2px_rgba(0,0,0,0.55)]"
        >
            {step5State === 'completed' && (
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="text-success">
                <circle cx="7" cy="7" r="5.2" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.55"/>
                <path d="M4.4 7.2L6.3 9.1L9.7 5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            )}
            {step5State === 'running' && (
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="text-accent">
                <circle cx="7" cy="7" r="5.2" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.35"/>
                <path d="M7 1.8A5.2 5.2 0 0 1 12.2 7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
              </svg>
            )}
            {step5State === 'failed' && (
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="text-destructive">
                <circle cx="7" cy="7" r="5.2" stroke="currentColor" strokeWidth="1.2"/>
                <path d="M5.2 5.2L8.8 8.8M8.8 5.2L5.2 8.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
              </svg>
            )}
            {step5State === 'idle' && (
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="text-muted-foreground">
                <circle cx="7" cy="7" r="5.2" stroke="currentColor" strokeWidth="1.2"/>
                <path d="M7 4V7.1L9 8.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            )}
        </div>
      </div>

      {/* 悬停浮层：继续编辑 */}
      <div className="absolute inset-0 z-[2] flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none">
        <span className="h-7 px-3 inline-flex items-center rounded-full border border-white/25 bg-black/60 backdrop-blur-md text-[12px] font-medium text-white/95">
          继续编辑
        </span>
      </div>

      {/* 更多菜单：悬停出现，覆盖状态角标 */}
      <div className="absolute top-1 right-1 z-[3]" onClick={e => e.stopPropagation()}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              title={t.common?.more || '更多'}
              className="w-7 h-7 flex items-center justify-center bg-black/30 hover:bg-black/60 data-[state=open]:bg-black/70 backdrop-blur-md text-white/95 rounded-full border border-white/15 transition-all shadow-sm outline-none opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100"
            >
              <AppIcon name="MoreHorizontal" size={15} />
            </button>
          </DropdownMenuTrigger>

          <DropdownMenuContent align="start" sideOffset={8} className="w-32 z-50 rounded-xl shadow-xl border-border/50 bg-popover/95 backdrop-blur-xl">
            <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onRename(project); }} className="text-xs gap-2.5 py-2 cursor-pointer rounded-md">
              <AppIcon name="Edit" size={13} className="text-muted-foreground" />
              {t.common?.rename || '重命名'}
            </DropdownMenuItem>

            {/* 💥 修复防御：加入硬编码降级保护，绝不会再出现文字消失的情况 */}
            <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onDuplicate(project.id); }} className="text-xs gap-2.5 py-2 cursor-pointer rounded-md">
              <AppIcon name="Copy" size={13} className="text-muted-foreground" />
              {t.common?.duplicate || t.common?.copy || '创建副本'}
            </DropdownMenuItem>

            {/* 🎬 P3-3 关联剧集 */}
            <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onBindShow(project); }} className="text-xs gap-2.5 py-2 cursor-pointer rounded-md">
              <Film size={13} className="text-muted-foreground" />
              {project.showId ? `关联剧集（第 ${project.episodeNumber || '?'} 集）` : '关联剧集'}
            </DropdownMenuItem>

            <DropdownMenuSeparator className="bg-border/50" />

            <DropdownMenuItem onClick={(e) => { e.stopPropagation(); onDelete(project.id, project.name); }} className="text-xs text-destructive focus:text-destructive focus:bg-destructive/10 gap-2.5 py-2 cursor-pointer rounded-md">
              <AppIcon name="Trash2" size={13} />
              {t.common?.delete || '删除'}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* 底部信息：压在封面遮罩上，名称 + 大小 ● 时长 */}
      <div className="absolute left-3 right-3 bottom-3 z-[2] pointer-events-none">
        <span
          className="block w-full truncate text-[14px] font-semibold leading-tight text-white"
          title={project.name}
        >
          {displayName}
        </span>
        <div className="mt-0.5 flex items-center text-[12px] font-medium tracking-wide text-white/75">
          <span>{formatBytes(project.size)}</span>
          <span className="mx-1.5 text-[11px] text-white/40">●</span>
          <span>{formatDurationStandard(project.duration || 0)}</span>
        </div>
      </div>
    </div>
  );
};
