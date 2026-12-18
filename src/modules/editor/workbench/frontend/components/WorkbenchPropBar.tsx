// Module: editor/workbench/frontend/components/WorkbenchPropBar
// 工作台属性栏：选中镜头 / 素材后展示并可切换角色、语速，回填台词与提示。
// 结构与原型 workbench-v4 `.propbar` 对齐（高 34px、横向单行、选中项标题 + 属性芯片 + 提示）。

import React from 'react';
import { useEditorStore } from '@renderer/store/useStore';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { formatTime } from '@modules/editor/preview';
import { useI18n } from '@renderer/store/useI18n';

/** 镜头语速取值（落库值保持中文，展示文案走 i18n 映射） */
const SPEEDS = ['正常', '快', '慢'];
const SPEED_LABEL_KEY: Record<string, string> = {
  正常: 'workbench.prop.speed.normal',
  快: 'workbench.prop.speed.fast',
  慢: 'workbench.prop.speed.slow',
};
const pad2 = (n: number) => String(n).padStart(2, '0');

const Chip: React.FC<{ onClick?: () => void; title?: string; children: React.ReactNode }> = ({
  onClick,
  title,
  children,
}) => (
  <button
    onClick={onClick}
    title={title}
    className="shrink-0 h-[20px] px-1.5 rounded-[5px] border border-white/[0.08] bg-white/[0.04] text-[11px] text-foreground hover:border-white/20 hover:bg-white/[0.07] cursor-pointer outline-none"
  >
    {children}
  </button>
);

const Item: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[11px] text-fg-secondary">
    <span>{label}</span>
    {children}
  </span>
);

export const WorkbenchPropBar: React.FC = () => {
  const { t } = useI18n();
  const selectedItemId = useEditorStore((s) => s.selectedItemId);
  const selectedItemType = useEditorStore((s) => s.selectedItemType);
  const shots = useProjectStore((s) => s.shots);
  const roles = useProjectStore((s) => s.roles);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const updateShot = useProjectStore((s) => s.updateShot);
  const asrLines = useStep1Store((s) => s.asrLines);

  const shot =
    selectedItemType === 'shot' && selectedItemId ? shots.find((s) => s.id === selectedItemId) || null : null;
  const media =
    selectedItemType === 'media' && selectedItemId
      ? mediaItems.find((m) => m.id === selectedItemId) || null
      : null;

  if (!shot && !media) {
    return (
      <div className="shrink-0 h-[34px] flex items-center gap-3 px-3 border-t border-white/[0.06] bg-black/[0.08] overflow-x-auto [scrollbar-width:none]">
        <span className="text-[12px] font-semibold text-foreground whitespace-nowrap">
          {t['workbench.prop.empty']}
        </span>
        <span className="ml-auto text-[11px] text-fg-tertiary whitespace-nowrap">
          {t['workbench.prop.emptyHint']}
        </span>
      </div>
    );
  }

  if (media) {
    const duration = typeof media.duration === 'number' ? formatTime(Math.max(0, media.duration)) : '—';
    return (
      <div className="shrink-0 h-[34px] flex items-center gap-3 px-3 border-t border-white/[0.06] bg-black/[0.08] overflow-x-auto [scrollbar-width:none]">
        <span className="text-[12px] font-semibold text-foreground whitespace-nowrap truncate max-w-[220px]">
          {media.fileName || media.name || t['workbench.prop.mediaFallback']}
        </span>
        <Item label={t['workbench.prop.label.type']}>
          <b className="font-mono font-medium text-[11px] text-foreground">
            {media.type === 'video' ? t['workbench.prop.type.video'] : t['workbench.prop.type.audio']}
          </b>
        </Item>
        <Item label={t['workbench.prop.label.duration']}>
          <b className="font-mono font-medium text-[11px] text-foreground">{duration}</b>
        </Item>
        <span className="ml-auto text-[11px] text-fg-tertiary truncate" title={media.filePath}>
          {media.filePath || ''}
        </span>
      </div>
    );
  }

  const shotIndex = shots.findIndex((s) => s.id === shot!.id);
  const startSec = Math.max(0, shot!.start || 0);
  const endSec = Math.max(startSec, shot!.end || startSec);
  const duration = `${Math.max(0, Math.round((endSec - startSec) * 10) / 10)}s`;

  /** 角色芯片：未分配 → 角色列表循环 */
  const roleIds = roles.map((r) => r.id);
  const currentRoleIndex = shot!.roleId ? roleIds.indexOf(shot!.roleId) : -1;
  const currentRoleName =
    currentRoleIndex >= 0
      ? roles[currentRoleIndex]?.name || t['workbench.prop.unnamedRole']
      : t['workbench.prop.unassigned'];
  const cycleRole = () => {
    const nextIndex = currentRoleIndex + 1;
    const nextId = nextIndex >= 0 && nextIndex < roleIds.length ? roleIds[nextIndex] : undefined;
    updateShot(shot!.id, { roleId: nextId });
  };

  /** 语速芯片：读写镜头真实字段（updateShot 走防抖影子落库，重开项目保持） */
  const currentSpeed = ((shot as any).speed as string) || ((shot as any).audioEmotion as string) || '正常';
  const speedIndex = Math.max(0, SPEEDS.indexOf(currentSpeed));
  const cycleSpeed = () => {
    const next = SPEEDS[(speedIndex + 1) % SPEEDS.length];
    updateShot(shot!.id, { speed: next } as any);
  };

  const line = asrLines.find((l) => l.startMs / 1000 >= startSec && l.startMs / 1000 < endSec);
  const lineText = line?.text || shot!.text || shot!.aiText || t['workbench.prop.noLine'];
  const hint = shot!.visionText || shot!.text || '';

  return (
    <div className="shrink-0 h-[34px] flex items-center gap-3 px-3 border-t border-white/[0.06] bg-black/[0.08] overflow-x-auto [scrollbar-width:none]">
      <span className="text-[12px] font-semibold text-foreground whitespace-nowrap">
        S{pad2(shotIndex + 1)}
      </span>
      <Item label={t['workbench.prop.label.role']}>
        <Chip onClick={cycleRole} title={t['workbench.prop.roleChipTitle']}>
          {currentRoleName}
        </Chip>
      </Item>
      <Item label={t['workbench.prop.label.duration']}>
        <b className="font-mono font-medium text-[11px] text-foreground">{duration}</b>
      </Item>
      <Item label={t['workbench.prop.label.speed']}>
        <Chip onClick={cycleSpeed} title={t['workbench.prop.speedChipTitle']}>
          {SPEED_LABEL_KEY[SPEEDS[speedIndex]]
            ? t[SPEED_LABEL_KEY[SPEEDS[speedIndex]]]
            : SPEEDS[speedIndex]}
        </Chip>
      </Item>
      <Item label={t['workbench.prop.label.line']}>
        <b className="font-mono font-medium text-[11px] text-foreground max-w-[260px] truncate">
          {lineText}
        </b>
      </Item>
      <span className="ml-auto text-[11px] text-fg-tertiary truncate max-w-[240px]" title={hint}>
        {hint}
      </span>
    </div>
  );
};

export default WorkbenchPropBar;
