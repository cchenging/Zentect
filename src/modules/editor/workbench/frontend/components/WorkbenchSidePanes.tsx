// Module: editor/workbench/frontend/components/WorkbenchSidePanes
// 右侧一级菜单的 5 个非项目面板（素材 / 看片 / 编剧 / 播音 / 成片）。
// 结构对齐原型 workbench-v4 的 proj-pane：分组标题 + 参数行 + 命令按钮 + 列表。
// 列表/统计全部来自真实 store；参数类控件（抽帧、分离、风格包、音色等）当前保存在面板本地状态，
// 后续接入管线时只需把 setState 换成对应 store 的 action。

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { GitMerge, Trash2, X, ArrowUp, ArrowDown, ChevronLeft, ChevronRight, ChevronDown, Lock, Play, Square, Globe } from 'lucide-react';
import { IPC_CHANNELS } from '@modules/infra/ipc/IpcConstants';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useStep2Store } from '@modules/pipeline/stores/useStep2Store';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useStep5Store, type BgmTrack } from '@modules/pipeline/stores/useStep5Store';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { useEditorStore } from '@renderer/store/useStore';
import { useEditorNavStore } from '@modules/editor/stores/useEditorNavStore';
import { API } from '@renderer/api';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { persistProjectSnapshot } from '@modules/editor/shell/utils/persistSnapshot';
import { touchArtifact, markArtifactsStale } from '@modules/editor/shell/utils/pipelineArtifactState';
import { usePipelineOrchestrator } from '@modules/editor/shell/frontend/hooks/usePipelineOrchestrator';
import { useAutoPilotStore } from '@modules/pipeline/stores/useAutoPilotStore';
import { formatTime } from '@modules/editor/preview';
import { buildCutSegments, cutTotalMs } from '../types/cutPlayback';
import { ReplaceChunkModal, MatchPreviewModal } from './WorkbenchMatchModals';
import { useWorkbenchEditPersist } from '../hooks/useWorkbenchEditPersist';
import { useArtifactEvaluations } from '@modules/editor/shell/frontend/hooks/useArtifactEvaluations';
import { DENSITY_RATIO_BY_AUDIO_STRATEGY } from '../../../../../shared/types/entities/editor';
import {
  STYLE_PERSONAS,
  STYLE_PERSONA_BGM_PROFILE,
  STYLE_PERSONA_EDGE_VOICE,
  resolveStylePackPauseMs,
  resolveStylePackSubtitleTuning,
} from '../../../../../shared/types/entities/stylePack';
import { SCRIPT_STYLES } from '@modules/editor/shell/utils/pipelineConstants';
import { DENSITY_PRESET_CONFIG } from '../../../../../shared/contracts/capabilities';
import { useI18n } from '@renderer/store/useI18n';
import StoryboardPanel from '@modules/editor/storyboard/frontend/components/StoryboardPanel';

export type SidePaneKey = 'lib' | 'watch' | 'write' | 'voice' | 'export';

export interface WorkbenchSidePanesProps {
  pane: SidePaneKey;
  onOpenRoom: (room: 'asr' | 'writer' | 'script' | 'edit') => void;
  /** 运行指定步骤（配音等需要执行入口） */
  onRunStep?: (step: number) => void | Promise<void>;
}

const LOW_CONFIDENCE = 0.8;
const pad2 = (n: number) => String(n).padStart(2, '0');

/** 导出记录体积展示 */
const formatBytes = (bytes?: number): string => {
  if (!bytes || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

/** 导出记录时间展示（月-日 时:分） */
const formatRecordTime = (ts: number): string => {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 毫秒 → HH:MM:SS:FF（SMPTE 时间码，帧号按素材真实 fps 计算；与经典 OpEdTrimConfig 同口径） */
const formatSmpte = (ms: number, fps: number): string => {
  if (!ms || ms <= 0) return '00:00:00:00';
  const sec = ms / 1000;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const f = Math.floor((sec % 1) * fps);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(s)}:${p(f)}`;
};

/**
 * 时间码文本 → 秒数：与经典 OpEdTrimConfig 同口径，支持
 * HH:MM:SS:FF / MM:SS:FF / HH:MM:SS / MM:SS[.x] / 纯秒数 / 中文单位 / 英文单位；解析失败返回 NaN
 */
const parseTrimTimeStr = (raw: string, fps: number): number => {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (!s) return 0;
  if (/^\d{1,2}(:\d{1,2}){1,3}(\.\d+)?$/.test(s)) {
    const parts = s.split(':');
    const hasDot = parts.some((p) => p.includes('.'));
    if (parts.length === 4) {
      const [h, m, sec, fStr] = parts;
      const f = parseInt(fStr, 10) || 0;
      return parseInt(h, 10) * 3600 + parseInt(m, 10) * 60 + parseInt(sec, 10) + f / fps;
    }
    if (parts.length === 3) {
      if (hasDot) {
        const [h, m, secX] = parts;
        return parseFloat(h) * 3600 + parseFloat(m) * 60 + parseFloat(secX);
      }
      const last = parseInt(parts[2], 10);
      if (!isNaN(last) && last <= fps - 1) {
        const [m, sec, fStr] = parts;
        return parseInt(m, 10) * 60 + parseInt(sec, 10) + (parseInt(fStr, 10) || 0) / fps;
      }
      const [h, m, sec] = parts;
      return parseInt(h, 10) * 3600 + parseInt(m, 10) * 60 + parseInt(sec, 10);
    }
    const [m, secX] = parts;
    return parseFloat(m) * 60 + parseFloat(secX);
  }
  const cn = s.match(/^(\d+(?:\.\d+)?)分?(\d+(?:\.\d+)?)?秒?$/);
  if (cn) {
    const minPart = parseFloat(cn[1] || '0');
    const secPart = parseFloat(cn[2] || '0');
    if (s.includes('分')) return minPart * 60 + secPart;
    return secPart || minPart;
  }
  const en = s.match(/^(\d+(?:\.\d+)?)m(\d+(?:\.\d+)?)?s?$/);
  if (en) {
    const minPart = parseFloat(en[1] || '0');
    const secPart = parseFloat(en[2] || '0');
    if (s.includes('m')) return minPart * 60 + secPart;
    return secPart || minPart;
  }
  const pure = parseFloat(s);
  return isFinite(pure) ? pure : NaN;
};

/** 卡点契合度示意条百分比（与经典步骤5 beatFitPct 同口径） */
const beatFitPct = (fit?: string): number => {
  const v = (fit || '').trim().toLowerCase();
  if (v.includes('高') || v === 'high') return 92;
  if (v.includes('低') || v === 'low') return 60;
  return 80;
};
const beatFitHigh = (fit?: string): boolean => {
  const v = (fit || '').trim().toLowerCase();
  return v.includes('高') || v === 'high';
};

/** 处理队列显示名（与步骤1 子任务 key 对应） */
const QUEUE_LABELS = {
  frames: 'workbench.side.queue.frames',
  audio: 'workbench.side.queue.audio',
  whisper: 'workbench.side.queue.whisper',
  faces: 'workbench.side.queue.faces',
} as const;

/** Auto-Pilot 流水线视图（步骤号与管线一致） */
const PIPELINE_STEPS = [
  { step: 1, labelKey: 'workbench.side.pipeline.step1' },
  { step: 2, labelKey: 'workbench.side.pipeline.step2' },
  { step: 3, labelKey: 'workbench.side.pipeline.step3' },
  { step: 4, labelKey: 'workbench.side.pipeline.step4' },
  { step: 5, labelKey: 'workbench.side.pipeline.step5' },
] as const;

/** 人脸来源秒数：1fps 抽帧 frame_NNNNNNNN.jpg 序号即视频秒（与经典步骤1 角色卡片同口径） */
function parseFaceSeconds(face: any): number | undefined {
  const framePath = face?.frame || face?.frame_path || face?.framePath;
  if (!framePath) return undefined;
  const m = /frame_(\d+)\.jpg$/i.exec(String(framePath));
  return m ? parseInt(m[1], 10) : undefined;
}

/** 角色头像：avatarPath → representative → faces 首张有效人脸（兼容历史数据） */
function getRoleAvatar(role: any): string {
  const direct =
    role?.avatarPath || role?.avatar || role?.representative?.facePath || role?.representative?.face_path || '';
  if (direct && String(direct).trim()) return String(direct);
  const face = (role?.faces || []).find((x: any) => x && String(x.face_path || x.facePath || '').trim() !== '');
  return face ? String(face.face_path || face.facePath) : '';
}

/** 角色排序：自动命名角色按序号排前，其余保持原顺序（与经典步骤1 同口径） */
function sortRoles(roles: any[]): any[] {
  const autoIndex = (r: any): number => {
    const m = /角色_(\d+)/.exec(r?.name || '');
    return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
  };
  const seen = new Set<number>();
  const result: any[] = [];
  for (const r of roles) {
    const idx = autoIndex(r);
    if (idx !== Number.MAX_SAFE_INTEGER && seen.has(idx)) continue;
    if (idx !== Number.MAX_SAFE_INTEGER) seen.add(idx);
    result.push(r);
  }
  return result.sort((a, b) => autoIndex(a) - autoIndex(b));
}

function seekTo(ms: number) {
  const st = usePlayerStore.getState();
  const target = Math.max(0, ms / 1000);
  st.setCurrentTime(target);
  st.seek(target);
}

// ── 基础原子 ──────────────────────────────────────────────

const Sec: React.FC<{ title: string; meta?: React.ReactNode; children: React.ReactNode }> = ({
  title,
  meta,
  children,
}) => (
  <>
    <div className="flex items-center justify-between pt-[10px] pb-1.5 text-[12px]">
      <b className="font-semibold text-foreground">{title}</b>
      {meta != null && <span className="text-[11px] text-fg-secondary">{meta}</span>}
    </div>
    {children}
  </>
);

const KV: React.FC<{ label: string; value: React.ReactNode; onClick?: () => void; title?: string }> = ({
  label,
  value,
  onClick,
  title,
}) => {
  const cls = 'flex items-center justify-between gap-2 min-h-[28px] px-1 -mx-1 rounded-[4px] text-[11px]';
  const inner = (
    <>
      <span className="shrink-0 text-fg-secondary">{label}</span>
      <b className="min-w-0 truncate text-right font-normal text-foreground/90">{value}</b>
    </>
  );
  return onClick ? (
    <button onClick={onClick} title={title} className={`${cls} w-full hover:bg-white/[0.04] cursor-pointer outline-none`}>
      {inner}
    </button>
  ) : (
    <div className={cls} title={title}>
      {inner}
    </div>
  );
};

const Empty: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="px-1 py-3 text-[11px] leading-[1.6] text-fg-subtle">{children}</div>
);

const Row: React.FC<{ onClick?: () => void; title?: string; className?: string; children: React.ReactNode }> = ({
  onClick,
  title,
  className = '',
  children,
}) => (
  <button
    onClick={onClick}
    title={title}
    className={`w-full flex items-center gap-2 min-h-[28px] px-1 -mx-1 rounded-[4px] text-[11px] text-left hover:bg-white/[0.04] cursor-pointer outline-none ${className}`}
  >
    {children}
  </button>
);

/** 分段选择（原型 .seg） */
function Seg<T extends string>({
  value,
  options,
  onChange,
  className = '',
  disabled = false,
}: {
  value: T;
  options: { value: T; label: React.ReactNode }[];
  onChange: (v: T) => void;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <div className={`flex flex-wrap gap-1 mb-1 ${className} ${disabled ? 'opacity-40' : ''}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          onClick={() => !disabled && onChange(opt.value)}
          disabled={disabled}
          className={`h-[24px] px-2 rounded-[4px] text-[11px] transition-colors outline-none ${
            disabled ? 'cursor-not-allowed' : 'cursor-pointer'
          } ${
            value === opt.value
              ? 'bg-white/[0.10] text-foreground'
              : 'text-fg-secondary hover:bg-white/[0.05] hover:text-foreground'
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/** 数值步进（原型 .cfg 的 − 值 ＋） */
function Stepper({
  value,
  onChange,
  min = 0,
  max = 999,
  step = 1,
  suffix = '',
  width = 'w-[46px]',
  disabled = false,
}: {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
  width?: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const clamp = (v: number) => Math.max(min, Math.min(max, v));
  return (
    <span className={`inline-flex items-center gap-1 ${disabled ? 'opacity-40' : ''}`}>
      <button
        onClick={() => !disabled && onChange(clamp(value - step))}
        disabled={disabled}
        className={`w-[18px] h-[18px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.06] hover:text-foreground outline-none ${
          disabled ? 'cursor-not-allowed' : 'cursor-pointer'
        }`}
        aria-label={t['workbench.side.stepper.decrease']}
      >
        −
      </button>
      <i className={`${width} text-center font-mono not-italic text-[11px] text-foreground/90`}>
        {value}
        {suffix}
      </i>
      <button
        onClick={() => !disabled && onChange(clamp(value + step))}
        disabled={disabled}
        className={`w-[18px] h-[18px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.06] hover:text-foreground outline-none ${
          disabled ? 'cursor-not-allowed' : 'cursor-pointer'
        }`}
        aria-label={t['workbench.side.stepper.increase']}
      >
        ＋
      </button>
    </span>
  );
}

function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={`relative w-[26px] h-[14px] rounded-full transition-colors cursor-pointer outline-none ${
        on ? 'bg-foreground/85' : 'bg-white/[0.14]'
      }`}
    >
      <span
        className={`absolute top-[2px] w-[10px] h-[10px] rounded-full transition-all ${
          on ? 'left-[14px] bg-background' : 'left-[2px] bg-foreground/70'
        }`}
      />
    </button>
  );
}

function SField({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div className="flex items-center justify-between gap-2 min-h-[28px] text-[11px]">
      <span className="shrink-0 text-fg-secondary">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="max-w-[150px] h-[24px] px-1.5 rounded-[4px] bg-white/[0.05] text-[11px] text-foreground/90 outline-none cursor-pointer"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value} className="bg-bg-secondary text-foreground">
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

const Note: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mt-1 mb-1 text-[10px] leading-[1.6] text-fg-tertiary">{children}</div>
);

const ActionBtn: React.FC<{
  onClick?: () => void;
  disabled?: boolean;
  primary?: boolean;
  children: React.ReactNode;
}> = ({ onClick, disabled, primary, children }) => (
  <button
    onClick={onClick}
    disabled={disabled}
    className={`h-[26px] px-2 rounded-[4px] text-[11px] outline-none cursor-pointer disabled:opacity-35 disabled:cursor-default ${
      primary
        ? 'bg-foreground text-background font-medium hover:opacity-90'
        : 'bg-white/[0.05] text-foreground/85 hover:bg-white/[0.09] hover:text-foreground'
    }`}
  >
    {children}
  </button>
);

/** 圆形确认点（原型 .fc） */
const ConfirmDot: React.FC<{ on: boolean; onClick?: () => void; title: string }> = ({ on, onClick, title }) => (
  <button
    onClick={onClick}
    title={title}
    aria-pressed={on}
    className={`shrink-0 w-[15px] h-[15px] rounded-full border grid place-items-center text-[9px] cursor-pointer outline-none ${
      on ? 'border-foreground bg-foreground text-background' : 'border-white/25 text-transparent hover:border-white/45'
    }`}
  >
    ✓
  </button>
);

// ── 素材（lib） ───────────────────────────────────────────

const LibPane: React.FC<{
  onOpenRoom: WorkbenchSidePanesProps['onOpenRoom'];
  /** 运行 / 重跑指定步骤（流水线行内按钮） */
  onRunStep?: (step: number) => void | Promise<void>;
}> = ({ onRunStep }) => {
  const { t } = useI18n();
  const shots = useProjectStore((s) => s.shots);
  const asrLines = useStep1Store((s) => s.asrLines);
  const vlmFrames = useStep2Store((s) => s.vlmFrames);
  const matches = useStep5Store((s) => s.matchResults);
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const pipelineRunning = usePipelineStore((s) => s.pipelineRunning);
  const stepStatuses = usePipelineStore((s) => s.stepStatuses);
  const autoMode = useAutoPilotStore((s) => s.mode);
  const autoPaused = useAutoPilotStore((s) => s.pausedReason);
  /** 产物有效性（已过期 / 未验证）：与经典 StepPanel 同源提示 */
  const artifactEvals = useArtifactEvaluations();
  const setAutoMode = useAutoPilotStore((s) => s.setMode);
  const resumeAuto = useAutoPilotStore((s) => s.resume);
  const subStepStatuses = usePipelineStore((s) => s.subStepStatuses);
  const subStepProgresses = usePipelineStore((s) => s.subStepProgresses);
  const subStepTimings = usePipelineStore((s) => s.subStepTimings);
  const pipelineProgress = usePipelineStore((s) => s.pipelineProgress);
  const currentTime = usePlayerStore((s) => s.currentTime);

  // 抽帧 / 分离 / ASR 参数统一走步骤1 的 extractionConfig（项目级，随 metadata 持久化）
  const extractionConfig = useStep1Store((s) => s.extractionConfig);
  const updateExtractionConfig = useStep1Store((s) => s.updateExtractionConfig);

  /** OP/ED 片头片尾：真实读写步骤1 的 mediaTrim（IPC：oped:*），不再用本地假值 */
  const projectId = useProjectStore((s) => s.projectId);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const firstVideo = mediaItems.find((m) => m.type === 'video');
  const projectRoles = useProjectStore((s) => s.roles);
  const updateRole = useProjectStore((s) => s.updateRole);
  const mergeRoles = useProjectStore((s) => s.mergeRoles);
  const unmergeRole = useProjectStore((s) => s.unmergeRole);
  const deleteRole = useProjectStore((s) => s.deleteRole);
  /** 角色合并模式：选中源角色后，点击目标角色完成合并 */
  const [mergeSourceId, setMergeSourceId] = useState<string | null>(null);
  /** 背景路人（extra 级）折叠开关：与经典步骤1 角色区一致，默认收纳 */
  const [showExtras, setShowExtras] = useState(false);
  /** 角色人脸网格展开态（与经典步骤1 角色卡片「检测到的人脸」一致） */
  const [expandedFacesId, setExpandedFacesId] = useState<string | null>(null);
  const orderedRoles = useMemo(() => sortRoles(projectRoles), [projectRoles]);
  const extraRoleCount = orderedRoles.filter((r) => r.tier === 'extra').length;
  const visibleRoles = orderedRoles.filter((r) => showExtras || r.tier !== 'extra' || !!mergeSourceId);
  const hiddenExtraCount = orderedRoles.filter((r) => r.tier === 'extra' && !showExtras && !mergeSourceId).length;
  /** 忽略缓存开关（与经典 StepPanel 同源）：步骤1 子任务强制重算 */
  const ignoreCache = usePipelineStore((s) => s.ignoreCache);
  const setIgnoreCache = usePipelineStore((s) => s.setIgnoreCache);
  const { abortPipeline, startCurrentStep } = usePipelineOrchestrator();
  const persistRoles = () => {
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
  };
  const [opSec, setOpSec] = useState(0);
  const [edSec, setEdSec] = useState(0);
  /** OP/ED 手动时间码输入（与经典 OpEdTrimConfig 手输时间码能力对齐） */
  const [opInput, setOpInput] = useState('00:00:00:00');
  const [edInput, setEdInput] = useState('00:00:00:00');
  /** 素材真实帧率（时间码帧号据此计算，缺失回退 30fps） */
  const opedFps = (() => {
    const fps = Number((firstVideo as any)?.fps);
    return Number.isFinite(fps) && fps > 0 ? fps : 30;
  })();
  const [opedLocked, setOpedLocked] = useState(false);
  const [opedBusy, setOpedBusy] = useState(false);
  const [opedStatus, setOpedStatus] = useState('');
  /** OP/ED 识别建议历史（与经典 OpEdTrimConfig 建议历史对齐：可逐条采纳） */
  const [opedHistory, setOpedHistory] = useState<any[]>([]);
  const [opedHistOpen, setOpedHistOpen] = useState(false);
  /** P1 候选时间点（OP/ED Top3，与经典 OpEdTrimConfig 候选点对齐：点击即采纳） */
  const [opedCandidates, setOpedCandidates] = useState<{
    op: Array<{ sec: number; score: number }>;
    ed: Array<{ sec: number; score: number }>;
  }>({ op: [], ed: [] });
  const opedCommitTimer = useRef<number | null>(null);
  const opedTrackRef = useRef<HTMLDivElement | null>(null);

  /** 读库真值：当前素材的 trim / 手动锁 */
  const reloadOped = useCallback(async () => {
    if (!projectId || !firstVideo?.id) return;
    const r = await (window as any).api?.invoke?.(IPC_CHANNELS.OPED_GET_STATE, projectId, firstVideo.id);
    if (r?.ok && r?.data) {
      setOpSec(Math.round((r.data.trim?.trimStartMs || 0) / 100) / 10);
      setEdSec(Math.round((r.data.trim?.trimEndMs || 0) / 100) / 10);
      setOpInput(formatSmpte(r.data.trim?.trimStartMs || 0, opedFps));
      setEdInput(formatSmpte(r.data.trim?.trimEndMs || 0, opedFps));
      setOpedLocked(!!r.data.locked);
      setOpedHistory(Array.isArray(r.data.history) ? r.data.history : []);
      if (r.data.config) updateExtractionConfig({ mediaTrim: r.data.config });
    }
  }, [projectId, firstVideo?.id, updateExtractionConfig, opedFps]);

  /** 采纳历史建议（以用户身份生效并隐式锁定，与经典「接受建议」同源） */
  const acceptOpedHistory = useCallback(
    async (index: number) => {
      if (!projectId || !firstVideo?.id) return;
      setOpedBusy(true);
      try {
        const r = await (window as any).api?.invoke?.(
          IPC_CHANNELS.OPED_ACCEPT_SUGGESTION,
          projectId,
          firstVideo.id,
          index,
          { by: 'workbench' },
        );
        if (!r?.ok) {
          setOpedStatus(r?.error || t['workbench.side.oped.acceptFail']);
          return;
        }
        await reloadOped();
        const trim = r.data?.finalTrim || {};
        setOpedStatus(
          t['workbench.side.oped.acceptOk']
            .replace('{op}', String(Math.round((trim.trimStartMs || 0) / 100) / 10))
            .replace('{ed}', String(Math.round((trim.trimEndMs || 0) / 100) / 10)),
        );
      } catch (err: any) {
        setOpedStatus(
          t['workbench.side.oped.acceptFailDetail'].replace('{error}', String(err?.message || err)),
        );
      } finally {
        setOpedBusy(false);
      }
    },
    [projectId, firstVideo?.id, reloadOped],
  );

  useEffect(() => {
    void reloadOped();
  }, [reloadOped]);

  /** 手动保存裁剪值（写库 + 开手动锁 + 同步 extractionConfig.mediaTrim） */
  const commitOped = useCallback(
    async (nextOpSec: number, nextEdSec: number) => {
      if (!projectId || !firstVideo?.id) return;
      const totalSec = Number(firstVideo.duration) || 0;
      if (totalSec > 0 && nextOpSec + nextEdSec >= totalSec - 0.25) {
        setOpedStatus(t['workbench.side.oped.rangeEmpty']);
        return;
      }
      setOpedBusy(true);
      try {
        const payload = {
          trimStartMs: Math.round(nextOpSec * 1000),
          trimEndMs: Math.round(nextEdSec * 1000),
          confidence: 1,
          note: `工作台手动设置：片头 ${nextOpSec}s / 片尾 ${nextEdSec}s`,
        };
        const r = await (window as any).api?.invoke?.(
          IPC_CHANNELS.OPED_ACCEPT_SUGGESTION,
          projectId,
          firstVideo.id,
          payload,
          'ui',
        );
        if (r?.ok) {
          setOpedStatus('');
          await reloadOped();
        } else {
          setOpedStatus(r?.error || t['workbench.side.oped.saveFail']);
        }
      } finally {
        setOpedBusy(false);
      }
    },
    [projectId, firstVideo?.id, firstVideo?.duration, reloadOped],
  );

  /** 点 ± 时先本地即时显示，450ms 防抖后写库 */
  const scheduleOpedCommit = (nextOpSec: number, nextEdSec: number) => {
    setOpSec(nextOpSec);
    setEdSec(nextEdSec);
    setOpInput(formatSmpte(Math.round(nextOpSec * 1000), opedFps));
    setEdInput(formatSmpte(Math.round(nextEdSec * 1000), opedFps));
    if (opedCommitTimer.current) window.clearTimeout(opedCommitTimer.current);
    opedCommitTimer.current = window.setTimeout(() => {
      void commitOped(nextOpSec, nextEdSec);
    }, 450);
  };

  /**
   * 双柄裁剪轨道拖拽（与经典 OpEdTrimConfig 双滑块同口径）：
   * 左柄 = 片头裁剪量，右柄 = 正剧结束点；拖动实时预览，松手写库锁定。
   */
  const handleOpedTrackDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = opedTrackRef.current;
    const totalSec = Number(firstVideo?.duration) || 0;
    if (!el || totalSec <= 0 || opedBusy) return;
    const rect = el.getBoundingClientRect();
    const secAt = (clientX: number) =>
      Math.min(totalSec, Math.max(0, ((clientX - rect.left) / rect.width) * totalSec));
    const startPos = opSec;
    const endPos = totalSec - edSec;
    const clickSec = secAt(e.clientX);
    const kind: 'start' | 'end' = Math.abs(clickSec - startPos) <= Math.abs(clickSec - endPos) ? 'start' : 'end';
    let nextOp = opSec;
    let nextEd = edSec;
    const apply = (clientX: number) => {
      const sec = secAt(clientX);
      if (kind === 'start') {
        nextOp = Math.min(sec, Math.max(0, totalSec - edSec - 0.25));
        setOpSec(nextOp);
        setOpInput(formatSmpte(Math.round(nextOp * 1000), opedFps));
      } else {
        nextEd = Math.min(Math.max(0, totalSec - sec), Math.max(0, totalSec - opSec - 0.25));
        setEdSec(nextEd);
        setEdInput(formatSmpte(Math.round(nextEd * 1000), opedFps));
      }
    };
    apply(e.clientX);
    const onMove = (ev: PointerEvent) => apply(ev.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (opedCommitTimer.current) {
        window.clearTimeout(opedCommitTimer.current);
        opedCommitTimer.current = null;
      }
      const finalOp = Math.round(nextOp * 10) / 10;
      const finalEd = Math.round(nextEd * 10) / 10;
      setOpSec(finalOp);
      setEdSec(finalEd);
      void commitOped(finalOp, finalEd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** 手动时间码输入应用：解析成功后写库并锁定（与经典 OpEdTrimConfig 手输保存一致） */
  const applyOpedInput = (kind: 'start' | 'end') => {
    const raw = kind === 'start' ? opInput : edInput;
    const parsed = parseTrimTimeStr(raw, opedFps);
    if (!isFinite(parsed) || parsed < 0) {
      setOpedStatus(t['workbench.side.oped.parseError'].replace('{raw}', raw));
      return;
    }
    const sec = Math.round(parsed * 10) / 10;
    if (kind === 'start') {
      setOpInput(formatSmpte(Math.round(sec * 1000), opedFps));
      void commitOped(sec, edSec);
    } else {
      setEdInput(formatSmpte(Math.round(sec * 1000), opedFps));
      void commitOped(opSec, sec);
    }
  };

  /** 采纳 P1 候选时间点：OP=片头裁剪量；ED=正剧结束点（自动换算为片尾裁剪量） */
  const adoptOpedCandidate = useCallback(
    async (kind: 'op' | 'ed', sec: number) => {
      if (!projectId || !firstVideo?.id || !isFinite(sec)) return;
      const totalSec = Number(firstVideo.duration) || 0;
      const payload =
        kind === 'op'
          ? {
              trimStartMs: Math.round(sec * 1000),
              trimEndMs: Math.round(edSec * 1000),
              confidence: 1,
              note: `工作台采纳候选点：OP @ ${formatSmpte(Math.round(sec * 1000), opedFps)}`,
            }
          : {
              trimStartMs: Math.round(opSec * 1000),
              trimEndMs:
                totalSec > 0
                  ? Math.round(Math.max(0, totalSec - sec) * 1000)
                  : Math.round(sec * 1000),
              confidence: 1,
              note: `工作台采纳候选点：ED @ ${formatSmpte(Math.round(sec * 1000), opedFps)}`,
            };
      setOpedBusy(true);
      try {
        const r = await (window as any).api?.invoke?.(
          IPC_CHANNELS.OPED_ACCEPT_SUGGESTION,
          projectId,
          firstVideo.id,
          payload,
          'ui',
        );
        if (r?.ok) {
          await reloadOped();
          setOpedCandidates({ op: [], ed: [] });
        } else {
          setOpedStatus(r?.error || t['workbench.side.oped.adoptPointFail']);
        }
      } catch (err: any) {
        setOpedStatus(
          t['workbench.side.oped.adoptPointFailDetail'].replace('{error}', String(err?.message || err)),
        );
      } finally {
        setOpedBusy(false);
      }
    },
    [projectId, firstVideo?.id, firstVideo?.duration, edSec, opSec, opedFps, reloadOped],
  );

  /** 自动识别 OP/ED（P1 音视频启发 → P2 跨集指纹） */
  const runOpedDetect = useCallback(async () => {
    if (!projectId || !firstVideo?.id || !firstVideo.filePath) return;
    setOpedBusy(true);
    setOpedStatus(t['workbench.side.oped.detecting']);
    try {
      const r = await (window as any).api?.invoke?.(
        IPC_CHANNELS.OPED_RUN_DETECT,
        projectId,
        firstVideo.id,
        firstVideo.filePath,
      );
      if (!r?.ok) throw new Error(r?.error || t['workbench.side.oped.detectFail']);
      const data = r.data || {};
      /** P1 步骤透出的 Top3 候选时间点（识别不确定时可点击采纳） */
      const p1Step = (data.steps || []).find((s: any) => s.source === 'P1_FFMPEG_HEURISTIC');
      const opCands: Array<{ sec: number; score: number }> = Array.isArray(p1Step?.opCandidates)
        ? p1Step.opCandidates
        : [];
      const edCands: Array<{ sec: number; score: number }> = Array.isArray(p1Step?.edCandidates)
        ? p1Step.edCandidates
        : [];
      setOpedCandidates({ op: opCands, ed: edCands });
      if (data.finalConfig) updateExtractionConfig({ mediaTrim: data.finalConfig });
      await reloadOped();
      const startMs = data.finalTrim?.trimStartMs || 0;
      const endMs = data.finalTrim?.trimEndMs || 0;
      const totalSec = Number(firstVideo.duration) || 0;
      if (data.written && !data.isLockedAfter && (opCands.length > 0 || edCands.length > 0)) {
        /** 低置信/不确定：仅把最佳候选预置到滑块供查看微调，不写库（松手或点候选点才保存） */
        const bestOp = opCands.length
          ? opCands.reduce((a, b) => (b.score > a.score ? b : a)).sec
          : startMs / 1000;
        const bestEd = edCands.length ? edCands.reduce((a, b) => (b.score > a.score ? b : a)).sec : 0;
        const previewEdSec = bestEd > 0 ? Math.max(0, totalSec - bestEd) : endMs / 1000;
        setOpSec(bestOp);
        setEdSec(previewEdSec);
        setOpInput(formatSmpte(Math.round(bestOp * 1000), opedFps));
        setEdInput(formatSmpte(Math.round(previewEdSec * 1000), opedFps));
        setOpedStatus(
          t['workbench.side.oped.detectPreview']
            .replace('{op}', formatSmpte(Math.round(bestOp * 1000), opedFps))
            .replace(
              '{ed}',
              formatSmpte(bestEd > 0 ? Math.round(bestEd * 1000) : endMs, opedFps),
            ),
        );
      } else if (data.written) {
        setOpedStatus(
          t['workbench.side.oped.detectOk']
            .replace('{op}', formatSmpte(startMs, opedFps))
            .replace('{ed}', formatSmpte(endMs, opedFps)),
        );
      } else {
        setOpedStatus(
          t['workbench.side.oped.detectNotWritten'].replace(
            '{reason}',
            data.writeError || t['workbench.side.oped.unknownReason'],
          ),
        );
      }
    } catch (err: any) {
      setOpedStatus(
        t['workbench.side.oped.detectFailDetail'].replace('{error}', String(err?.message || err)),
      );
    } finally {
      setOpedBusy(false);
    }
  }, [projectId, firstVideo?.id, firstVideo?.filePath, firstVideo?.duration, opedFps, reloadOped, updateExtractionConfig]);

  /** 切换手动锁：锁定后自动识别不再覆盖 */
  const toggleOpedLock = useCallback(async () => {
    if (!projectId || !firstVideo?.id) return;
    setOpedBusy(true);
    try {
      const r = await (window as any).api?.invoke?.(
        IPC_CHANNELS.OPED_TOGGLE_LOCK,
        projectId,
        firstVideo.id,
        !opedLocked,
        'ui',
      );
      if (r?.ok) await reloadOped();
      else setOpedStatus(r?.error || t['workbench.side.oped.lockFail']);
    } finally {
      setOpedBusy(false);
    }
  }, [projectId, firstVideo?.id, opedLocked, reloadOped]);

  const { frames, audio, whisper } = extractionConfig;
  const frameMode = frames.mode === 'UNIFORM_FPS' ? 'uniform' : 'auto';
  const density = frames.frameDensityPreset || 'standard';
  /** 分离策略：fast 走 separationMode；mdx/demucs 走 engine（与经典 AudioSeparationConfig 双字段映射一致） */
  const sep: 'mdx' | 'demucs' | 'fast' =
    audio.separationMode === 'fast' ? 'fast' : audio.engine === 'demucs' ? 'demucs' : 'mdx';
  const asrEngine = whisper.engine === 'faster-whisper' ? 'whisper' : 'paraformer';
  const lang = whisper.language || 'zh';
  const whisperModel = whisper.modelSize || 'large-v3';
  const [hot, setHot] = useState((whisper.hotwords || []).join('，'));
  /** 已下载的 Faster-Whisper 模型尺寸（与经典 ASRConfig 同源：仅已下载模型可选） */
  const [downloadedSizes, setDownloadedSizes] = useState<Set<string> | null>(null);
  useEffect(() => {
    let alive = true;
    void API.model
      .getModuleList()
      .then((list: any) => {
        if (!alive) return;
        const fw = (list || []).find((m: any) => m.id === 'faster_whisper');
        const sizes = new Set<string>();
        for (const m of fw?.models || []) {
          if (m.status === 'downloaded') {
            sizes.add(String(m.id).replace('faster_whisper_', '').replace(/_/g, '-'));
          }
        }
        setDownloadedSizes(sizes);
      })
      .catch(() => {
        if (alive) setDownloadedSizes(new Set());
      });
    return () => {
      alive = false;
    };
  }, []);
  const MODEL_LABELS: Record<string, string> = {
    tiny: t['workbench.side.asr.model.tiny'],
    base: t['workbench.side.asr.model.base'],
    small: t['workbench.side.asr.model.small'],
    medium: t['workbench.side.asr.model.medium'],
    'large-v3-turbo': t['workbench.side.asr.model.largeV3Turbo'],
    'large-v3': t['workbench.side.asr.model.largeV3'],
  };
  const MODEL_ORDER = ['tiny', 'base', 'small', 'medium', 'large-v3-turbo', 'large-v3'];
  const modelSizeOptions =
    downloadedSizes === null
      ? []
      : MODEL_ORDER.filter((s) => downloadedSizes.has(s)).map((s) => ({
          value: s,
          label: MODEL_LABELS[s] || s,
        }));

  const setFrameMode = (v: string) =>
    updateExtractionConfig({
      frames: { ...frames, mode: v === 'uniform' ? 'UNIFORM_FPS' : 'AUTO_ADAPTIVE' },
    });
  /** 切密度预设时同步派生 sceneThreshold/minFrameInterval（均匀模式再派生 fps），与经典 FrameExtractConfig 一致 */
  const setDensity = (v: 'sparse' | 'standard' | 'dense') => {
    const cfg = DENSITY_PRESET_CONFIG[v];
    const next: any = {
      ...frames,
      frameDensityPreset: v,
      sceneThreshold: cfg.sceneThreshold,
      minFrameInterval: cfg.minFrameInterval,
    };
    if (frameMode === 'uniform') {
      next.fps = Math.max(0.1, +(cfg.framesPerMinute / 60).toFixed(2));
    }
    delete next.density;
    updateExtractionConfig({ frames: next });
  };
  const setSep = (v: 'mdx' | 'demucs' | 'fast') =>
    updateExtractionConfig({
      audio:
        v === 'fast'
          ? { ...audio, separationMode: 'fast', engine: 'mdx' }
          : { ...audio, separationMode: 'quality', engine: v },
    });
  /** 切换引擎联动默认语言（中文→Paraformer+zh；多语言→Faster-Whisper+en），与经典 ASRConfig 一致 */
  const setAsrEngine = (v: string) =>
    updateExtractionConfig({
      whisper: {
        ...whisper,
        engine: v === 'whisper' ? 'faster-whisper' : 'paraformer',
        language: v === 'whisper' ? 'en' : 'zh',
      },
    });
  /** 切非中文语言时自动改用多语言引擎，避免 Paraformer 识别外文乱码 */
  const setLang = (v: string) =>
    updateExtractionConfig({
      whisper: {
        ...whisper,
        language: v,
        engine: asrEngine === 'paraformer' && v !== 'zh' ? 'faster-whisper' : whisper.engine,
      },
    });
  /** Whisper 模型档位（仅 faster-whisper 生效，字段与后端 modelSize 对齐） */
  const setWhisperModel = (v: string) =>
    updateExtractionConfig({ whisper: { ...whisper, modelSize: v } });
  const vocalsIsFallback = useStep1Store((s) => s.vocalsIsFallback);
  const commitHot = () =>
    updateExtractionConfig({
      whisper: {
        ...whisper,
        hotwords: hot
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
      },
    });

  const low = asrLines.filter(
    (l) => l.proofState !== 'confirmed' && typeof l.confidence === 'number' && l.confidence < LOW_CONFIDENCE,
  ).length;
  const lyrics = asrLines.filter((l) => l.isLyric).length;
  const narration = paragraphs.filter((p) => p.type === 'narration');
  const ttsReady = ttsResults.filter((t) => !!t.audioUrl).length;

  /** 处理队列：与步骤1 子任务一一对应，只显示启用项，进度来自真实进度事件 */
  const queueRows = (['frames', 'audio', 'whisper', 'faces'] as const)
    .map((key) => ({ key, label: t[QUEUE_LABELS[key]] }))
    .filter((row) => extractionConfig[row.key]?.enabled !== false);
  const queueDone = queueRows.filter((row) => subStepStatuses[row.key] === 'completed').length;
  const queueFailed = queueRows.some((row) => subStepStatuses[row.key] === 'failed');

  const tierLabel = (tier?: string) =>
    tier === 'main'
      ? t['workbench.side.roles.tier.main']
      : tier === 'supporting'
        ? t['workbench.side.roles.tier.supporting']
        : tier === 'extra'
          ? t['workbench.side.roles.tier.extra']
          : t['workbench.side.roles.tier.none'];
  const cycleRoleTier = (role: { id: string; tier?: 'main' | 'supporting' | 'extra' }) => {
    const order: Array<'main' | 'supporting' | 'extra'> = ['main', 'supporting', 'extra'];
    const next = order[(order.indexOf(role.tier as any) + 1) % order.length];
    updateRole(role.id, { tier: next });
    /** 角色分级写库：重开项目与后续配音/匹配保持一致 */
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
  };

  return (
    <div>
      <Sec
        title={t['workbench.side.oped.title']}
        meta={
          opedBusy
            ? t['workbench.side.oped.busy']
            : opedLocked
              ? t['workbench.side.oped.locked']
              : t['workbench.side.oped.pending']
        }
      >
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary">{t['workbench.side.oped.opLabel']}</span>
          <Stepper
            value={opSec}
            onChange={(v) => scheduleOpedCommit(v, edSec)}
            min={0}
            max={Math.max(0, Math.floor((Number(firstVideo?.duration) || 0) - edSec - 1))}
            suffix="s"
          />
        </div>
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary">{t['workbench.side.oped.edLabel']}</span>
          <Stepper
            value={edSec}
            onChange={(v) => scheduleOpedCommit(opSec, v)}
            min={0}
            max={Math.max(0, Math.floor((Number(firstVideo?.duration) || 0) - opSec - 1))}
            suffix="s"
          />
        </div>
        {Number(firstVideo?.duration) > 0 &&
          (() => {
            const totalSec = Number(firstVideo?.duration) || 0;
            const startPct = Math.min(100, Math.max(0, (opSec / totalSec) * 100));
            const endPct = Math.min(100, Math.max(0, ((totalSec - edSec) / totalSec) * 100));
            return (
              <div
                ref={opedTrackRef}
                onPointerDown={handleOpedTrackDown}
                title={t['workbench.side.oped.sliderTitle']}
                className="relative h-[18px] touch-none select-none cursor-pointer my-0.5"
              >
                <div className="absolute top-1/2 -translate-y-1/2 h-[3px] left-0 right-0 rounded-full bg-white/[0.10]" />
                <div
                  className="absolute top-1/2 -translate-y-1/2 h-[3px] bg-accent"
                  style={{ left: `${startPct}%`, width: `${Math.max(0, endPct - startPct)}%` }}
                />
                <div
                  className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[10px] h-[10px] rounded-full bg-emerald-400 ring-2 ring-background shadow"
                  style={{ left: `${startPct}%` }}
                />
                <div
                  className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-[10px] h-[10px] rounded-full bg-amber-400 ring-2 ring-background shadow"
                  style={{ left: `${endPct}%` }}
                />
              </div>
            );
          })()}
        {(['start', 'end'] as const).map((kind) => (
          <div key={kind} className="flex items-center gap-1 mt-0.5 text-[11px]">
            <span className="shrink-0 w-[30px] text-fg-secondary">
              {kind === 'start' ? t['workbench.side.oped.kindOp'] : t['workbench.side.oped.kindEd']}
            </span>
            <input
              value={kind === 'start' ? opInput : edInput}
              onChange={(e) => (kind === 'start' ? setOpInput(e.target.value) : setEdInput(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') applyOpedInput(kind);
              }}
              placeholder="00:01:25:00"
              title={t['workbench.side.oped.inputTitle']}
              className="flex-1 min-w-0 h-[22px] px-1.5 rounded-[4px] bg-white/[0.04] font-mono text-[10px] text-foreground/90 placeholder:text-fg-subtle outline-none"
            />
            <button
              onClick={() => applyOpedInput(kind)}
              disabled={opedBusy || !firstVideo}
              className="shrink-0 h-[22px] px-2 rounded-[4px] bg-white/[0.05] text-[10px] text-foreground/85 hover:bg-white/[0.09] cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
              title={t['workbench.side.oped.applyTitle']}
            >
              {t['workbench.side.oped.apply']}
            </button>
          </div>
        ))}
        {(opedCandidates.op.length > 0 || opedCandidates.ed.length > 0) && (
          <div className="flex flex-wrap items-center gap-1 mt-1 text-[10px]">
            <span className="text-fg-tertiary">{t['workbench.side.oped.candidatesLabel']}</span>
            {opedCandidates.op.map((c, i) => (
              <button
                key={`op-${i}`}
                onClick={() => void adoptOpedCandidate('op', c.sec)}
                disabled={opedBusy}
                title={t['workbench.side.oped.adoptOpTitle']}
                className="h-[20px] px-1.5 rounded-[4px] bg-emerald-500/10 text-emerald-300 font-mono hover:bg-emerald-500/20 cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
              >
                OP {formatSmpte(Math.round(c.sec * 1000), opedFps)} · {Math.round((c.score || 0) * 100)}%
              </button>
            ))}
            {opedCandidates.ed.map((c, i) => (
              <button
                key={`ed-${i}`}
                onClick={() => void adoptOpedCandidate('ed', c.sec)}
                disabled={opedBusy}
                title={t['workbench.side.oped.adoptEdTitle']}
                className="h-[20px] px-1.5 rounded-[4px] bg-amber-500/10 text-amber-300 font-mono hover:bg-amber-500/20 cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
              >
                ED {formatSmpte(Math.round(c.sec * 1000), opedFps)} · {Math.round((c.score || 0) * 100)}%
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-1 mt-1">
          <ActionBtn onClick={() => void runOpedDetect()} disabled={opedBusy || !firstVideo}>
            {opedBusy ? t['workbench.side.oped.busy'] : t['workbench.side.oped.autoDetect']}
          </ActionBtn>
          <ActionBtn onClick={() => void toggleOpedLock()} disabled={opedBusy || !firstVideo}>
            {opedLocked ? t['workbench.side.oped.unlock'] : t['workbench.side.oped.lock']}
          </ActionBtn>
          <ActionBtn
            onClick={() => scheduleOpedCommit(Math.round(currentTime * 10) / 10, edSec)}
            disabled={opedBusy || !firstVideo}
          >
            {t['workbench.side.oped.takeCurrentOp']}
          </ActionBtn>
          <ActionBtn
            onClick={() =>
              scheduleOpedCommit(
                opSec,
                Math.max(0, Math.round(((Number(firstVideo?.duration) || 0) - currentTime) * 10) / 10),
              )
            }
            disabled={opedBusy || !firstVideo || !(Number(firstVideo?.duration) > 0)}
          >
            {t['workbench.side.oped.takeCurrentEd']}
          </ActionBtn>
          <ActionBtn onClick={() => seekTo(opSec * 1000)} disabled={!firstVideo}>
            {t['workbench.side.oped.locateOp']}
          </ActionBtn>
          <ActionBtn
            onClick={() =>
              seekTo(Math.max(0, ((Number(firstVideo?.duration) || 0) - edSec) * 1000))
            }
            disabled={!firstVideo || !(Number(firstVideo?.duration) > 0)}
          >
            {t['workbench.side.oped.locateEd']}
          </ActionBtn>
        </div>
        <Note>
          {opedStatus ||
            t['workbench.side.oped.statusDefault']
              .replace('{op}', String(opSec))
              .replace('{ed}', String(edSec))}
        </Note>
        {!opedStatus && !opedLocked && opSec === 0 && edSec === 0 && opedHistory.length === 0 && (
          <Note>{t['workbench.side.oped.tip']}</Note>
        )}
        {opedHistory.length > 0 && (
          <div className="mt-1">
            <button
              onClick={() => setOpedHistOpen((v) => !v)}
              title={t['workbench.side.oped.historyTitle']}
              className="h-[22px] px-1 -mx-1 text-[10px] text-fg-tertiary hover:text-foreground cursor-pointer outline-none"
            >
              {t['workbench.side.oped.historyToggle']
                .replace('{count}', String(opedHistory.length))
                .replace(
                  '{action}',
                  opedHistOpen
                    ? t['workbench.side.oped.collapse']
                    : t['workbench.side.oped.expand'],
                )}
            </button>
            {opedHistOpen && (
              <div className="max-h-[150px] overflow-y-auto pr-0.5 mt-0.5">
                {[...opedHistory]
                  .map((rec: any, idx: number) => ({ rec, idx }))
                  .reverse()
                  .map(({ rec, idx }) => {
                    const adopted = !!rec.adopted;
                    const startSec = Math.round((rec.trimStartMs || 0) / 100) / 10;
                    const endSec = Math.round((rec.trimEndMs || 0) / 100) / 10;
                    const conf = rec.confidence != null ? `${Math.round(Number(rec.confidence) * 100)}%` : '';
                    return (
                      <div key={idx} className="flex items-center gap-1.5 min-h-[26px] text-[10px]">
                        <div className="flex-1 min-w-0">
                          <div className="truncate text-foreground/85">
                            {t['workbench.side.oped.historyEntry']
                              .replace('{source}', rec.source || 'AUTO')
                              .replace('{start}', String(startSec))
                              .replace('{end}', String(endSec))}
                            {conf ? t['workbench.side.oped.confidence'].replace('{conf}', conf) : ''}
                          </div>
                          {rec.note && <div className="truncate text-fg-tertiary">{rec.note}</div>}
                          {rec.createdAt && (
                            <div className="truncate text-[9px] text-fg-subtle">
                              {new Date(rec.createdAt).toLocaleTimeString()}
                            </div>
                          )}
                        </div>
                        {adopted ? (
                          <span className="shrink-0 text-[10px] text-emerald-400/90">
                            {t['workbench.side.oped.applied']}
                          </span>
                        ) : (
                          <button
                            onClick={() => void acceptOpedHistory(idx)}
                            disabled={opedBusy}
                            title={t['workbench.side.oped.adoptTitle']}
                            className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.08] text-[10px] text-foreground/85 hover:bg-white/[0.14] cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
                          >
                            {t['workbench.side.oped.adopt']}
                          </button>
                        )}
                      </div>
                    );
                  })}
              </div>
            )}
          </div>
        )}
      </Sec>

      <Sec
        title={t['workbench.side.frames.title']}
        meta={t['workbench.side.frames.meta'].replace(
          '{count}',
          String(density === 'sparse' ? 12 : density === 'dense' ? 35 : 20),
        )}
      >
        <Seg
          value={frameMode}
          onChange={setFrameMode}
          options={[
            { value: 'auto', label: t['workbench.side.frames.modeAuto'] },
            { value: 'uniform', label: t['workbench.side.frames.modeUniform'] },
          ]}
        />
        <Seg
          value={density}
          onChange={setDensity}
          options={[
            { value: 'sparse', label: t['workbench.side.frames.sparse'] },
            { value: 'standard', label: t['workbench.side.frames.standard'] },
            { value: 'dense', label: t['workbench.side.frames.dense'] },
          ]}
        />
        {(() => {
          const cfg = DENSITY_PRESET_CONFIG[density];
          const fpsEff = frames.fps || 2;
          const threshold = frames.sceneThreshold ?? cfg.sceneThreshold;
          const minInt = frames.minFrameInterval ?? cfg.minFrameInterval;
          const desc =
            frameMode === 'auto'
              ? t['workbench.side.frames.noteAuto']
                  .replace('{threshold}', String(threshold))
                  .replace('{minInt}', String(minInt))
                  .replace('{label}', cfg.label)
              : t['workbench.side.frames.noteUniform']
                  .replace('{label}', cfg.label)
                  .replace('{fps}', String(fpsEff));
          return (
            <Note>
              {t['workbench.side.frames.noteBudget']
                .replace('{fpm}', String(cfg.framesPerMinute))
                .replace('{interval}', String(cfg.minFrameInterval))
                .replace('{desc}', desc)}{' '}
              {t['workbench.side.frames.current'].replace('{count}', String(vlmFrames.length))}
            </Note>
          );
        })()}
      </Sec>

      <Sec
        title={t['workbench.side.audio.title']}
        meta={
          sep === 'mdx'
            ? t['workbench.side.audio.metaMdx']
            : sep === 'demucs'
              ? t['workbench.side.audio.metaDemucs']
              : t['workbench.side.audio.metaFast']
        }
      >
        <Seg
          value={sep}
          onChange={setSep}
          options={[
            { value: 'mdx', label: t['workbench.side.audio.metaMdx'] },
            { value: 'demucs', label: t['workbench.side.audio.metaDemucs'] },
            { value: 'fast', label: t['workbench.side.audio.fast'] },
          ]}
        />
        <Note>
          {sep === 'mdx'
            ? t['workbench.side.audio.descMdx']
            : sep === 'demucs'
              ? t['workbench.side.audio.descDemucs']
              : t['workbench.side.audio.descFast']}
        </Note>
        {vocalsIsFallback && (
          <div className="mt-1 mb-1 px-1.5 py-1 rounded-[4px] border border-red-500/30 bg-red-500/[0.07] text-[10px] leading-[1.6] text-red-400/90">
            {t['workbench.side.audio.fallbackWarn']}
          </div>
        )}
        {(() => {
          /** 分离产物列表（人声/伴奏等音频素材）：点击试听，与经典步骤1 音频列表同口径 */
          const audioItems = mediaItems.filter((m) => m.type === 'audio');
          if (audioItems.length === 0) return null;
          return (
            <div className="mt-1">
              <div className="text-[10px] text-fg-tertiary mb-0.5">
                {t['workbench.side.audio.products'].replace('{count}', String(audioItems.length))}
              </div>
              {audioItems.map((item) => (
                <button
                  key={item.id}
                  onClick={() => {
                    const st = usePlayerStore.getState();
                    st.setActivePlaySource(item as any);
                    st.seek(0);
                    st.play();
                  }}
                  title={t['workbench.side.audio.previewTitle'].replace('{path}', item.filePath)}
                  className="w-full flex items-center gap-1.5 min-h-[24px] px-1 -mx-1 rounded-[4px] text-[11px] text-left hover:bg-white/[0.04] cursor-pointer outline-none"
                >
                  <Play size={10} className="shrink-0 text-fg-secondary" />
                  <span className="flex-1 min-w-0 truncate text-foreground/85">
                    {item.fileName || item.name || t['workbench.side.audio.unnamed']}
                  </span>
                  {typeof item.duration === 'number' && item.duration > 0 && (
                    <span className="shrink-0 text-[10px] font-mono text-fg-tertiary">
                      {item.duration.toFixed(1)}s
                    </span>
                  )}
                </button>
              ))}
            </div>
          );
        })()}
      </Sec>

      <Sec
        title={t['workbench.side.asr.title']}
        meta={
          asrEngine === 'paraformer'
            ? t['workbench.side.asr.metaParaformer']
            : t['workbench.side.asr.metaWhisper']
        }
      >
        <Seg
          value={asrEngine}
          onChange={setAsrEngine}
          options={[
            { value: 'paraformer', label: t['workbench.side.asr.engineParaformer'] },
            { value: 'whisper', label: t['workbench.side.asr.engineWhisper'] },
          ]}
        />
        {asrEngine === 'whisper' && (
          <>
            {downloadedSizes === null ? (
              <Note>{t['workbench.side.asr.loadingModels']}</Note>
            ) : modelSizeOptions.length === 0 ? (
              <Note>
                {t['workbench.side.asr.noModel'].replace('{model}', whisperModel)}
              </Note>
            ) : (
              <SField
                label={t['workbench.side.asr.modelLabel']}
                value={modelSizeOptions.some((o) => o.value === whisperModel) ? whisperModel : modelSizeOptions[0].value}
                onChange={setWhisperModel}
                options={modelSizeOptions}
              />
            )}
          </>
        )}
        <SField
          label={t['workbench.side.asr.langLabel']}
          value={lang}
          onChange={setLang}
          options={[
            { value: 'zh', label: t['workbench.side.asr.langZh'] },
            { value: 'ko', label: t['workbench.side.asr.langKo'] },
            { value: 'ja', label: t['workbench.side.asr.langJa'] },
            { value: 'yue', label: t['workbench.side.asr.langYue'] },
            { value: 'en', label: t['workbench.side.asr.langEn'] },
            { value: 'auto', label: t['workbench.side.asr.langAuto'] },
          ]}
        />
        <textarea
          value={hot}
          onChange={(e) => setHot(e.target.value)}
          onBlur={commitHot}
          rows={2}
          placeholder={t['workbench.side.asr.hotwordPlaceholder']}
          className="w-full mt-1 p-1.5 rounded-[4px] bg-white/[0.04] text-[11px] leading-[1.5] text-foreground/90 placeholder:text-fg-subtle outline-none resize-none"
        />
        <Note>
          {asrEngine === 'whisper'
            ? t['workbench.side.asr.hotwordInactiveWhisper']
            : t['workbench.side.asr.hotwordInactiveOther']}{' '}
          · {t['workbench.side.asr.linesSummary'].replace('{count}', String(asrLines.length))}
          {low > 0
            ? t['workbench.side.asr.lowConfidenceSuffix'].replace('{count}', String(low))
            : ''}
        </Note>
      </Sec>

      <Sec
        title={t['workbench.side.roles.title']}
        meta={t['workbench.side.roles.meta'].replace('{count}', String(projectRoles.length))}
      >
        {mergeSourceId && (
          <div className="flex items-center gap-1.5 mb-1 px-1.5 py-1 rounded-[4px] border border-emerald-500/30 bg-emerald-500/[0.07] text-[10px] leading-[1.5] text-emerald-200/90">
            <GitMerge size={11} className="shrink-0" />
            <span className="flex-1 min-w-0 truncate">
              {t['workbench.side.roles.mergeMode'].replace(
                '{source}',
                projectRoles.find((r) => r.id === mergeSourceId)?.name || mergeSourceId,
              )}
            </span>
            <button
              onClick={() => setMergeSourceId(null)}
              title={t['workbench.side.roles.cancelMerge']}
              className="shrink-0 cursor-pointer outline-none hover:text-foreground"
            >
              <X size={11} />
            </button>
          </div>
        )}
        {projectRoles.length === 0 ? (
          <Empty>{t['workbench.side.roles.empty']}</Empty>
        ) : (
          visibleRoles.map((role) => {
            const isMergeSource = mergeSourceId === role.id;
            const isMergeTarget = !!mergeSourceId && mergeSourceId !== role.id;
            const mergedRoles = (role.mergedRoles || []) as any[];
            /** 角色属性（与经典步骤1 卡片同口径）：出现次数/性别/年龄 */
            const rep: any = (role as any).representative || {};
            const gender = rep.gender ?? (role as any).gender;
            const age = rep.age ?? (role as any).age;
            const faceCount = (role as any).faceCount ?? ((role as any).faces?.length || 0);
            const roleMeta = [
              faceCount > 0 ? t['workbench.side.roles.metaAppear'].replace('{count}', String(faceCount)) : '',
              gender !== undefined && gender !== null
                ? gender === 1
                  ? t['workbench.side.roles.metaMale']
                  : t['workbench.side.roles.metaFemale']
                : '',
              typeof age === 'number' && age > 0
                ? t['workbench.side.roles.metaAge'].replace('{age}', String(age))
                : '',
              mergedRoles.length > 0
                ? t['workbench.side.roles.metaMerged'].replace('{count}', String(mergedRoles.length))
                : '',
            ]
              .filter(Boolean)
              .join(' · ');
            const globalCharacterId = (role as any).globalCharacterId as string | undefined;
            return (
              <div
                key={role.id}
                className={`rounded-[4px] ${
                  isMergeSource
                    ? 'ring-1 ring-emerald-400/40 bg-emerald-500/[0.05]'
                    : isMergeTarget
                      ? 'ring-1 ring-emerald-400/25 hover:bg-emerald-500/[0.06]'
                      : ''
                }`}
              >
                <div className="flex items-center gap-1 min-h-[28px] text-[11px]">
                  <button
                    onClick={() => {
                      const faces = (role.faces || []) as any[];
                      const hit = faces
                        .map((f) => ({ f, sec: parseFaceSeconds(f) }))
                        .find((x) => typeof x.sec === 'number');
                      if (hit) seekTo((hit.sec as number) * 1000);
                    }}
                    title={`${t['workbench.side.roles.avatarTitle']}${roleMeta ? `\n${roleMeta}` : ''}`}
                    className="shrink-0 w-[20px] h-[20px] rounded-[3px] bg-black/40 overflow-hidden grid place-items-center cursor-pointer outline-none hover:ring-1 hover:ring-white/30"
                  >
                    {getRoleAvatar(role) ? (
                      <img
                        src={getSafeMediaUrl(getRoleAvatar(role))}
                        alt=""
                        draggable={false}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span className="text-[10px] text-fg-subtle">{(role.name || '?').slice(0, 1)}</span>
                    )}
                  </button>
                  <input
                    value={role.name || ''}
                    onChange={(e) => updateRole(role.id, { name: e.target.value })}
                    onBlur={persistRoles}
                    disabled={!!mergeSourceId}
                    placeholder={role.id}
                    title={`${t['workbench.side.roles.nameTitle']}${roleMeta ? ` · ${roleMeta}` : ''}`}
                    className="flex-1 min-w-0 h-[22px] bg-transparent outline-none border-b border-transparent focus:border-white/25 text-foreground/90 placeholder:text-fg-subtle disabled:opacity-70"
                  />
                  {globalCharacterId && (
                    <span
                      title={t['workbench.side.roles.globalTitle']}
                      className="shrink-0 grid place-items-center text-purple-300/90"
                    >
                      <Globe size={11} />
                    </span>
                  )}
                  <button
                    onClick={() => cycleRoleTier(role)}
                    title={t['workbench.side.roles.tierTitle']}
                    className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                  >
                    {tierLabel(role.tier)}
                  </button>
                  {!mergeSourceId && (
                    <>
                      <button
                        onClick={() => setMergeSourceId(role.id)}
                        title={t['workbench.side.roles.mergeTitle']}
                        className="shrink-0 w-[20px] h-[20px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                      >
                        <GitMerge size={11} />
                      </button>
                      <button
                        onClick={() => {
                          if (
                            confirm(
                              t['workbench.side.roles.deleteConfirm'].replace('{name}', role.name || role.id),
                            )
                          ) {
                            deleteRole(role.id);
                            persistRoles();
                          }
                        }}
                        title={t['workbench.side.roles.deleteTitle']}
                        className="shrink-0 w-[20px] h-[20px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-red-500/15 hover:text-red-300 cursor-pointer outline-none"
                      >
                        <Trash2 size={11} />
                      </button>
                    </>
                  )}
                </div>
                {roleMeta && !mergeSourceId && (
                  <div
                    className="pl-[24px] -mt-0.5 pb-0.5 text-[10px] leading-[1.4] text-fg-tertiary truncate"
                    title={roleMeta}
                  >
                    {roleMeta}
                  </div>
                )}
                {isMergeTarget && (
                  <button
                    onClick={() => {
                      if (!mergeSourceId) return;
                      mergeRoles(mergeSourceId, role.id);
                      setMergeSourceId(null);
                      persistRoles();
                    }}
                    className="w-full h-[22px] mb-1 rounded-[4px] bg-emerald-500/10 text-[10px] text-emerald-200/90 hover:bg-emerald-500/20 cursor-pointer outline-none"
                  >
                    {t['workbench.side.roles.mergeHere']}
                  </button>
                )}
                {mergedRoles.length > 0 && (
                  <div className="pl-2 pb-1 flex flex-col gap-0.5">
                    {mergedRoles.map((mr: any) => (
                      <div key={mr.id} className="flex items-center gap-1 text-[10px] text-fg-secondary">
                        <span className="flex-1 min-w-0 truncate">
                          {t['workbench.side.roles.mergedPrefix'].replace('{name}', mr.name || mr.id)}
                        </span>
                        <button
                          onClick={() => {
                            unmergeRole(mr.id, role.id);
                            persistRoles();
                          }}
                          title={t['workbench.side.roles.splitTitle']}
                          className="shrink-0 h-[18px] px-1 rounded-[3px] bg-white/[0.05] hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                        >
                          {t['workbench.side.roles.split']}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {!mergeSourceId && (role.faces || []).length > 0 && (
                  <div className="pb-1">
                    <button
                      onClick={() => setExpandedFacesId((cur) => (cur === role.id ? null : role.id))}
                      title={t['workbench.side.roles.facesTitle']}
                      className="h-[20px] px-1 -mx-1 text-[10px] text-fg-tertiary hover:text-foreground cursor-pointer outline-none"
                    >
                      {t['workbench.side.roles.facesSummary']
                        .replace('{count}', String((role.faces || []).length))
                        .replace(
                          '{action}',
                          expandedFacesId === role.id
                            ? t['workbench.side.roles.collapse']
                            : t['workbench.side.roles.expand'],
                        )}
                    </button>
                    {expandedFacesId !== role.id && (
                      <div className="flex flex-wrap gap-1 mt-1">
                        {(role.faces || [])
                          .filter((face: any) => face && String(face.face_path || face.facePath || '').trim() !== '')
                          .slice(0, 5)
                          .map((face: any, idx: number) => {
                            const url = face?.face_path || face?.facePath;
                            const sec = parseFaceSeconds(face);
                            return (
                              <button
                                key={`strip-${idx}`}
                                onClick={() => {
                                  if (typeof sec === 'number') seekTo(sec * 1000);
                                }}
                                disabled={typeof sec !== 'number'}
                                title={
                                  typeof sec === 'number'
                                    ? t['workbench.side.roles.faceJump'].replace('{time}', formatTime(sec))
                                    : t['workbench.side.roles.faceNoSource']
                                }
                                className="w-[22px] h-[22px] rounded-[3px] overflow-hidden bg-black/40 border border-white/[0.06] hover:border-white/30 cursor-pointer outline-none disabled:cursor-default"
                              >
                                <img
                                  src={getSafeMediaUrl(url)}
                                  alt=""
                                  draggable={false}
                                  className="w-full h-full object-cover"
                                />
                              </button>
                            );
                          })}
                      </div>
                    )}
                    {expandedFacesId === role.id && (
                      <div className="grid grid-cols-5 gap-1 mt-1">
                        {(role.faces || []).map((face: any, idx: number) => {
                          const url = face?.face_path || face?.facePath;
                          if (!url) return null;
                          const sec = parseFaceSeconds(face);
                          return (
                            <button
                              key={idx}
                              onClick={() => {
                                if (typeof sec === 'number') seekTo(sec * 1000);
                              }}
                              disabled={typeof sec !== 'number'}
                              title={
                                typeof sec === 'number'
                                  ? t['workbench.side.roles.faceJump'].replace('{time}', formatTime(sec))
                                  : t['workbench.side.roles.faceNoSource']
                              }
                              className="aspect-square rounded-[3px] overflow-hidden bg-black/40 border border-white/[0.06] hover:border-white/30 cursor-pointer outline-none disabled:cursor-default"
                            >
                              <img
                                src={getSafeMediaUrl(url)}
                                alt=""
                                draggable={false}
                                className="w-full h-full object-cover"
                              />
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
        {hiddenExtraCount > 0 && (
          <button
            onClick={() => setShowExtras(true)}
            className="w-full h-[26px] mt-1 rounded-[4px] border border-dashed border-white/[0.12] text-[11px] text-fg-secondary hover:text-foreground hover:bg-white/[0.04] cursor-pointer outline-none"
          >
            {t['workbench.side.roles.showExtras'].replace('{count}', String(hiddenExtraCount))}
          </button>
        )}
        {showExtras && extraRoleCount > 0 && (
          <button
            onClick={() => setShowExtras(false)}
            className="w-full h-[24px] mt-1 rounded-[4px] text-[11px] text-fg-tertiary hover:text-foreground cursor-pointer outline-none"
          >
            {t['workbench.side.roles.hideExtras'].replace('{count}', String(extraRoleCount))}
          </button>
        )}
        <Note>{t['workbench.side.roles.note']}</Note>
      </Sec>

      <Sec
        title={t['workbench.side.products.title']}
        meta={t['workbench.side.products.meta'].replace(
          '{ready}',
          String([vlmFrames.length, asrLines.length, shots.length, matches.length].filter((n) => n > 0).length),
        )}
      >
        <KV
          label={t['workbench.side.products.frames']}
          value={t['workbench.side.products.framesValue'].replace('{count}', String(vlmFrames.length))}
        />
        <KV
          label={t['workbench.side.products.lines']}
          value={`${t['workbench.side.products.linesValue'].replace('{count}', String(asrLines.length))}${
            low > 0 ? t['workbench.side.products.linesLow'].replace('{count}', String(low)) : ''
          }`}
        />
        <KV
          label={t['workbench.side.products.lyrics']}
          value={`${t['workbench.side.products.lyricsValue'].replace('{count}', String(lyrics))}${
            lyrics > 0 ? t['workbench.side.products.lyricsMarked'] : ''
          }`}
        />
        <KV
          label={t['workbench.side.products.shots']}
          value={t['workbench.side.products.shotsValue'].replace('{count}', String(shots.length))}
        />
        <KV
          label={t['workbench.side.products.matches']}
          value={t['workbench.side.products.matchesValue'].replace('{count}', String(matches.length))}
        />
        <KV
          label={t['workbench.side.products.tts']}
          value={t['workbench.side.products.ttsValue']
            .replace('{ready}', String(ttsReady))
            .replace('{total}', String(narration.length))}
        />
        <KV
          label={t['workbench.side.products.oped']}
          value={t['workbench.side.products.opedValue'].replace('{op}', String(opSec)).replace('{ed}', String(edSec))}
        />
      </Sec>

      <Sec
        title={t['workbench.side.queue.title']}
        meta={
          pipelineRunning
            ? t['workbench.side.queue.metaOverall'].replace('{percent}', String(Math.round(pipelineProgress)))
            : queueFailed
              ? t['workbench.side.queue.metaFailed']
              : queueRows.length > 0 && queueDone === queueRows.length
                ? t['workbench.side.queue.metaDone']
                : queueDone > 0
                  ? t['workbench.side.queue.metaProgress']
                      .replace('{done}', String(queueDone))
                      .replace('{total}', String(queueRows.length))
                  : t['workbench.side.queue.metaIdle']
        }
      >
        {queueRows.length === 0 ? (
          <Empty>{t['workbench.side.queue.empty']}</Empty>
        ) : (
          queueRows.map((row) => {
            const status = subStepStatuses[row.key];
            const percent = Math.round(subStepProgresses[row.key] || 0);
            const width = status === 'completed' ? 100 : status === 'running' ? percent : 0;
            const text =
              status === 'completed'
                ? t['workbench.side.queue.statusDone']
                : status === 'failed'
                  ? t['workbench.side.queue.statusFailed']
                  : status === 'running'
                    ? `${percent}%`
                    : t['workbench.side.queue.statusPending'];
            return (
              <div key={row.key} className="flex items-center gap-2 h-[24px] text-[11px]">
                <span className="shrink-0 w-[56px] truncate text-foreground/85">{row.label}</span>
                <span className="flex-1 min-w-0 h-[3px] rounded-full bg-white/[0.10] overflow-hidden">
                  <i
                    className={`block h-full rounded-full ${
                      status === 'failed' ? 'bg-red-400/70' : 'bg-foreground/70'
                    }`}
                    style={{ width: `${width}%`, transition: 'width 240ms linear' }}
                  />
                </span>
                <span
                  className={`shrink-0 w-[38px] text-right font-mono text-[10px] ${
                    status === 'failed' ? 'text-red-300/90' : 'text-fg-secondary'
                  }`}
                  title={(() => {
                    const ms = subStepTimings?.[row.key]?.durationMs;
                    return status === 'completed' && ms && ms > 0
                      ? t['workbench.side.queue.elapsed'].replace('{seconds}', (ms / 1000).toFixed(1))
                      : undefined;
                  })()}
                >
                  {text}
                </span>
                {status === 'running' ? (
                  <button
                    onClick={() => {
                      /** 停止当前子任务（与经典步骤1 的 onAbortSubStep 同口径）：中止管线并把该子任务状态/进度复位为待执行 */
                      void (async () => {
                        try {
                          await abortPipeline();
                        } catch {}
                        usePipelineStore.getState().setSubStepStatus(row.key, 'idle');
                        usePipelineStore.getState().setSubStepProgress(row.key, 0);
                      })();
                    }}
                    title={t['workbench.side.queue.stopTitle'].replace('{label}', row.label)}
                    className="shrink-0 h-[18px] px-1 rounded-[3px] bg-red-500/15 text-[10px] text-red-300 hover:bg-red-500/25 cursor-pointer outline-none"
                  >
                    {t['workbench.side.queue.stop']}
                  </button>
                ) : (
                  <button
                    disabled={pipelineRunning || !firstVideo}
                    onClick={() => {
                      useEditorNavStore.getState().setCurrentStep(1);
                      void startCurrentStep({ onlyKeys: [row.key], media: firstVideo });
                    }}
                    title={t['workbench.side.queue.rerunTitle'].replace('{label}', row.label)}
                    className="shrink-0 h-[18px] px-1 rounded-[3px] bg-white/[0.05] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none disabled:opacity-30 disabled:cursor-default"
                  >
                    {status === 'completed' || status === 'failed'
                      ? t['workbench.side.pipeline.rerun']
                      : t['workbench.side.pipeline.run']}
                  </button>
                )}
              </div>
            );
          })
        )}
        <div className="flex items-center justify-between min-h-[28px] text-[11px] mt-1">
          <span className="text-fg-secondary">{t['workbench.side.queue.ignoreCache']}</span>
          <Switch
            on={ignoreCache}
            onChange={setIgnoreCache}
            label={t['workbench.side.queue.ignoreCacheLabel']}
          />
        </div>
        {pipelineRunning && (
          <div className="flex gap-1 mt-1">
            <ActionBtn onClick={() => void abortPipeline()}>{t['workbench.side.queue.abort']}</ActionBtn>
          </div>
        )}
      </Sec>

      <Sec
        title={t['workbench.side.auto.title']}
        meta={autoMode === 'full' ? t['workbench.side.auto.metaFull'] : t['workbench.side.auto.metaManual']}
      >
        <div className="flex items-center justify-between min-h-[28px] text-[11px]">
          <span className="text-fg-secondary">{t['workbench.side.auto.toggle']}</span>
          <Switch
            on={autoMode === 'full'}
            onChange={(v) => {
              setAutoMode(v ? 'full' : 'off');
              /** 开关是项目级策略：立即落库，重开项目保持一致 */
              const pid = useProjectStore.getState().projectId;
              if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
            }}
            label={t['workbench.side.auto.toggle']}
          />
        </div>
        {autoMode === 'full' && !autoPaused && (
          <Note>
            {pipelineRunning
              ? t['workbench.side.auto.runningNote']
              : t['workbench.side.auto.idleNote']}
          </Note>
        )}
        {autoPaused && (
          <div className="mt-1 mb-1 rounded-[4px] bg-white/[0.04] px-2 py-1.5 text-[10px] leading-[1.6] text-fg-secondary">
            {autoPaused}
            <button
              onClick={resumeAuto}
              className="ml-1.5 underline underline-offset-2 hover:text-foreground cursor-pointer outline-none"
            >
              {t['workbench.side.auto.resume']}
            </button>
          </div>
        )}
        <div className="mt-1">
          {PIPELINE_STEPS.map(({ step, labelKey }) => {
            const status = stepStatuses[step - 1];
            const evState = artifactEvals[step - 1]?.state;
            const expired =
              status === 'completed' && (evState === 'stale' || evState === 'unverified');
            const text =
              status === 'running'
                ? t['workbench.side.pipeline.running']
                : expired
                  ? evState === 'stale'
                    ? t['workbench.side.pipeline.stale']
                    : t['workbench.side.pipeline.unverified']
                  : status === 'completed'
                    ? t['workbench.side.pipeline.completed']
                    : status === 'failed'
                      ? t['workbench.side.pipeline.failed']
                      : t['workbench.side.pipeline.pending'];
            return (
              <div key={step} className="flex items-center gap-2 h-[26px] text-[11px]">
                <span className="shrink-0 w-[12px] font-mono text-[10px] text-fg-subtle">{step}</span>
                <span className="flex-1 min-w-0 truncate text-foreground/85">{t[labelKey]}</span>
                <span
                  className={`shrink-0 text-[10px] ${
                    status === 'failed'
                      ? 'text-red-300/90'
                      : expired
                        ? 'text-amber-300/90'
                        : 'text-fg-secondary'
                  }`}
                  title={expired ? t['workbench.side.pipeline.staleTitle'] : undefined}
                >
                  {text}
                </span>
                <ActionBtn
                  disabled={status === 'running' || pipelineRunning}
                  onClick={() => void onRunStep?.(step)}
                >
                  {status === 'completed' || expired
                    ? t['workbench.side.pipeline.rerun']
                    : t['workbench.side.pipeline.run']}
                </ActionBtn>
              </div>
            );
          })}
        </div>
        <Note>{t['workbench.side.pipeline.autoNote']}</Note>
      </Sec>
    </div>
  );
};

// ── 看片（watch） ─────────────────────────────────────────

const WatchPane: React.FC<{
  onOpenRoom: WorkbenchSidePanesProps['onOpenRoom'];
  /** 运行步骤2（视觉分析：抽帧 + 逐帧描述） */
  onRunStep?: (step: number) => void | Promise<void>;
}> = ({ onOpenRoom, onRunStep }) => {
  const { t } = useI18n();
  const shots = useProjectStore((s) => s.shots);
  const pid = useProjectStore((s) => s.projectId) || '';
  const chunks = useStep5Store((s) => s.videoChunks);
  const vlmFrames = useStep2Store((s) => s.vlmFrames);
  const setVlmFrames = useStep2Store((s) => s.setVlmFrames);
  const updateVlmDescription = useStep2Store((s) => s.updateVlmDescription);
  const step2Running = usePipelineStore((s) => s.stepStatuses[1] === 'running');
  const selectItem = useEditorStore((s) => s.selectItem);
  const activePlaySourceId = usePlayerStore((s) => s.activePlaySource?.id);
  /** 画面描述编辑/确认：防抖 touchArtifact('2') + 落库（与经典步骤2 同口径） */
  const editPersist = useWorkbenchEditPersist('2');
  /** 镜头手动加入成片：touchArtifact('5') + 落库 */
  const matchPersist = useWorkbenchEditPersist('5');
  /** 视觉分析模式（VLM 拼图策略）：真实读写步骤1 extractionConfig.frames.matrixMode（进入步骤2 输入指纹） */
  const extractionConfig = useStep1Store((s) => s.extractionConfig);
  const updateExtractionConfig = useStep1Store((s) => s.updateExtractionConfig);
  const matrixMode = extractionConfig.frames.matrixMode || 'auto';
  const setMatrixMode = (v: string) => {
    if (step2Running || v === matrixMode) return;
    updateExtractionConfig({
      frames: { ...extractionConfig.frames, matrixMode: v as 'auto' | '2x2' | '3x3' | '1x1' },
    });
  };
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'sel'>('all');
  /** 已加入成片的镜头：由手动加入的匹配段反推（chunkData.sourceShotId） */
  const [selected, setSelected] = useState<Set<string>>(
    () =>
      new Set(
        useStep5Store
          .getState()
          .matchResults.map((m) => String((m.chunkData as any)?.sourceShotId || ''))
          .filter(Boolean),
      ),
  );
  /** 双击逐帧描述进入行内编辑，失焦 / Enter 提交，Esc 取消 */
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  /** 帧放大查看（对齐经典步骤2 的点击放大 + ←/→ 切换 + Esc 关闭） */
  const [zoomIndex, setZoomIndex] = useState<number | null>(null);
  /** 故事脉络完整面板折叠（对齐经典步骤2 故事脉络面板） */
  const [storyOpen, setStoryOpen] = useState(false);
  /** 分镜单（S2 ShotSpec 工单）展开态（对齐经典编辑器左侧「分镜单」tab） */
  const [storyboardOpen, setStoryboardOpen] = useState(false);

  useEffect(() => {
    if (zoomIndex == null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoomIndex(null);
      else if (e.key === 'ArrowLeft') setZoomIndex((prev) => (prev != null && prev > 0 ? prev - 1 : prev));
      else if (e.key === 'ArrowRight')
        setZoomIndex((prev) => (prev != null && prev < vlmFrames.length - 1 ? prev + 1 : prev));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomIndex, vlmFrames.length]);

  const confirmed = vlmFrames.filter((f) => f.confirmed).length;
  const storyLines = vlmFrames
    .filter((f) => (f.description || '').trim())
    .map((f) => f.description.trim());

  const toggleFrame = (index: number) => {
    setVlmFrames(vlmFrames.map((f, i) => (i === index ? { ...f, confirmed: !f.confirmed } : f)));
    editPersist.schedule();
  };
  const confirmAll = () => {
    setVlmFrames(vlmFrames.map((f) => ({ ...f, confirmed: true })));
    editPersist.schedule();
  };
  const copyStory = () => {
    const text = storyLines.join('\n\n');
    if (text) void navigator.clipboard?.writeText(text);
  };

  /** 把勾选镜头真正写入成片（手动匹配段），已存在的跳过 */
  const addSelectedToCut = async () => {
    if (selected.size === 0) return;
    const sourceVideoPath =
      useProjectStore.getState().mediaItems.find((m) => m.type === 'video')?.filePath || '';
    const s5 = useStep5Store.getState();
    const existing = new Set(
      s5.matchResults.map((m) => String((m.chunkData as any)?.sourceShotId || '')).filter(Boolean),
    );
    const added: any[] = [];
    shots.forEach((shot, index) => {
      if (!selected.has(shot.id) || existing.has(shot.id)) return;
      const startMs = Math.max(0, Math.round((shot.start || 0) * 1000));
      const endMs = Math.max(startMs + 300, Math.round((shot.end || 0) * 1000));
      const chunkId = `manual_chunk_${shot.id}`;
      const chunk = {
        id: chunkId,
        filePath: shot.filePath || sourceVideoPath,
        startMs,
        endMs,
        thumbnail: shot.imagePath,
        coverPath: shot.imagePath,
        name: `S${pad2(index + 1)}`,
        parentChunkId: chunkId,
        sourceShotId: shot.id,
      };
      added.push({
        id: `manual_${shot.id}`,
        shotId: `manual_${shot.id}`,
        mediaId: chunkId,
        thumbnail: shot.imagePath || '',
        score: 1,
        confirmed: true,
        isUserLocked: true,
        appliedSpeedFactor: 1,
        audioDurationMs: endMs - startMs,
        chunkData: chunk,
        text: shot.aiText || shot.text || shot.visionText || `S${pad2(index + 1)}`,
      });
    });
    if (added.length === 0) {
      AppNotifier.warning(t['workbench.watch.notify.alreadyInCut']);
      setSelected(new Set());
      onOpenRoom('edit');
      return;
    }
    s5.setMatchResults([...s5.matchResults, ...added]);
    await matchPersist.flushNow();
    AppNotifier.success(t['workbench.watch.notify.addedToCut'].replace('{count}', String(added.length)));
    setSelected(new Set());
    onOpenRoom('edit');
  };

  const filteredShots = shots
    .map((shot, index) => ({ shot, index, label: `S${pad2(index + 1)}` }))
    .filter((item) => (filter === 'sel' ? selected.has(item.shot.id) : true))
    .filter((item) => (search.trim() ? item.label.toLowerCase().includes(search.trim().toLowerCase()) : true));

  const toggleShot = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  return (
    <div>
      <Sec
        title={t['workbench.watch.vlm.title']}
        meta={t['workbench.watch.vlm.meta']
          .replace('{mode}', matrixMode === 'auto' ? t['workbench.watch.vlm.modeAuto'] : matrixMode)
          .replace('{count}', String(vlmFrames.length))}
      >
        <Seg
          value={matrixMode}
          onChange={setMatrixMode}
          options={[
            { value: 'auto', label: t['workbench.watch.vlm.modeAuto'] },
            { value: '2x2', label: '2×2' },
            { value: '3x3', label: '3×3' },
            { value: '1x1', label: '1×1' },
          ]}
        />
        <Note>
          {t['workbench.watch.vlm.summary']
            .replace('{total}', String(vlmFrames.length))
            .replace('{confirmed}', String(confirmed))}
        </Note>
        {vlmFrames.length === 0 ? (
          <>
            <Empty>{t['workbench.watch.vlm.empty']}</Empty>
            {onRunStep && (
              <Row
                onClick={() => void onRunStep(2)}
                title={t['workbench.watch.vlm.runTitle']}
                className="text-accent"
              >
                {t['workbench.watch.vlm.goRun']}
              </Row>
            )}
          </>
        ) : (
          <div className="max-h-[260px] overflow-y-auto pr-0.5">
            {vlmFrames.map((frame, index) => (
              <div key={`${frame.url}-${index}`} className="flex items-center gap-2 min-h-[30px] text-[11px]">
                <button
                  onClick={() => setZoomIndex(index)}
                  title={t['workbench.watch.vlm.zoomTitle']}
                  className="shrink-0 w-[32px] h-[21px] rounded-[3px] bg-black/40 overflow-hidden grid place-items-center cursor-pointer outline-none hover:ring-1 hover:ring-white/30"
                >
                  {frame.url ? (
                    <img src={getSafeMediaUrl(frame.url)} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <span className="text-[9px] text-fg-subtle">#{index + 1}</span>
                  )}
                </button>
                <span className="shrink-0 w-[40px] font-mono text-[10px] text-fg-secondary">
                  {frame.timeStr || (frame.timeMs != null ? formatTime(frame.timeMs / 1000) : `#${index + 1}`)}
                </span>
                {editing === index ? (
                  <input
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onBlur={() => {
                      updateVlmDescription(index, draft.trim());
                      editPersist.schedule();
                      setEditing(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.currentTarget.blur();
                      } else if (e.key === 'Escape') {
                        setEditing(null);
                      }
                    }}
                    className="flex-1 min-w-0 h-[22px] px-1.5 rounded-[4px] bg-white/[0.06] text-[11px] text-foreground outline-none"
                  />
                ) : (
                  <div className="flex-1 min-w-0 flex flex-col">
                    <span
                      className="min-w-0 truncate text-foreground/88 cursor-text"
                      title={t['workbench.watch.vlm.descTitle']
                        .replace('{desc}', frame.description || t['workbench.watch.vlm.noDesc'])
                        .replace(
                          '{line}',
                          (frame as any).asrText
                            ? t['workbench.watch.vlm.descLine'].replace('{text}', (frame as any).asrText)
                            : '',
                        )}
                      onDoubleClick={() => {
                        setEditing(index);
                        setDraft(frame.description || '');
                      }}
                    >
                      {frame.description || t['workbench.watch.vlm.noDesc']}
                    </span>
                    <span
                      className="min-w-0 truncate text-[10px] text-emerald-400/80"
                      title={(frame as any).asrText || ''}
                    >
                      {(frame as any).asrText
                        ? t['workbench.watch.vlm.line'].replace('{text}', (frame as any).asrText)
                        : t['workbench.watch.vlm.noLine']}
                    </span>
                  </div>
                )}
                <ConfirmDot
                  on={!!frame.confirmed}
                  onClick={() => toggleFrame(index)}
                  title={t['workbench.watch.vlm.confirmTitle']}
                />
              </div>
            ))}
          </div>
        )}
        <div className="flex gap-1 mt-1.5">
          <ActionBtn onClick={confirmAll} disabled={vlmFrames.length === 0}>
            {t['workbench.watch.vlm.confirmAll']}
          </ActionBtn>
          <ActionBtn
            primary
            disabled={step2Running}
            onClick={() => void onRunStep?.(2)}
          >
            {step2Running
              ? t['workbench.watch.vlm.analyzing']
              : vlmFrames.length > 0
                ? t['workbench.watch.vlm.reanalyze']
                : t['workbench.watch.vlm.run']}
          </ActionBtn>
          <ActionBtn onClick={copyStory} disabled={storyLines.length === 0}>
            {t['workbench.watch.vlm.copyStory']}
          </ActionBtn>
          <ActionBtn onClick={() => setStoryOpen((v) => !v)} disabled={storyLines.length === 0}>
            {storyOpen ? t['workbench.watch.vlm.collapseStory'] : t['workbench.watch.vlm.expandStory']}
          </ActionBtn>
        </div>
        {storyOpen && storyLines.length > 0 && (
          <div className="mt-1.5 max-h-[220px] overflow-y-auto px-2 py-2 rounded-[4px] border border-white/[0.06] bg-white/[0.025]">
            <div className="text-[10px] text-fg-tertiary mb-1">
              {t['workbench.watch.vlm.storyTitle']
                .replace('{count}', String(vlmFrames.length))
                .replace('{confirmed}', String(confirmed))}
            </div>
            <div className="text-[11px] leading-[1.8] text-foreground/85 whitespace-pre-wrap">
              {storyLines.join('\n\n')}
            </div>
          </div>
        )}
        {storyLines.length > 0 && (
          <Note>
            {t['workbench.watch.vlm.storyNote']
              .replace('{confirmed}', String(confirmed))
              .replace('{preview}', storyLines.slice(0, 3).join(' → '))}
            {storyLines.length > 3
              ? t['workbench.watch.vlm.storyMore'].replace('{count}', String(storyLines.length))
              : ''}
          </Note>
        )}
      </Sec>

      <Sec
        title={t['workbench.watch.shots.title']}
        meta={t['workbench.watch.shots.meta']
          .replace('{count}', String(shots.length))
          .replace('{selected}', String(selected.size))}
      >
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t['workbench.watch.shots.searchPlaceholder']}
          className="w-full h-[26px] px-2 mb-1.5 rounded-[4px] bg-white/[0.04] text-[11px] text-foreground/90 placeholder:text-fg-subtle outline-none"
        />
        <Seg
          value={filter}
          onChange={setFilter}
          options={[
            {
              value: 'all',
              label: t['workbench.watch.shots.filterAll'].replace('{count}', String(shots.length)),
            },
            {
              value: 'sel',
              label: t['workbench.watch.shots.filterSel'].replace('{count}', String(selected.size)),
            },
          ]}
        />
        {filteredShots.length === 0 ? (
          <Empty>{t['workbench.watch.shots.empty']}</Empty>
        ) : (
          filteredShots.map(({ shot, label }) => (
            <div key={shot.id} className="flex items-center gap-2 min-h-[28px] text-[11px]">
              <button
                onClick={() => toggleShot(shot.id)}
                aria-pressed={selected.has(shot.id)}
                title={t['workbench.watch.shots.selectTitle']}
                className={`shrink-0 w-[14px] h-[14px] rounded-[3px] border grid place-items-center text-[9px] cursor-pointer outline-none ${
                  selected.has(shot.id)
                    ? 'bg-foreground border-foreground text-background'
                    : 'border-white/25 text-transparent hover:border-white/45'
                }`}
              >
                ✓
              </button>
              <button
                onClick={() => {
                  selectItem(shot.id, 'shot');
                  seekTo(Math.max(0, (shot.start || 0) * 1000));
                }}
                className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer outline-none hover:text-foreground"
                title={t['workbench.watch.shots.locateTitle']}
              >
                <span className="flex-1 min-w-0 truncate">
                  {label} · {formatTime(Math.max(0, shot.start || 0))}
                </span>
                <span className="shrink-0 text-[10px] text-fg-secondary">
                  {t['workbench.watch.shots.available']}
                </span>
              </button>
            </div>
          ))
        )}
        <div className="flex flex-wrap gap-1 mt-1.5">
          <ActionBtn onClick={() => setSelected(new Set(filteredShots.map((i) => i.shot.id)))}>
            {t['workbench.watch.shots.selectAll']}
          </ActionBtn>
          <ActionBtn onClick={() => setSelected(new Set())} disabled={selected.size === 0}>
            {t['workbench.watch.shots.clear']}
          </ActionBtn>
          <ActionBtn primary disabled={selected.size === 0} onClick={() => void addSelectedToCut()}>
            {selected.size > 0
              ? t['workbench.watch.shots.addToCutCount'].replace('{count}', String(selected.size))
              : t['workbench.watch.shots.addToCut']}
          </ActionBtn>
        </div>
        <Note>{t['workbench.watch.shots.note']}</Note>
      </Sec>

      {/* 视频切片：经典编辑器左侧「视频切片」tab 能力对齐（缩略图 + 时长 + 动态标签） */}
      <Sec
        title={t['workbench.watch.chunks.title']}
        meta={t['workbench.watch.chunks.meta'].replace('{count}', String(chunks.length))}
      >
        {chunks.length === 0 ? (
          <Empty>{t['workbench.watch.chunks.empty']}</Empty>
        ) : (
          <div className="max-h-[260px] overflow-y-auto pr-0.5 grid grid-cols-2 gap-2">
            {chunks.map((item: any) => {
              const durMs =
                item.endMs != null && item.startMs != null ? Number(item.endMs) - Number(item.startMs) : 0;
              const active = activePlaySourceId === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => {
                    usePlayerStore.getState().setActivePlaySource(item);
                    const st = usePlayerStore.getState();
                    st.pause();
                    st.seek(0);
                  }}
                  title={item.name || item.fileName || t['workbench.watch.chunks.untitled']}
                  className={`group relative rounded-md border overflow-hidden bg-bg-secondary p-1 text-left cursor-pointer outline-none transition-colors ${
                    active ? 'border-accent ring-1 ring-accent' : 'border-white/[0.08] hover:border-accent/50'
                  }`}
                >
                  <div className="w-full aspect-video bg-black rounded overflow-hidden relative">
                    <img
                      src={getSafeMediaUrl(item.coverPath || item.thumbnail || item.filePath)}
                      alt=""
                      loading="lazy"
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                    />
                    {durMs > 0 && (
                      <span className="absolute bottom-1 right-1 bg-black/75 px-1 py-0.5 rounded text-[10px] font-mono text-white">
                        {(durMs / 1000).toFixed(1)}s
                      </span>
                    )}
                    {Number(item.motionScore) > 0.3 && (
                      <span className="absolute top-1 left-1 bg-amber-500/85 px-1 py-0.5 rounded text-[10px] text-white font-semibold">
                        {t['workbench.watch.chunks.motion']}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-[10px] text-fg-secondary group-hover:text-foreground truncate px-0.5">
                    {item.name ||
                      item.fileName ||
                      t['workbench.watch.chunks.fallbackName'].replace('{id}', String(item.id || '').slice(0, 4))}
                  </div>
                </button>
              );
            })}
          </div>
        )}
        <Note>{t['workbench.watch.chunks.note']}</Note>
      </Sec>

      {/* 分镜单（S2 ShotSpec 工单）：经典编辑器左侧「分镜单」tab 能力对齐 */}
      <Sec
        title={t['workbench.watch.storyboard.title']}
        meta={
          storyboardOpen ? t['workbench.watch.storyboard.expanded'] : t['workbench.watch.storyboard.ticket']
        }
      >
        <button
          onClick={() => setStoryboardOpen((v) => !v)}
          className="w-full h-[26px] rounded-[4px] bg-white/[0.05] hover:bg-white/[0.08] text-[11px] text-fg-secondary hover:text-foreground cursor-pointer outline-none transition-colors"
        >
          {storyboardOpen ? t['workbench.watch.storyboard.collapse'] : t['workbench.watch.storyboard.expand']}
        </button>
        {storyboardOpen && (
          <div className="mt-1.5 rounded-md border border-white/[0.08] max-h-[420px] overflow-y-auto">
            <StoryboardPanel projectId={pid} />
          </div>
        )}
        <Note>{t['workbench.watch.storyboard.note']}</Note>
      </Sec>

      {zoomIndex != null && vlmFrames[zoomIndex] && createPortal(
        <div
          className="fixed inset-0 z-[500] bg-black/70 flex items-center justify-center"
          onClick={() => setZoomIndex(null)}
        >
          <div
            className="max-w-[80vw] max-h-[84vh] flex flex-col gap-2"
            onClick={(e) => e.stopPropagation()}
          >
            {vlmFrames[zoomIndex].url ? (
              <img
                src={getSafeMediaUrl(vlmFrames[zoomIndex].url)}
                alt=""
                className="max-w-[78vw] max-h-[66vh] object-contain rounded-lg bg-black"
              />
            ) : (
              <div className="w-[520px] h-[300px] grid place-items-center rounded-lg bg-bg-secondary text-muted-foreground text-[12px]">
                {t['workbench.watch.zoom.noImage']}
              </div>
            )}
            <div className="flex items-center gap-2 text-[12px] text-white/90">
              <button
                onClick={() => setZoomIndex((p) => (p != null && p > 0 ? p - 1 : p))}
                disabled={zoomIndex <= 0}
                className="shrink-0 w-[26px] h-[26px] grid place-items-center rounded-md bg-white/[0.12] hover:bg-white/[0.2] cursor-pointer outline-none disabled:opacity-30 disabled:cursor-default"
                title={t['workbench.watch.zoom.prevTitle']}
              >
                <ChevronLeft size={16} />
              </button>
              <span className="shrink-0 font-mono">
                {t['workbench.watch.zoom.index']
                  .replace('{index}', String(zoomIndex + 1))
                  .replace('{total}', String(vlmFrames.length))}
                {vlmFrames[zoomIndex].timeStr
                  ? ` · ${vlmFrames[zoomIndex].timeStr}`
                  : vlmFrames[zoomIndex].timeMs != null
                    ? ` · ${formatTime((vlmFrames[zoomIndex].timeMs as number) / 1000)}`
                    : ''}
              </span>
              <button
                onClick={() => setZoomIndex((p) => (p != null && p < vlmFrames.length - 1 ? p + 1 : p))}
                disabled={zoomIndex >= vlmFrames.length - 1}
                className="shrink-0 w-[26px] h-[26px] grid place-items-center rounded-md bg-white/[0.12] hover:bg-white/[0.2] cursor-pointer outline-none disabled:opacity-30 disabled:cursor-default"
                title={t['workbench.watch.zoom.nextTitle']}
              >
                <ChevronRight size={16} />
              </button>
              <span className="flex-1 min-w-0 truncate text-white/75" title={vlmFrames[zoomIndex].description || ''}>
                {vlmFrames[zoomIndex].description || t['workbench.watch.vlm.noDesc']}
              </span>
              <button
                onClick={() => setZoomIndex(null)}
                className="shrink-0 w-[26px] h-[26px] grid place-items-center rounded-md bg-white/[0.12] hover:bg-white/[0.2] cursor-pointer outline-none"
                title={t['workbench.watch.zoom.closeTitle']}
              >
                <X size={15} />
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
};

// ── 编剧（write） ─────────────────────────────────────────

const WritePane: React.FC<{
  onOpenRoom: WorkbenchSidePanesProps['onOpenRoom'];
  /** 运行步骤3（生成/重跑解说稿） */
  onRunStep?: (step: number) => void | Promise<void>;
}> = ({ onOpenRoom, onRunStep }) => {
  const { t } = useI18n();
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const step3Status = usePipelineStore((s) => s.stepStatuses[2]);
  const step3Running = step3Status === 'running';
  const asrLines = useStep1Store((s) => s.asrLines);
  const matches = useStep5Store((s) => s.matchResults);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const chunks = useStep5Store((s) => s.videoChunks);

  const originalVideo = mediaItems.find((item) => item.type === 'video')?.filePath;
  const cutSegments = useMemo(
    () => buildCutSegments(matches, chunks, originalVideo),
    [matches, chunks, originalVideo],
  );

  // 生成参数 / 风格包直接读写步骤3 store（项目级持久化）
  const params = useStep3Store((s) => s.pipelineParams);
  const setParams = useStep3Store((s) => s.setPipelineParams);
  const stylePack = useStep3Store((s) => s.stylePack);
  const setStylePack = useStep3Store((s) => s.setStylePack);
  const speechRate = useStep3Store((s) => s.speechRate);
  const setSpeechRate = useStep3Store((s) => s.setSpeechRate);
  const scriptStyle = useStep3Store((s) => s.scriptStyle);
  const setScriptStyle = useStep3Store((s) => s.setScriptStyle);

  const target = String(params.targetDurationSec ?? 0);
  const audioMode = params.audioStrategy ?? 'smart_keep';
  const persp = params.narrativePerspective;
  const tone = params.emotionTone;
  const kind = params.contentKind ?? 'series';
  const rhythm = params.rhythmMode;
  const hook = String(params.hookIntensity);
  const persona = stylePack.persona;
  const level = String(stylePack.level);
  const STYLE_LABEL_KEYS: Record<string, string> = {
    '爆款短视频': 'workbench.write.style.hot',
    '深度解说': 'workbench.write.style.deep',
    '评述视角': 'workbench.write.style.review',
    '情感叙事': 'workbench.write.style.emotion',
    '悬疑推理': 'workbench.write.style.suspense',
    '硬核科普': 'workbench.write.style.science',
  };
  const personaLabel = t[`workbench.write.pack.persona.${persona}`] || persona;
  const levelLabel = t[`workbench.write.pack.level.${level}`] || level;

  /** 参数改动后尚未重新生成解说文案 */
  const [applied, setApplied] = useState(true);
  /** 步骤3 参数防抖落盘（与经典步骤3 Container 同口径：改参数不点生成也不丢） */
  const paramsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleParamsSave = () => {
    if (paramsSaveTimerRef.current) clearTimeout(paramsSaveTimerRef.current);
    paramsSaveTimerRef.current = setTimeout(() => {
      paramsSaveTimerRef.current = null;
      const pid = useProjectStore.getState().projectId;
      if (!pid) return;
      const s3 = useStep3Store.getState();
      void API.project
        .saveData(pid, {
          pipelineParams: s3.pipelineParams,
          speechRate: s3.speechRate,
          scriptStyle: s3.scriptStyle,
          stylePack: s3.stylePack,
        })
        .catch((e) => console.warn('[工作台] 步骤3 参数落盘失败:', e));
    }, 500);
  };
  useEffect(
    () => () => {
      if (paramsSaveTimerRef.current) clearTimeout(paramsSaveTimerRef.current);
    },
    [],
  );
  /** 步骤3 重新生成完成后复位「待重新生成」提示 */
  useEffect(() => {
    if (step3Status === 'completed') setApplied(true);
  }, [step3Status, paragraphs.length]);
  const touchParams = () => {
    setApplied(false);
    scheduleParamsSave();
  };

  const setTarget = (v: string) => {
    setParams({ ...params, targetDurationSec: Number(v) || 0 });
    touchParams();
  };
  const setAudioMode = (v: string) => {
    setParams({ ...params, audioStrategy: v as 'smart_keep' | 'pure_narration' | 'original_focus' });
    touchParams();
  };
  const setPersp = (v: string) => {
    setParams({ ...params, narrativePerspective: v as 'third' | 'first' | 'second' });
    touchParams();
  };
  const setTone = (v: string) => {
    setParams({
      ...params,
      emotionTone: v as 'neutral' | 'emotional' | 'suspense' | 'epic' | 'comedy',
    });
    touchParams();
  };
  const setKind = (v: string) => {
    setParams({ ...params, contentKind: v as 'movie' | 'series' | 'science' | 'documentary' });
    touchParams();
  };
  const setRhythm = (v: string) => {
    setParams({ ...params, rhythmMode: v as 'short_fast' | 'mixed' | 'slow_soothing' });
    touchParams();
  };
  const setHook = (v: string) => {
    setParams({ ...params, hookIntensity: Number(v) || 0 });
    touchParams();
  };
  const setPersona = (v: string) => {
    setStylePack({ ...stylePack, persona: v as typeof stylePack.persona });
    touchParams();
  };
  const setLevel = (v: string) => {
    setStylePack({ ...stylePack, level: Number(v) as typeof stylePack.level });
    touchParams();
  };

  const narration = paragraphs.filter((p) => p.type === 'narration');
  const originalParas = paragraphs.filter((p) => p.type === 'original_audio');
  const pending = asrLines.filter((l) => l.proofState !== 'confirmed').length;
  const locked = paragraphs.filter((p) => (p as { locked?: boolean }).locked).length;
  /** 字数与写作预算（与经典步骤3 同公式，超预算时提示调篇幅/密度） */
  const totalChars = narration.reduce((n, p) => n + ((p as any).text?.length || 0), 0);
  const totalDurationSec = paragraphs.reduce(
    (s, p) => s + (((p as any).durationMs ?? ((p as any).duration ?? 0) * 1000) / 1000),
    0,
  );
  const budgetT = (params.targetDurationSec ?? 0) > 0 ? params.targetDurationSec! : Math.round(totalDurationSec);
  const budgetChars =
    budgetT > 0
      ? Math.floor(budgetT * speechRate * DENSITY_RATIO_BY_AUDIO_STRATEGY[audioMode] * 0.85)
      : null;
  const overBudgetPct =
    budgetChars !== null && budgetChars > 0 && totalChars > budgetChars
      ? Math.round(((totalChars - budgetChars) / budgetChars) * 100)
      : null;

  return (
    <div>
      <Sec
        title={t['workbench.write.params.title']}
        meta={applied ? t['workbench.write.params.applied'] : t['workbench.write.params.pending']}
      >
        <SField
          label={t['workbench.write.params.styleLabel']}
          value={scriptStyle || '爆款短视频'}
          onChange={(v) => {
            setScriptStyle(v);
            touchParams();
          }}
          options={SCRIPT_STYLES.map((s) => ({
            value: s,
            label: STYLE_LABEL_KEYS[s] ? t[STYLE_LABEL_KEYS[s]] : s,
          }))}
        />
        <SField
          label={t['workbench.write.params.targetLabel']}
          value={target}
          onChange={setTarget}
          options={[
            { value: '0', label: t['workbench.write.params.auto'] },
            { value: '180', label: '180s' },
            { value: '600', label: '600s' },
            { value: '1200', label: '1200s' },
          ]}
        />
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary" title={t['workbench.write.params.customSecondsTitle']}>
            {t['workbench.write.params.customSeconds']}
          </span>
          <input
            type="number"
            min={0}
            step={30}
            value={Number(target) > 0 ? Number(target) : ''}
            placeholder={t['workbench.write.params.auto']}
            onChange={(e) => setTarget(String(Math.max(0, Number(e.target.value) || 0)))}
            className="w-[72px] h-[22px] px-1.5 text-right rounded-[4px] bg-white/[0.05] font-mono text-[11px] text-foreground/90 placeholder:text-fg-subtle outline-none"
          />
        </div>
        <SField
          label={t['workbench.write.params.audioModeLabel']}
          value={audioMode}
          onChange={setAudioMode}
          options={[
            { value: 'smart_keep', label: t['workbench.write.params.audioMode.smart_keep'] },
            { value: 'pure_narration', label: t['workbench.write.params.audioMode.pure_narration'] },
            { value: 'original_focus', label: t['workbench.write.params.audioMode.original_focus'] },
          ]}
        />
        <SField
          label={t['workbench.write.params.perspLabel']}
          value={persp}
          onChange={setPersp}
          options={[
            { value: 'third', label: t['workbench.write.params.persp.third'] },
            { value: 'first', label: t['workbench.write.params.persp.first'] },
            { value: 'second', label: t['workbench.write.params.persp.second'] },
          ]}
        />
        <SField
          label={t['workbench.write.params.toneLabel']}
          value={tone}
          onChange={setTone}
          options={[
            { value: 'neutral', label: t['workbench.write.params.tone.neutral'] },
            { value: 'emotional', label: t['workbench.write.params.tone.emotional'] },
            { value: 'epic', label: t['workbench.write.params.tone.epic'] },
            { value: 'suspense', label: t['workbench.write.params.tone.suspense'] },
            { value: 'comedy', label: t['workbench.write.params.tone.comedy'] },
          ]}
        />
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="shrink-0 text-fg-secondary" title={t['workbench.write.params.rateTitle']}>
            {t['workbench.write.params.rateLabel']}
          </span>
          <span className="inline-flex items-center gap-1">
            <button
              onClick={() => {
                setSpeechRate(Math.max(2, Math.round((speechRate - 0.1) * 10) / 10));
                touchParams();
              }}
              className="w-[18px] h-[18px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.06] hover:text-foreground cursor-pointer outline-none"
              aria-label={t['workbench.write.params.rateDecrease']}
            >
              −
            </button>
            <i className="w-[52px] text-center font-mono not-italic text-[11px] text-foreground/90">
              {t['workbench.write.params.rateValue'].replace('{rate}', speechRate.toFixed(1))}
            </i>
            <button
              onClick={() => {
                setSpeechRate(Math.min(8, Math.round((speechRate + 0.1) * 10) / 10));
                touchParams();
              }}
              className="w-[18px] h-[18px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.06] hover:text-foreground cursor-pointer outline-none"
              aria-label={t['workbench.write.params.rateIncrease']}
            >
              ＋
            </button>
          </span>
        </div>
        <SField
          label={t['workbench.write.params.kindLabel']}
          value={kind}
          onChange={setKind}
          options={[
            { value: 'movie', label: t['workbench.write.params.kind.movie'] },
            { value: 'series', label: t['workbench.write.params.kind.series'] },
            { value: 'science', label: t['workbench.write.params.kind.science'] },
            { value: 'documentary', label: t['workbench.write.params.kind.documentary'] },
          ]}
        />
        <Note>
          {t[`workbench.write.params.kindNote.${kind}`]}
          {t['workbench.write.params.kindNoteSuffix']}
        </Note>
        <SField
          label={t['workbench.write.params.rhythmLabel']}
          value={rhythm}
          onChange={setRhythm}
          options={[
            { value: 'short_fast', label: t['workbench.write.params.rhythm.short_fast'] },
            { value: 'mixed', label: t['workbench.write.params.rhythm.mixed'] },
            { value: 'slow_soothing', label: t['workbench.write.params.rhythm.slow_soothing'] },
          ]}
        />
        <SField
          label={t['workbench.write.params.hookLabel']}
          value={hook}
          onChange={setHook}
          options={[
            { value: '0.3', label: t['workbench.write.params.hook.low'] },
            { value: '0.6', label: t['workbench.write.params.hook.mid'] },
            { value: '0.8', label: t['workbench.write.params.hook.high'] },
          ]}
        />
      </Sec>

      <Sec
        title={t['workbench.write.pack.title']}
        meta={t['workbench.write.pack.meta']
          .replace('{persona}', personaLabel)
          .replace('{level}', levelLabel)}
      >
        <Seg
          value={persona}
          onChange={setPersona}
          options={[
            { value: 'dongbei', label: t['workbench.write.pack.persona.dongbei'] },
            { value: 'jietou', label: t['workbench.write.pack.persona.jietou'] },
            { value: 'animal', label: t['workbench.write.pack.persona.animal'] },
          ]}
        />
        <Seg
          value={level}
          onChange={setLevel}
          options={[
            { value: '0', label: t['workbench.write.pack.level.0'] },
            { value: '1', label: t['workbench.write.pack.level.1'] },
            { value: '2', label: t['workbench.write.pack.level.2'] },
          ]}
        />
        <div className="mt-1 px-1.5 py-1.5 rounded-[4px] border border-white/[0.06] bg-white/[0.025]">
          <div className="text-[10px] text-fg-tertiary mb-0.5">{t['workbench.write.pack.sampleTitle']}</div>
          <p className="text-[11px] leading-[1.65] text-foreground/85">
            {STYLE_PERSONAS[stylePack.persona].samples[stylePack.level]}
          </p>
        </div>
        {(() => {
          const tuning = resolveStylePackSubtitleTuning(stylePack);
          const lineLimit = 16 + tuning.lineWidthDelta;
          return (
            <Note>
              {t['workbench.write.pack.current']
                .replace('{persona}', personaLabel)
                .replace('{level}', levelLabel)
                .replace('{pause}', String(resolveStylePackPauseMs(stylePack)))
                .replace('{lineLimit}', String(lineLimit))}
              {tuning.fontSizeScale !== 1 &&
                t['workbench.write.pack.fontScale'].replace('{scale}', String(tuning.fontSizeScale))}
              {tuning.strokeWidthScale !== 1 &&
                t['workbench.write.pack.strokeScale'].replace('{scale}', String(tuning.strokeWidthScale))}
            </Note>
          );
        })()}
        <div className="flex flex-wrap gap-1 mt-1">
          <ActionBtn
            primary
            disabled={step3Running}
            onClick={() => {
              setApplied(true);
              onOpenRoom('writer');
              void onRunStep?.(3);
            }}
          >
            {step3Running
              ? t['workbench.write.pack.generating']
              : applied
                ? t['workbench.write.pack.applyRegen']
                : t['workbench.write.pack.changedRegen']}
          </ActionBtn>
          <ActionBtn onClick={() => onOpenRoom('writer')}>{t['workbench.write.pack.viewScript']}</ActionBtn>
          <ActionBtn
            onClick={() => {
              const text = paragraphs
                .map((p) => (p.type === 'narration' ? p.text : ''))
                .filter(Boolean)
                .join('\n');
              if (text) void navigator.clipboard?.writeText(text);
            }}
          >
            {t['workbench.write.pack.copyAll']}
          </ActionBtn>
        </div>
        {applied ? (
          <Note>{t['workbench.write.pack.appliedNote']}</Note>
        ) : (
          <div className="mt-1 mb-1 px-1.5 py-1 rounded-[4px] border border-amber-500/30 bg-amber-500/[0.07] text-[10px] leading-[1.6] text-amber-200/90">
            {t['workbench.write.pack.pendingNote']}
          </div>
        )}
      </Sec>

      <Sec
        title={t['workbench.write.script.title']}
        meta={t['workbench.write.script.meta'].replace('{count}', String(paragraphs.length))}
      >
        <KV
          label={t['workbench.write.script.narrationLabel']}
          value={`${narration.length} / ${originalParas.length}`}
        />
        <KV
          label={t['workbench.write.script.charsLabel']}
          value={t['workbench.write.script.charsValue']
            .replace('{chars}', String(totalChars))
            .replace('{budget}', String(budgetChars ?? '—'))}
          title={
            overBudgetPct !== null
              ? t['workbench.write.script.overBudgetTitle'].replace('{pct}', String(overBudgetPct))
              : t['workbench.write.script.budgetTitle']
          }
        />
        <KV
          label={t['workbench.write.script.pendingLabel']}
          value={t['workbench.write.script.pendingValue'].replace('{count}', String(pending))}
          onClick={() => onOpenRoom('asr')}
          title={t['workbench.write.script.pendingTitle']}
        />
        <KV
          label={t['workbench.write.script.lockedLabel']}
          value={t['workbench.write.script.lockedValue'].replace('{count}', String(locked))}
        />
        {overBudgetPct !== null && (
          <div className="mt-1 mb-1 px-1.5 py-1 rounded-[4px] border border-red-500/30 bg-red-500/[0.07] text-[10px] leading-[1.6] text-red-400/90">
            {t['workbench.write.script.overBudgetWarn']
              .replace('{chars}', String(totalChars))
              .replace('{budget}', String(budgetChars))
              .replace('{pct}', String(overBudgetPct))}
          </div>
        )}
      </Sec>

      <Sec
        title={t['workbench.write.segments.title']}
        meta={t['workbench.write.segments.meta']
          .replace('{count}', String(cutSegments.length))
          .replace('{confirmed}', String(matches.filter((m) => m.confirmed).length))}
      >
        {cutSegments.length === 0 ? (
          <Empty>{t['workbench.write.segments.empty']}</Empty>
        ) : (
          cutSegments.map((seg, index) => (
            <Row
              key={seg.id}
              onClick={() => {
                seekTo(seg.cutIn);
                onOpenRoom('edit');
              }}
              title={seg.text || t['workbench.write.segments.locate']}
            >
              <span className="shrink-0 font-mono text-[10px] text-fg-secondary">P{pad2(index + 1)}</span>
              <span className="flex-1 min-w-0 truncate text-foreground/88">
                {seg.text || '—'}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-fg-secondary">
                {formatTime(seg.cutIn / 1000)}–{formatTime(seg.cutOut / 1000)}
              </span>
            </Row>
          ))
        )}
      </Sec>
    </div>
  );
};

// ── 播音（voice） ─────────────────────────────────────────

const VoicePane: React.FC<{ onOpenRoom: WorkbenchSidePanesProps['onOpenRoom']; onRunStep?: WorkbenchSidePanesProps['onRunStep'] }> = ({ onOpenRoom, onRunStep }) => {
  const { t } = useI18n();
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const ttsResults = useStep4Store((s) => s.ttsResults);

  // 引擎 / 语速 / 情绪参数直接读写步骤4 store（项目级持久化）
  const engine = useStep4Store((s) => s.ttsEngine);
  const setEngine = useStep4Store((s) => s.setTtsEngine);
  const speed = useStep4Store((s) => s.speechRate);
  const setSpeed = useStep4Store((s) => s.setSpeechRate);
  const emotionOn = useStep4Store((s) => s.emotionProsody);
  const setEmotionOn = useStep4Store((s) => s.setEmotionProsody);
  const emotionLevel = useStep4Store((s) => s.emotionStrength);
  const setEmotionLevel = useStep4Store((s) => s.setEmotionStrength);
  /** 主用音色：直接读写步骤4 store（随项目快照落库，重开项目保持） */
  const globalVoiceId = useStep4Store((s) => s.ttsVoiceId);
  const selectVoiceManual = useStep4Store((s) => s.selectVoiceManual);
  const setTtsVoiceId = useStep4Store((s) => s.setTtsVoiceId);
  const resetVoiceFollow = useStep4Store((s) => s.resetVoiceFollow);
  const voiceManual = useStep4Store((s) => s.voiceManual);
  /** 风格包人格：未手选音色时音色跟随风格包自动切换 */
  const stylePack = useStep3Store((s) => s.stylePack);
  const stylePersona = stylePack?.persona || 'northeast';
  /** 句尾停顿风格包默认值：手调后显示「已自定义（默认 xxx ms）」 */
  const pauseDefaultMs = resolveStylePackPauseMs(stylePack);
  const [voiceOptions, setVoiceOptions] = useState<{ id: string; name: string; lang?: string }[]>([]);
  /** 音色选择区折叠状态（默认展开，与经典步骤4 同口径） */
  const [voicesCollapsed, setVoicesCollapsed] = useState(false);
  /** 响度统一 / 句尾停顿：直接读写步骤4 store（与经典面板同源，随步骤4 合成参数生效） */
  const loudOn = useStep4Store((s) => s.loudnessNorm);
  const setLoudOn = useStep4Store((s) => s.setLoudnessNorm);
  const pauseMs = useStep4Store((s) => s.pauseMs);
  const setPauseMs = useStep4Store((s) => s.setPauseMs);
  const selectPauseMs = useStep4Store((s) => s.selectPauseMs);
  const pauseManual = useStep4Store((s) => s.pauseManual);
  const resetPauseFollow = useStep4Store((s) => s.resetPauseFollow);

  /** 步骤4 参数即时持久化（与经典 Container 同口径：500ms 防抖写项目 metadata，改完不合成直接关窗也不丢） */
  const ttsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleTtsSave = useCallback(() => {
    if (ttsSaveTimerRef.current) clearTimeout(ttsSaveTimerRef.current);
    ttsSaveTimerRef.current = setTimeout(() => {
      const pid = useProjectStore.getState().projectId;
      if (!pid) return;
      const s4 = useStep4Store.getState();
      void API.project
        .saveData(pid, {
          ttsEngine: s4.ttsEngine,
          ttsVoiceId: s4.ttsVoiceId,
          ttsSpeechRate: s4.speechRate,
          ttsPauseMs: s4.pauseMs,
          ttsPauseManual: s4.pauseManual,
          ttsVoiceManual: s4.voiceManual,
          ttsEmotionProsody: s4.emotionProsody,
          ttsEmotionStrength: s4.emotionStrength,
          ttsLoudnessNorm: s4.loudnessNorm,
        })
        .catch(() => undefined);
    }, 500);
  }, []);
  useEffect(
    () => () => {
      if (ttsSaveTimerRef.current) clearTimeout(ttsSaveTimerRef.current);
    },
    [],
  );
  /** 当前风格包对应的 Edge 推荐音色（仅 Edge 参与跟随，与经典步骤4 同源） */
  const recommendedVoiceId = STYLE_PERSONA_EDGE_VOICE[stylePersona];
  /** 跟随风格包：Edge 引擎下未手选音色时，人格变化同步推荐音色并落库 */
  useEffect(() => {
    if (engine !== 'edge' || voiceManual) return;
    if (globalVoiceId === recommendedVoiceId) return;
    setTtsVoiceId(recommendedVoiceId);
    scheduleTtsSave();
  }, [engine, voiceManual, recommendedVoiceId, globalVoiceId, setTtsVoiceId, scheduleTtsSave]);
  /** 跟随风格包：未手调句尾停顿时，人格/浓度变化同步解析默认停顿并落库 */
  useEffect(() => {
    if (pauseManual) return;
    if (pauseMs === pauseDefaultMs) return;
    setPauseMs(pauseDefaultMs);
    scheduleTtsSave();
  }, [pauseManual, pauseMs, pauseDefaultMs, setPauseMs, scheduleTtsSave]);

  const changeEngine = (v: string) => {
    setEngine(v);
    scheduleTtsSave();
  };
  const selectVoice = (id: string) => {
    selectVoiceManual(id);
    scheduleTtsSave();
  };
  const resetVoice = () => {
    setTtsVoiceId('');
    resetVoiceFollow();
    scheduleTtsSave();
  };
  const changeSpeed = (v: number) => {
    setSpeed(v);
    scheduleTtsSave();
  };
  const changeEmotionOn = (v: boolean) => {
    setEmotionOn(v);
    scheduleTtsSave();
  };
  const changeEmotionLevel = (v: 'weak' | 'normal' | 'strong') => {
    setEmotionLevel(v);
    scheduleTtsSave();
  };
  const changeLoudOn = (v: boolean) => {
    setLoudOn(v);
    scheduleTtsSave();
  };
  const changePauseMs = (v: number) => {
    selectPauseMs(v);
    scheduleTtsSave();
  };
  const resetPause = () => {
    resetPauseFollow();
    scheduleTtsSave();
  };

  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** 播放令牌：切换播放源时递增，防止异步回调覆盖新状态 */
  const playTokenRef = useRef(0);
  /** 顺序播放队列与游标 */
  const seqQueueRef = useRef<{ id: string; url: string }[]>([]);
  const seqCursorRef = useRef(0);
  const [playingId, setPlayingId] = useState<string | null>(null);
  /** 正在试听的音色 id（独立于段落播放，避免互相覆盖） */
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const [seqState, setSeqState] = useState<'idle' | 'playing' | 'paused'>('idle');
  const [seqIdx, setSeqIdx] = useState<number | null>(null);
  /** 顺序播放当前段 DOM 引用：自动滚动到可见区（与经典步骤4 sequentialIdx 同口径） */
  const seqRowRefs = useRef<Record<string, HTMLDivElement | null>>({});
  useEffect(() => {
    if (seqState !== 'playing' || seqIdx == null) return;
    const id = seqQueueRef.current[seqIdx]?.id;
    if (id) seqRowRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [seqState, seqIdx]);
  /** 单段合成进行中的段落 id */
  const [singleSynthId, setSingleSynthId] = useState<string | null>(null);
  const narration = paragraphs.filter((p) => p.type === 'narration');
  const ready = ttsResults.filter((t) => !!t.audioUrl).length;
  /** 失败段数（有结果但 _failed 或无 audioUrl，与经典步骤4 四态判定同口径） */
  const failedCount = ttsResults.filter((t) => (t as any)._failed || !t.audioUrl).length;
  const mediaPath = useProjectStore((s) => s.mediaItems.find((m) => m.type === 'video')?.filePath);

  /** 项目角色：音色写回 roles[].voiceId，TTS 按 shot.roleId 自动取用（真落库） */
  const projectRoles = useProjectStore((s) => s.roles);
  const updateRole = useProjectStore((s) => s.updateRole);

  /** 音色列表按当前引擎拉取，避免写入该引擎不支持的 voiceId */
  useEffect(() => {
    let alive = true;
    void API.voice
      .listByEngine(engine)
      .then((list: any) => {
        const arr = Array.isArray(list) ? list : list?.voices || [];
        if (alive && arr.length > 0) {
          setVoiceOptions(
            arr.map((v: any) => ({
              id: String(v.id || v.voiceId || ''),
              name: String(v.name || v.id || ''),
              lang: String(v.lang || v.locale || ''),
            })),
          );
        }
      })
      .catch(() => {
        /** 拉取失败保留空态，宁可不显示也不写非法音色 */
      });
    return () => {
      alive = false;
    };
  }, [engine]);

  const voiceLabel = (id?: string) =>
    voiceOptions.find((v) => v.id === id)?.name || id || t['workbench.voice.followPack'];
  /** 角色循环切换音色：写回项目角色，UI 与后续配音同源 */
  const cycleRoleVoice = (roleId: string, currentId?: string) => {
    if (voiceOptions.length === 0) return;
    const idx = voiceOptions.findIndex((v) => v.id === currentId);
    const next = voiceOptions[(idx + 1) % voiceOptions.length];
    if (!next) return;
    updateRole(roleId, { voiceId: next.id });
    /** 角色音色必须立即落库：重开项目/导出都读 DB 里的角色档案 */
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
  };

  const urls = ttsResults.map((t) => t.audioUrl).filter((u): u is string => !!u);

  /** 停止全部播放并复位播放状态 */
  const stopAll = () => {
    playTokenRef.current += 1;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    audioRef.current = null;
    setPlayingId(null);
    setPreviewingVoiceId(null);
    setSeqState('idle');
    setSeqIdx(null);
  };

  useEffect(() => () => {
    audioRef.current?.pause();
  }, []);

  /** 单段播放：停止当前播放后播放指定音频 */
  const playUrl = (url?: string, id?: string) => {
    if (!url) return;
    stopAll();
    const token = ++playTokenRef.current;
    const audio = new Audio(url);
    audioRef.current = audio;
    setPlayingId(id || null);
    audio.onended = () => {
      if (playTokenRef.current === token) setPlayingId(null);
    };
    audio.onerror = () => {
      if (playTokenRef.current !== token) return;
      setPlayingId(null);
      AppNotifier.warning(t['workbench.voice.warn.audioLoadFail']);
    };
    void audio.play().catch(() => {
      if (playTokenRef.current === token) setPlayingId(null);
    });
  };

  /** 音色试听文本：按音色语言选择示例句（与经典步骤4 Container 同口径） */
  const getPreviewText = (voiceId: string, lang?: string): string => {
    const lower = (lang || '').toLowerCase();
    if (lower.startsWith('english') || lower.startsWith('en') || voiceId.startsWith('en-')) {
      return 'Welcome to Zentect, this is a voice synthesis preview.';
    }
    if (lower.startsWith('japanese') || lower.startsWith('ja') || voiceId.startsWith('ja-')) {
      return 'Zentectへようこそ、これは音声合成のテストです。';
    }
    return '你好，欢迎使用 Zentect，这是当前音色的试听效果。';
  };

  /** 逐音色试听：调用真实音色预览接口，按当前语速与句尾停顿合成示例音频 */
  const previewVoice = async (voiceId: string) => {
    if (!voiceId) return;
    if (previewingVoiceId === voiceId) {
      stopAll();
      return;
    }
    stopAll();
    setPreviewingVoiceId(voiceId);
    const token = ++playTokenRef.current;
    try {
      const s4 = useStep4Store.getState();
      const voice = voiceOptions.find((v) => v.id === voiceId);
      const text = getPreviewText(voiceId, voice?.lang);
      const result: any = await API.voice.preview(
        s4.ttsEngine,
        voiceId,
        text,
        s4.speechRate ?? 1.0,
        s4.pauseMs,
        useProjectStore.getState().projectId || undefined,
      );
      if (playTokenRef.current !== token) return;
      const audioPath = result?.audioPath;
      if (!audioPath) {
        setPreviewingVoiceId(null);
        AppNotifier.warning(t['workbench.voice.warn.previewFail']);
        return;
      }
      let url = String(audioPath);
      if (!url.startsWith('http') && !url.startsWith('magic://')) {
        url = `magic://local/${url.replace(/\\/g, '/')}`;
      }
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => {
        if (playTokenRef.current === token) setPreviewingVoiceId(null);
      };
      audio.onerror = () => {
        if (playTokenRef.current === token) setPreviewingVoiceId(null);
      };
      void audio.play().catch(() => {
        if (playTokenRef.current === token) setPreviewingVoiceId(null);
      });
    } catch (err: any) {
      if (playTokenRef.current === token) setPreviewingVoiceId(null);
      AppNotifier.error(
        t['workbench.voice.error.previewFail'].replace('{error}', String(err?.message || err)),
      );
    }
  };

  /** 原声段试听：按原片时间窗截取音频（与经典步骤4 同源） */
  const playOriginal = (p: any) => {
    const startMs = p?.audioSource?.sourceStartMs;
    const endMs = p?.audioSource?.sourceEndMs;
    if (!mediaPath || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      AppNotifier.warning(t['workbench.voice.warn.originalWindow']);
      return;
    }
    const url = `${getSafeMediaUrl(mediaPath)}?start=${Math.round(startMs)}&end=${Math.round(endMs)}`;
    playUrl(url, p.id);
  };

  /** 试听当前段：取播放头所在（或其后最近的）配音段 */
  const auditionCurrent = () => {
    const nowMs = usePlayerStore.getState().currentTime * 1000;
    const target =
      narration.find((p) => (p.startMs || 0) >= nowMs) || narration.find((p) => (p.startMs || 0) <= nowMs);
    if (!target) return;
    const tts = ttsResults.find((t) => (t.id || t.shotId) === target.id && !!t.audioUrl);
    if (tts?.audioUrl) playUrl(tts.audioUrl, target.id);
    else onOpenRoom('writer');
  };

  /** 顺序播放队列：按段落顺序收集已合成成功的配音 */
  const buildSeqQueue = () => {
    const list = useStep3Store.getState().scriptParagraphs;
    const results = useStep4Store.getState().ttsResults;
    const queue: { id: string; url: string }[] = [];
    for (const p of list) {
      if (p.type !== 'narration') continue;
      const r = results.find((t) => (t.id || t.shotId) === p.id && !!t.audioUrl);
      if (r?.audioUrl) queue.push({ id: p.id, url: r.audioUrl });
    }
    return queue;
  };

  const playSeqAt = (token: number) => {
    if (playTokenRef.current !== token) return;
    const queue = seqQueueRef.current;
    const cursor = seqCursorRef.current;
    if (cursor >= queue.length) {
      setSeqState('idle');
      setSeqIdx(null);
      setPlayingId(null);
      return;
    }
    const item = queue[cursor];
    const audio = new Audio(item.url);
    audioRef.current = audio;
    setSeqIdx(cursor);
    /** 同步高亮当前播放段（与经典步骤4 当前播放卡片高亮同口径） */
    setPlayingId(item.id);
    const advance = () => {
      if (playTokenRef.current !== token) return;
      seqCursorRef.current = cursor + 1;
      playSeqAt(token);
    };
    audio.onended = advance;
    audio.onerror = advance;
    void audio.play().catch(advance);
  };

  /** 全部播放 / 暂停 / 继续 */
  const toggleSeq = () => {
    if (seqState === 'playing') {
      audioRef.current?.pause();
      setSeqState('paused');
      return;
    }
    if (seqState === 'paused' && audioRef.current) {
      void audioRef.current.play().catch(() => {});
      setSeqState('playing');
      return;
    }
    const queue = buildSeqQueue();
    if (queue.length === 0) {
      AppNotifier.warning(t['workbench.voice.warn.noTts']);
      return;
    }
    stopAll();
    seqQueueRef.current = queue;
    seqCursorRef.current = 0;
    setSeqState('playing');
    const token = ++playTokenRef.current;
    playSeqAt(token);
  };

  /** 单段合成：仅合成指定解说段，写回 ttsResults 并落库（与经典步骤4 单段合成同口径） */
  const handleSingleSynth = async (p: any) => {
    if (singleSynthId) return;
    const pid = useProjectStore.getState().projectId;
    if (!pid) {
      AppNotifier.warning(t['workbench.voice.warn.noProject']);
      return;
    }
    if (!p?.text) {
      AppNotifier.warning(t['workbench.voice.warn.noText']);
      return;
    }
    const s4 = useStep4Store.getState();
    setSingleSynthId(p.id);
    stopAll();
    try {
      const result = await API.ai.runSingleTTS(pid, {
        id: p.id,
        text: p.text,
        voiceId: s4.ttsVoiceId || undefined,
        speechRate: s4.speechRate ?? 1.0,
        pauseMs: s4.pauseMs,
        provider: s4.ttsEngine || 'edge',
        emotion: p.emotion,
        emotionProsody: s4.emotionProsody,
        emotionStrength: s4.emotionStrength,
        loudnessNorm: s4.loudnessNorm,
      });
      const audioPath = result?.audioPath || '';
      let audioUrl = audioPath;
      if (audioUrl && !audioUrl.startsWith('http') && !audioUrl.startsWith('magic://')) {
        audioUrl = `magic://local/${audioUrl.replace(/\\/g, '/')}`;
      }
      const entry: any = {
        id: p.id,
        shotId: p.id,
        audioUrl,
        duration: p.duration || 0,
        _failed: !audioPath,
        _error: !audioPath ? result?.error || t['workbench.voice.error.synthFail'] : '',
      };
      const cur = useStep4Store.getState().ttsResults || [];
      const idxIn = cur.findIndex((r: any) => (r.id || r.shotId) === p.id);
      const next = idxIn >= 0 ? cur.map((r: any, i: number) => (i === idxIn ? entry : r)) : [...cur, entry];
      useStep4Store.getState().setTtsResults(next);
      if (!audioPath) {
        AppNotifier.error(t['workbench.voice.error.segmentFail'].replace('{error}', result?.error || ''));
        void markArtifactsStale(['4', '5']);
      } else {
        AppNotifier.success(t['workbench.voice.success.segmentDone']);
        void touchArtifact('4');
        void persistProjectSnapshot(pid).catch(() => undefined);
      }
    } catch (err: any) {
      const cur = useStep4Store.getState().ttsResults || [];
      const entry: any = {
        id: p.id,
        shotId: p.id,
        audioUrl: '',
        duration: p.duration || 0,
        _failed: true,
        _error: err?.message || t['workbench.voice.error.synthFail'],
      };
      const idxIn = cur.findIndex((r: any) => (r.id || r.shotId) === p.id);
      const next = idxIn >= 0 ? cur.map((r: any, i: number) => (i === idxIn ? entry : r)) : [...cur, entry];
      useStep4Store.getState().setTtsResults(next);
      AppNotifier.error(t['workbench.voice.error.segmentFail'].replace('{error}', err?.message || ''));
      void markArtifactsStale(['4', '5']);
    } finally {
      setSingleSynthId(null);
    }
  };

  const step4Running = usePipelineStore((s) => s.stepStatuses[3] === 'running');
  const pipelineProgress = usePipelineStore((s) => s.pipelineProgress);

  return (
    <div>
      <Sec
        title={t['workbench.voice.title']}
        meta={
          ready > 0
            ? t['workbench.voice.meta.generated']
                .replace('{ready}', String(ready))
                .replace('{total}', String(narration.length))
            : t['workbench.voice.meta.pending'].replace('{total}', String(narration.length))
        }
      >
        <div className="flex items-center gap-1.5">
          <ActionBtn
            primary
            onClick={() => void onRunStep?.(4)}
            disabled={step4Running || narration.length === 0}
          >
            {step4Running
              ? t['workbench.voice.running'].replace('{percent}', String(Math.round(pipelineProgress)))
              : ready > 0
                ? t['workbench.voice.regenerate']
                : t['workbench.voice.generate']}
          </ActionBtn>
          <ActionBtn onClick={toggleSeq} disabled={urls.length === 0}>
            {seqState === 'playing'
              ? t['workbench.voice.pausePlay']
              : seqState === 'paused'
                ? t['workbench.voice.resumePlay']
                : t['workbench.voice.playAll']}
          </ActionBtn>
          {seqState !== 'idle' && (
            <ActionBtn onClick={stopAll}>{t['workbench.voice.stop']}</ActionBtn>
          )}
        </div>
        {seqState !== 'idle' && seqIdx != null && (
          <Note>
            {t['workbench.voice.seqProgress']
              .replace('{state}', seqState === 'paused' ? t['workbench.voice.seqPaused'] : t['workbench.voice.seqPlaying'])
              .replace('{index}', pad2(seqIdx + 1))
              .replace('{total}', String(urls.length))}
          </Note>
        )}
        {narration.length === 0 && <Note>{t['workbench.voice.note.needScript']}</Note>}
        {(() => {
          const originalCount = paragraphs.filter((p) => p.type === 'original_audio').length;
          return originalCount > 0 ? (
            <Note>
              {t['workbench.voice.note.originalKeep'].replace('{count}', String(originalCount))}
            </Note>
          ) : null;
        })()}
      </Sec>

      <Sec
        title={t['workbench.voice.engine.title']}
        meta={engine === 'edge' ? 'Edge TTS' : engine === 'doubao' ? t['workbench.voice.engine.doubao'] : 'Kokoro'}
      >
        <Seg
          value={engine}
          onChange={changeEngine}
          disabled={step4Running}
          options={[
            { value: 'edge', label: 'Edge TTS' },
            { value: 'doubao', label: t['workbench.voice.engine.doubao'] },
            { value: 'kokoro', label: 'Kokoro' },
          ]}
        />
      </Sec>

      <Sec
        title={t['workbench.voice.voice.title']}
        meta={t['workbench.voice.voice.meta']
          .replace('{voice}', voiceLabel(globalVoiceId))
          .replace('{count}', String(voiceOptions.length))}
      >
        <button
          onClick={() => setVoicesCollapsed((v) => !v)}
          className="w-full flex items-center justify-between gap-2 mb-1 text-[11px] text-fg-secondary hover:text-foreground cursor-pointer outline-none"
          title={
            voicesCollapsed
              ? t['workbench.voice.voice.expandTitle']
              : t['workbench.voice.voice.collapseTitle']
          }
        >
          <span>{t['workbench.voice.voice.selectLabel']}</span>
          {voicesCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        </button>
        {!voicesCollapsed && (
          <>
            {engine === 'edge' && (
              <div className="flex items-center justify-between gap-2 mb-1 px-0.5 text-[10px] text-fg-tertiary">
                <span>
                  {voiceManual
                    ? t['workbench.voice.voice.manualNote']
                    : t['workbench.voice.voice.followNote'].replace(
                        '{persona}',
                        STYLE_PERSONAS[stylePersona]?.name || stylePersona,
                      )}
                </span>
                {voiceManual && (
                  <button
                    onClick={resetVoice}
                    className="text-accent hover:underline cursor-pointer outline-none"
                  >
                    {t['workbench.voice.voice.resumeFollow']}
                  </button>
                )}
              </div>
            )}
            {voiceOptions.length === 0 ? (
              <Empty>{t['workbench.voice.voice.loading']}</Empty>
            ) : (
              <div className="max-h-[168px] overflow-y-auto pr-0.5">
                {voiceOptions.map((item) => (
                  <div key={item.id} className="flex items-center gap-1.5 min-h-[28px] text-[11px]">
                    <button
                      onClick={() => selectVoice(item.id)}
                      title={t['workbench.voice.voice.setPrimaryTitle']}
                      className="flex-1 min-w-0 flex items-center justify-between gap-2 px-1 -mx-1 rounded-[4px] hover:bg-white/[0.04] cursor-pointer outline-none"
                    >
                      <span className="shrink-0 text-fg-secondary">
                        {item.id === globalVoiceId
                          ? t['workbench.voice.voice.primary']
                          : t['workbench.voice.voice.alternate']}
                      </span>
                      <b className="min-w-0 flex-1 truncate text-right font-normal text-foreground/90">{item.name}</b>
                      {item.lang && (
                        <span className="shrink-0 text-[9px] text-fg-tertiary">{item.lang}</span>
                      )}
                    </button>
                    <button
                      onClick={() => void previewVoice(item.id)}
                      title={
                        previewingVoiceId === item.id
                          ? t['workbench.voice.voice.stopPreview']
                          : t['workbench.voice.voice.previewTitle']
                      }
                      className={`shrink-0 w-[20px] h-[20px] grid place-items-center rounded-[4px] cursor-pointer outline-none ${
                        previewingVoiceId === item.id
                          ? 'bg-white/[0.12] text-foreground'
                          : 'text-fg-secondary hover:bg-white/[0.09] hover:text-foreground'
                      }`}
                    >
                      {previewingVoiceId === item.id ? <Square size={9} /> : <Play size={10} />}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        <div className="flex gap-1 mt-1">
          <ActionBtn onClick={resetVoice}>
            {t['workbench.voice.voice.resumeFollowPack']}
          </ActionBtn>
          <ActionBtn
            onClick={() => void previewVoice(globalVoiceId || voiceOptions[0]?.id || '')}
            disabled={voiceOptions.length === 0}
          >
            {previewingVoiceId ? t['workbench.voice.voice.stopPreview'] : t['workbench.voice.voice.preview']}
          </ActionBtn>
        </div>
      </Sec>

      <Sec
        title={t['workbench.voice.params.title']}
        meta={t['workbench.voice.params.meta'].replace('{count}', String(ready))}
      >
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary">{t['workbench.voice.params.speed']}</span>
          <span className="inline-flex items-center gap-1">
            <button
              onClick={() => changeSpeed(Math.max(0.5, Math.round((speed - 0.1) * 10) / 10))}
              className="w-[18px] h-[18px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.06] hover:text-foreground cursor-pointer outline-none"
              aria-label={t['workbench.voice.params.speedDecrease']}
            >
              −
            </button>
            <i className="w-[40px] text-center font-mono not-italic text-[11px] text-foreground/90">{speed.toFixed(1)}x</i>
            <button
              onClick={() => changeSpeed(Math.min(2, Math.round((speed + 0.1) * 10) / 10))}
              className="w-[18px] h-[18px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.06] hover:text-foreground cursor-pointer outline-none"
              aria-label={t['workbench.voice.params.speedIncrease']}
            >
              ＋
            </button>
          </span>
        </div>
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary" title={t['workbench.voice.params.emotionTitle']}>
            {t['workbench.voice.params.emotion']}
          </span>
          <Switch
            on={emotionOn}
            onChange={changeEmotionOn}
            label={t['workbench.voice.params.emotion']}
          />
        </div>
        <Seg
          value={emotionLevel}
          onChange={changeEmotionLevel}
          disabled={!emotionOn}
          options={[
            { value: 'weak', label: t['workbench.voice.params.emotionWeak'] },
            { value: 'normal', label: t['workbench.voice.params.emotionNormal'] },
            { value: 'strong', label: t['workbench.voice.params.emotionStrong'] },
          ]}
        />
        <div className="text-[10px] text-fg-tertiary leading-[1.5] -mt-0.5 mb-1">
          {t['workbench.voice.params.emotionDesc']}
        </div>
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary" title={t['workbench.voice.params.loudTitle']}>
            {t['workbench.voice.params.loud']}
          </span>
          <Switch on={loudOn} onChange={changeLoudOn} label={t['workbench.voice.params.loud']} />
        </div>
        <div className="text-[10px] text-fg-tertiary leading-[1.5] -mt-0.5 mb-1">
          {t['workbench.voice.params.loudDesc']}
        </div>
        <div className="flex items-center justify-between h-[28px] text-[11px]">
          <span className="text-fg-secondary" title={t['workbench.voice.params.pauseTitle']}>
            {t['workbench.voice.params.pause']}
            <span className="ml-1 text-[10px] text-fg-tertiary">
              {t['workbench.voice.params.pauseEdgeOnly']}
            </span>
          </span>
          <Stepper
            value={pauseMs}
            onChange={changePauseMs}
            min={0}
            max={400}
            step={20}
            suffix="ms"
            width="w-[52px]"
            disabled={engine !== 'edge'}
          />
        </div>
        <Note>
          {t['workbench.voice.params.pauseSummary']
            .replace('{count}', String(ready))
            .replace(
              '{duration}',
              formatTime(Math.max(0, (ready * (14 + pauseMs / 1000)) || 0)),
            )
            .replace('{pause}', String(pauseMs))}
          {' · '}
          {pauseManual
            ? t['workbench.voice.params.pauseCustom'].replace('{pause}', String(pauseDefaultMs))
            : t['workbench.voice.params.pauseFollow']
                .replace('{persona}', STYLE_PERSONAS[stylePersona]?.name || stylePersona)
                .replace('{pause}', String(pauseDefaultMs))}
          {pauseManual && (
            <button
              onClick={resetPause}
              className="ml-1.5 underline underline-offset-2 hover:text-foreground cursor-pointer outline-none"
            >
              {t['workbench.voice.voice.resumeFollowPack']}
            </button>
          )}
        </Note>
        <div className="flex gap-1 mt-1">
          <ActionBtn onClick={auditionCurrent} disabled={narration.length === 0}>
            {t['workbench.voice.params.auditionCurrent']}
          </ActionBtn>
        </div>
      </Sec>

      <Sec
        title={t['workbench.voice.roles.title']}
        meta={t['workbench.voice.roles.meta'].replace('{count}', String(projectRoles.length))}
      >
        {projectRoles.length === 0 ? (
          <Empty>{t['workbench.voice.roles.empty']}</Empty>
        ) : (
          <div className="max-h-[196px] overflow-y-auto pr-0.5">
            {projectRoles.map((role) => (
              <div key={role.id} className="flex items-center gap-2 min-h-[28px] text-[11px]">
                <span className="flex-1 min-w-0 truncate text-foreground/88">{role.name || role.id}</span>
                <button
                  onClick={() => cycleRoleVoice(role.id, role.voiceId)}
                  title={t['workbench.voice.roles.switchTitle']}
                  className="shrink-0 h-[22px] px-2 rounded-[4px] bg-white/[0.05] text-[10px] text-foreground/85 hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                >
                  {role.voiceId ? voiceLabel(role.voiceId) : t['workbench.voice.roles.unassigned']}
                </button>
              </div>
            ))}
          </div>
        )}
      </Sec>

      <Sec
        title={t['workbench.voice.status.title']}
        meta={
          failedCount > 0
            ? t['workbench.voice.status.metaFailed']
                .replace('{ready}', String(ready))
                .replace('{total}', String(narration.length))
                .replace('{failed}', String(failedCount))
            : t['workbench.voice.status.meta']
                .replace('{ready}', String(ready))
                .replace('{total}', String(narration.length))
        }
      >
        {paragraphs.length === 0 ? (
          <Empty>{t['workbench.voice.status.empty']}</Empty>
        ) : (
          paragraphs.map((p, index) => {
            const isOrig = p.type === 'original_audio';
            const ttsRaw = !isOrig ? ttsResults.find((t) => (t.id || t.shotId) === p.id) : undefined;
            const tts = ttsRaw && ttsRaw.audioUrl ? ttsRaw : undefined;
            /** 四态：失败（有结果但 _failed / 无音频）、合成中（运行中且尚无结果）、待合成、已完成 */
            const failed = !isOrig && !!ttsRaw && ((ttsRaw as any)._failed || !ttsRaw.audioUrl);
            const synthesizing = !isOrig && step4Running && !ttsRaw;
            const text = isOrig
              ? (p as any).audioSource?.transcript || t['workbench.voice.status.originalSegment']
              : (p as any).text || '';
            const busy = singleSynthId === p.id;
            const isPlaying = playingId === p.id;
            const isSeqCurrent = seqIdx != null && seqQueueRef.current[seqIdx]?.id === p.id;
            const durSec = ((p as any).durationMs ?? ((p as any).duration ?? 0) * 1000) / 1000;
            const speaker = isOrig ? (p as any).audioSource?.speaker : '';
            return (
              <div
                key={p.id}
                ref={(el) => {
                  seqRowRefs.current[p.id] = el;
                }}
                className={`flex items-center gap-1.5 min-h-[28px] text-[11px] rounded-[4px] px-1 -mx-1 transition-colors ${
                  isSeqCurrent ? 'bg-accent/10 ring-1 ring-accent/25' : ''
                }`}
              >
                <button
                  onClick={() => {
                    seekTo((p as any).startMs || 0);
                    if (isOrig) playOriginal(p);
                    else if (tts?.audioUrl) playUrl(tts.audioUrl, p.id);
                  }}
                  title={
                    isOrig
                      ? t['workbench.voice.status.locateOriginal']
                      : tts?.audioUrl
                        ? t['workbench.voice.status.locateAndPlay']
                        : t['workbench.voice.status.notSynthHint']
                  }
                  className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer outline-none hover:text-foreground"
                >
                  <span className="shrink-0 font-mono text-[10px] text-fg-secondary">P{pad2(index + 1)}</span>
                  {isOrig ? (
                    <span
                      className="shrink-0 text-[9px] px-1 rounded bg-white/[0.06] text-fg-secondary"
                      title={t['workbench.voice.status.originalKeepTitle']}
                    >
                      {t['workbench.voice.status.originalKeep']}
                    </span>
                  ) : (
                    <span
                      className={`shrink-0 text-[9px] px-1 rounded ${
                        failed
                          ? 'bg-red-500/15 text-red-300'
                          : tts
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : synthesizing
                              ? 'bg-accent/15 text-accent'
                              : 'bg-white/[0.05] text-fg-tertiary'
                      }`}
                    >
                      {failed
                        ? t['workbench.voice.status.failed']
                        : tts
                          ? t['workbench.voice.status.done']
                          : synthesizing
                            ? t['workbench.voice.status.synthesizing']
                            : t['workbench.voice.status.pending']}
                    </span>
                  )}
                  {speaker && (
                    <span
                      className="shrink-0 text-[9px] px-1 rounded border border-white/[0.10] text-fg-secondary"
                      title={t['workbench.voice.status.speakerTitle'].replace('{speaker}', speaker)}
                    >
                      {speaker}
                    </span>
                  )}
                  {durSec > 0 && (
                    <span className="shrink-0 font-mono text-[9px] text-fg-tertiary">{durSec.toFixed(1)}s</span>
                  )}
                  {isSeqCurrent && (
                    <span className="shrink-0 text-[9px] text-accent">
                      {seqState === 'paused'
                        ? t['workbench.voice.status.seqPaused']
                        : t['workbench.voice.status.seqPlaying']}
                    </span>
                  )}
                  <span
                    className={`flex-1 min-w-0 truncate ${
                      isPlaying ? 'text-foreground' : 'text-foreground/88'
                    }`}
                  >
                    {text}
                  </span>
                  <span
                    className={`shrink-0 w-[7px] h-[7px] rounded-full ${
                      isOrig
                        ? 'bg-white/25'
                        : failed
                          ? 'bg-red-400'
                          : tts
                            ? 'bg-foreground'
                            : synthesizing
                              ? 'bg-accent animate-pulse'
                              : 'border border-white/25'
                    }`}
                  />
                </button>
                {isOrig ? (
                  <button
                    onClick={() => playOriginal(p)}
                    disabled={!mediaPath}
                    title={t['workbench.voice.status.audition']}
                    className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none disabled:opacity-35 disabled:cursor-default"
                  >
                    {t['workbench.voice.status.audition']}
                  </button>
                ) : (
                  <>
                    <button
                      onClick={() => void handleSingleSynth(p)}
                      disabled={!!singleSynthId || step4Running || seqState !== 'idle'}
                      title={
                        failed
                          ? t['workbench.voice.status.retryTitle']
                          : t['workbench.voice.status.synthTitle']
                      }
                      className={`shrink-0 h-[20px] px-1.5 rounded-[4px] text-[10px] cursor-pointer outline-none disabled:opacity-35 disabled:cursor-default ${
                        failed
                          ? 'bg-red-500/10 text-red-300 hover:bg-red-500/20'
                          : 'bg-white/[0.05] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground'
                      }`}
                    >
                      {busy
                        ? t['workbench.voice.status.synthesizing']
                        : failed
                          ? t['workbench.voice.status.retry']
                          : tts
                            ? t['workbench.voice.status.resynth']
                            : t['workbench.voice.status.synth']}
                    </button>
                  </>
                )}
              </div>
            );
          })
        )}
        <div className="flex gap-1 mt-1.5">
          <ActionBtn primary onClick={() => void onRunStep?.(4)} disabled={step4Running || narration.length === 0}>
            {step4Running
              ? t['workbench.voice.status.synthAllRunning']
              : t['workbench.voice.status.synthAll']}
          </ActionBtn>
          <ActionBtn onClick={toggleSeq} disabled={urls.length === 0}>
            {seqState === 'playing'
              ? t['workbench.voice.status.pause']
              : seqState === 'paused'
                ? t['workbench.voice.status.resume']
                : t['workbench.voice.playAll']}
          </ActionBtn>
          {seqState !== 'idle' && <ActionBtn onClick={stopAll}>{t['workbench.voice.stop']}</ActionBtn>}
          <ActionBtn onClick={() => onOpenRoom('edit')}>{t['workbench.voice.status.confirm']}</ActionBtn>
        </div>
        <Note>
          {t['workbench.voice.status.note']
            .replace('{narration}', String(narration.length))
            .replace('{original}', String(paragraphs.length - narration.length))}
        </Note>
      </Sec>
    </div>
  );
};

// ── 成片（export） ────────────────────────────────────────

const ExportPane: React.FC<{
  onOpenRoom: WorkbenchSidePanesProps['onOpenRoom'];
  onRunStep?: WorkbenchSidePanesProps['onRunStep'];
}> = ({ onOpenRoom, onRunStep }) => {
  const { t } = useI18n();
  const matches = useStep5Store((s) => s.matchResults);
  const chunks = useStep5Store((s) => s.videoChunks);
  const activeBgm = useStep5Store((s) => s.activeBgm);
  const setActiveBgm = useStep5Store((s) => s.setActiveBgm);
  const deepRecommendation = useStep5Store((s) => s.deepRecommendation);
  const setDeepRecommendation = useStep5Store((s) => s.setDeepRecommendation);
  /** 选曲人格：与经典步骤5 一致，推荐时把风格包人格的情绪倾向带给 LLM */
  const stylePersona = useStep3Store((s) => s.stylePack?.persona || 'northeast');
  /** 推荐聚合统计：BPM 区间 + 卡点强度（与经典步骤5 hero 统计同口径） */
  const recHeroStats = useMemo(() => {
    const recTracks = deepRecommendation?.tracks || [];
    const bpms = recTracks.map((t) => Number(t.bpm)).filter((n) => n > 0);
    const fits = recTracks.map((t) => String(t.beatFit || '').trim()).filter(Boolean);
    const highFits = fits.filter((f) => f.includes('高')).length;
    const beatStrength = fits.length ? (highFits >= Math.ceil(fits.length / 2) ? '强' : '中') : '中';
    return {
      bpmMin: bpms.length ? Math.min(...bpms) : 0,
      bpmMax: bpms.length ? Math.max(...bpms) : 0,
      beatStrength,
    };
  }, [deepRecommendation]);
  /** 推荐曲目应用中的唯一 key（下载中禁用重复点击） */
  const [applyingTrack, setApplyingTrack] = useState<string | null>(null);
  /** BGM 重新推荐：加载态与失败原因（与经典步骤5 推荐面板同口径） */
  const [deepLoading, setDeepLoading] = useState(false);
  const [deepError, setDeepError] = useState('');
  /** 找歌复制成功反馈（与经典步骤5 找歌按钮 Check + 已复制 1.5s 同口径） */
  const [copiedBgmKey, setCopiedBgmKey] = useState<string | null>(null);
  /** 本地 BGM 曲库（经典步骤5 本地曲库对齐）：按需展开加载 + 搜索 */
  const [localBgmOpen, setLocalBgmOpen] = useState(false);
  const [localBgmLoading, setLocalBgmLoading] = useState(false);
  const [localBgmTracks, setLocalBgmTracks] = useState<BgmTrack[]>([]);
  const [localBgmQuery, setLocalBgmQuery] = useState('');
  /** 本地曲库情绪分类标签（与经典步骤5 LOCAL_TONE_TABS 对齐） */
  const [localBgmTone, setLocalBgmTone] = useState<string>('all');
  /** 本地曲库分页（与经典步骤5 每页 6 首 + 翻页同口径） */
  const [localBgmPage, setLocalBgmPage] = useState(0);
  const LOCAL_BGM_PAGE_SIZE = 6;
  const LOCAL_BGM_TONE_TABS: Array<{ value: string; label: string }> = [
    { value: 'all', label: t['workbench.export.tone.all'] },
    { value: 'neutral', label: t['workbench.export.tone.neutral'] },
    { value: 'emotional', label: t['workbench.export.tone.emotional'] },
    { value: 'suspense', label: t['workbench.export.tone.suspense'] },
    { value: 'epic', label: t['workbench.export.tone.epic'] },
    { value: 'comedy', label: t['workbench.export.tone.comedy'] },
  ];
  const confirmMatch = useStep5Store((s) => s.confirmMatch);
  const matchDiagnostics = useStep5Store((s) => s.matchDiagnostics);
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const shots = useProjectStore((s) => s.shots);
  const projectRatio = useEditorStore((s) => s.projectRatio);
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const paragraphs = useStep3Store((s) => s.scriptParagraphs);
  const step5Running = usePipelineStore((s) => s.stepStatuses[4] === 'running');
  const exportRecords = useStep5Store((s) => s.exportRecords);
  const clearExportRecords = useStep5Store((s) => s.clearExportRecords);

  const [sortAsc, setSortAsc] = useState(true);
  /** 替换片段 / 预览成品弹窗目标 */
  const [replacingId, setReplacingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  /** 清除切片缓存二次确认态（3s 未确认自动复位） */
  const [clearArmed, setClearArmed] = useState(false);
  /** 跳到第 N 段 */
  const [gotoN, setGotoN] = useState('');

  useEffect(() => {
    if (!clearArmed) return;
    const timer = setTimeout(() => setClearArmed(false), 3000);
    return () => clearTimeout(timer);
  }, [clearArmed]);
  /** 输出明细：读写步骤5 store（随项目快照落库，重开项目保持） */
  const exportSettings = useStep5Store((s) => s.exportSettings);
  const setExportSettings = useStep5Store((s) => s.setExportSettings);
  const transitions = exportSettings.transitions;
  const outDir = exportSettings.outputDir;
  const bitrateMbps = exportSettings.bitrateMbps;
  const bgmRef = useRef<HTMLAudioElement | null>(null);

  /** 输出明细改动防抖落库：避免连续点 ± 时每次写库 */
  useEffect(() => {
    const pid = useProjectStore.getState().projectId;
    if (!pid) return;
    const timer = setTimeout(() => {
      void persistProjectSnapshot(pid).catch(() => undefined);
    }, 600);
    return () => clearTimeout(timer);
  }, [exportSettings.transitions, exportSettings.bitrateMbps, exportSettings.outputDir]);

  const originalVideo = mediaItems.find((item) => item.type === 'video')?.filePath;
  const cutSegments = useMemo(
    () => buildCutSegments(matches, chunks, originalVideo),
    [matches, chunks, originalVideo],
  );
  const total = cutTotalMs(cutSegments);
  const totalSec = Math.max(0, total / 1000);
  const sorted = sortAsc ? matches : [...matches].reverse();
  const ttsReady = ttsResults.filter((t) => !!t.audioUrl).length;
  const confirmedMatches = matches.filter((m) => m.confirmed).length;

  /** 预计大小 = 码率 × 时长 / 8（码率来自已落库的输出明细） */
  const estimatedMb = Math.round((bitrateMbps * totalSec) / 8);

  /** 曲目试听状态（支持暂停/继续 + 进度条 seek + 时间显示，与经典步骤5 播放条同口径） */
  const [trackPreview, setTrackPreview] = useState<{
    key: string;
    name: string;
    url: string;
    paused: boolean;
    cur: number;
    dur: number;
  } | null>(null);
  /** 试听曲目（在线 previewUrl / 本地 BGM / 已选 BGM 共用；不落盘） */
  const previewTrackUrl = (
    url?: string,
    key = url || '',
    name = t['workbench.export.previewTrack.untitled'],
  ) => {
    if (!url) return;
    if (trackPreview?.key === key && bgmRef.current) {
      if (bgmRef.current.paused) {
        void bgmRef.current
          .play()
          .then(() => setTrackPreview((cur) => (cur && cur.key === key ? { ...cur, paused: false } : cur)))
          .catch(() => {});
      } else {
        bgmRef.current.pause();
        setTrackPreview((cur) => (cur && cur.key === key ? { ...cur, paused: true } : cur));
      }
      return;
    }
    bgmRef.current?.pause();
    const src = getSafeMediaUrl(url) || url;
    const audio = new Audio(src);
    bgmRef.current = audio;
    setTrackPreview({ key, name, url, paused: false, cur: 0, dur: 0 });
    audio.ontimeupdate = () =>
      setTrackPreview((cur) => (cur?.key === key ? { ...cur, cur: audio.currentTime } : cur));
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration)) {
        setTrackPreview((cur) => (cur?.key === key ? { ...cur, dur: audio.duration } : cur));
      }
    };
    audio.onended = () => setTrackPreview((cur) => (cur?.key === key ? null : cur));
    void audio
      .play()
      .then(() => setTrackPreview((cur) => (cur?.key === key ? { ...cur, paused: false } : cur)))
      .catch(() => {
        setTrackPreview(null);
        AppNotifier.warning(t['workbench.export.warn.previewFail']);
      });
  };

  /** 播放条进度条点击 seek */
  const seekBgm = (e: React.MouseEvent<HTMLDivElement>) => {
    const a = bgmRef.current;
    if (!a || !trackPreview) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    if (a.duration > 0 && Number.isFinite(a.duration)) {
      a.currentTime = ratio * a.duration;
      setTrackPreview((cur) => (cur ? { ...cur, cur: a.currentTime } : cur));
    }
  };

  const previewBgm = () => {
    if (!activeBgm?.filePath) return;
    previewTrackUrl(
      getSafeMediaUrl(activeBgm.filePath),
      'active',
      activeBgm.name || t['workbench.export.bgm.defaultName'],
    );
  };

  /** 重新生成 BGM 深度推荐（按解说文案语义 + 情绪基调 + 风格包人格调用 LLM） */
  const handleDeepRecommend = async () => {
    if (deepLoading) return;
    setDeepLoading(true);
    setDeepError('');
    try {
      const s3 = useStep3Store.getState();
      const videoDurationSec = Number(
        useProjectStore.getState().mediaItems.find((m) => m.type === 'video')?.duration || 0,
      );
      const res: any = await API.ai.recommendBgm({
        scriptParagraphs: s3.scriptParagraphs.flatMap((p) =>
          p.type === 'narration' && p.text ? [p.text] : [],
        ),
        emotionTone: s3.pipelineParams.emotionTone || 'neutral',
        videoDurationMs: Math.round(videoDurationSec * 1000),
        stylePersona: s3.stylePack?.persona,
      });
      if (res && res.success === false) {
        setDeepError(res.error || t['workbench.export.bgm.recommendFail']);
        return;
      }
      const data = res?.data;
      if (data && Array.isArray(data.tracks) && data.tracks.length > 0) {
        setDeepRecommendation({ ...data });
        AppNotifier.success(t['workbench.export.bgm.recommendUpdated']);
      } else {
        setDeepError(t['workbench.export.bgm.recommendEmpty']);
      }
    } catch (err: any) {
      setDeepError(err?.message || t['workbench.export.bgm.recommendFail']);
    } finally {
      setDeepLoading(false);
    }
  };

  /** 读取本地曲库列表（API.ai.bgmLocalList，字段对齐经典步骤5 本地曲库映射） */
  const loadLocalBgm = async () => {
    if (localBgmLoading) return;
    setLocalBgmLoading(true);
    try {
      const res: any = await API.ai.bgmLocalList();
      if (res && res.success === false) {
        AppNotifier.warning(res.error || t['workbench.export.bgm.localReadFail']);
        return;
      }
      const data = res?.data ?? res;
      if (Array.isArray(data)) {
        setLocalBgmTracks(
          data.map((x: any) => ({
            libraryId: String(x.id || ''),
            name: String(x.name || t['workbench.export.bgm.untitledTrack']),
            artist: String(x.artist || ''),
            mood: Array.isArray(x.tags) ? x.tags.join(' / ') : String(x.mood || ''),
            source: String(x.license || t['workbench.export.bgm.localLibrary']),
            beatFit: t['workbench.export.bgm.beatMid'],
            bpm: x.bpm,
            durationMs: x.durationMs,
            previewUrl: x.previewUrl,
            downloadUrl: x.downloadUrl,
          })),
        );
      }
    } catch {
      AppNotifier.warning(t['workbench.export.bgm.localReadFail']);
    } finally {
      setLocalBgmLoading(false);
    }
  };

  const toggleLocalBgm = () => {
    const next = !localBgmOpen;
    setLocalBgmOpen(next);
    if (next && localBgmTracks.length === 0) void loadLocalBgm();
  };

  /** 本地曲库搜索 + 情绪分类过滤（名称/艺人/情绪标签） */
  const filteredLocalBgm = (() => {
    const kw = localBgmQuery.trim().toLowerCase();
    const byTone =
      localBgmTone === 'all'
        ? localBgmTracks
        : localBgmTracks.filter((t) => (t.mood || '').includes(localBgmTone));
    if (!kw) return byTone;
    return byTone.filter(
      (t) =>
        (t.name || '').toLowerCase().includes(kw) ||
        (t.artist || '').toLowerCase().includes(kw) ||
        (t.mood || '').toLowerCase().includes(kw),
    );
  })();
  const localBgmTotalPages = Math.max(1, Math.ceil(filteredLocalBgm.length / LOCAL_BGM_PAGE_SIZE));
  const localBgmPageClamped = Math.min(localBgmPage, localBgmTotalPages - 1);
  const pageLocalBgm = filteredLocalBgm.slice(
    localBgmPageClamped * LOCAL_BGM_PAGE_SIZE,
    (localBgmPageClamped + 1) * LOCAL_BGM_PAGE_SIZE,
  );

  /** 一键应用推荐曲目：下载到本地缓存 → 写入步骤5 BGM 并落库（与经典步骤5 同口径） */
  const applyRecommendTrack = async (track: BgmTrack) => {
    const key = `${track.libraryId || ''}|${track.name}|${track.artist}`;
    if (applyingTrack) return;
    if (!track.downloadUrl && !track.libraryId) {
      AppNotifier.warning(t['workbench.export.bgm.noDownloadSource']);
      return;
    }
    setApplyingTrack(key);
    try {
      const res: any = await API.ai.bgmDownload({
        downloadUrl: track.downloadUrl,
        libraryId: track.libraryId,
        name: track.name,
      });
      if (!res || res.success === false) {
        AppNotifier.error(res?.error || t['workbench.export.bgm.downloadFail']);
        return;
      }
      const filePath = res?.filePath;
      if (!filePath) {
        AppNotifier.error(t['workbench.export.bgm.downloadNoPath']);
        return;
      }
      setActiveBgm({ id: track.libraryId || filePath, filePath, name: track.name, bpm: track.bpm });
      persistBgm();
      AppNotifier.success(t['workbench.export.bgm.applied'].replace('{name}', track.name));
      rematchAfterBgm();
    } catch (err: any) {
      AppNotifier.error(
        t['workbench.export.bgm.downloadFailDetail'].replace('{error}', String(err?.message || err)),
      );
    } finally {
      setApplyingTrack(null);
    }
  };

  /** BGM 改动立即落盘：仓库对空值不覆盖，仅置内存会导致重开项目后旧 BGM 复活 */
  const persistBgm = () => {
    const pid = useProjectStore.getState().projectId;
    if (pid) persistProjectSnapshot(pid).catch((e) => console.error('[成片面板] BGM 落盘失败:', e));
  };

  const pickBgm = async () => {
    const picked = await API.system.openFile({
      filters: [
        {
          name: t['workbench.export.bgm.audioFilesFilter'],
          extensions: ['mp3', 'wav', 'm4a', 'flac', 'aac', 'ogg'],
        },
      ],
    });
    if (!picked) return;
    const name = picked.split(/[\\/]/).pop() || t['workbench.export.bgm.localBgmFallback'];
    setActiveBgm({ id: `bgm-${Date.now()}`, filePath: picked, name });
    persistBgm();
    rematchAfterBgm();
  };

  const pickOutDir = async () => {
    const dir = await API.system.openDirectory();
    if (dir) setExportSettings({ outputDir: dir });
  };

  /** 未配音的解说段数：有文案但缺 TTS 音频，匹配拿不到时长，先拦一道 */
  const ttsIds = new Set(ttsResults.filter((t) => !!t.audioUrl).map((t) => t.id || t.shotId));
  const unvoiced = paragraphs.filter(
    (p) => p.type === 'narration' && !!(p as { text?: string }).text && !ttsIds.has(p.id),
  ).length;

  const handleRematch = () => {
    if (unvoiced > 0) {
      AppNotifier.warning(t['workbench.export.warn.unvoiced'].replace('{count}', String(unvoiced)));
      return;
    }
    void onRunStep?.(5);
  };

  /** BGM 变更后自动重新匹配以应用节拍吸附（与经典步骤5 handleSetBgm / handleRemoveBgm 同口径） */
  const rematchAfterBgm = () => {
    if (step5Running) {
      AppNotifier.info(t['workbench.export.info.matchingBgmPending']);
      return;
    }
    if (unvoiced > 0) {
      AppNotifier.warning(
        t['workbench.export.warn.bgmSavedUnvoiced'].replace('{count}', String(unvoiced)),
      );
      return;
    }
    void onRunStep?.(5);
  };

  /** 片段上移 / 下移（经典拖拽重排的等价操作） */
  const moveMatch = async (id: string, dir: -1 | 1) => {
    const cur = useStep5Store.getState().matchResults;
    const i = cur.findIndex((m) => m.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= cur.length) return;
    const next = [...cur];
    [next[i], next[j]] = [next[j], next[i]];
    useStep5Store.getState().setMatchResults(next);
    await touchArtifact('5');
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
  };

  /** 确认匹配段：touchArtifact('5') + 落库（与经典步骤5 handleConfirm 同口径） */
  const handleConfirmMatch = async (id: string) => {
    confirmMatch(id);
    await touchArtifact('5');
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
  };

  /** 解除人工锁定：允许后续自动匹配覆盖该段 */
  const unlockMatch = async (id: string) => {
    const cur = useStep5Store.getState().matchResults;
    useStep5Store.getState().setMatchResults(cur.map((m) => (m.id === id ? { ...m, isUserLocked: false } : m)));
    const pid = useProjectStore.getState().projectId;
    if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
    AppNotifier.success(t['workbench.export.success.unlocked']);
  };

  /** 清除当前视频切片缓存后强制重跑步骤5 */
  const handleClearChunkCache = async () => {
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    const projectState = useProjectStore.getState();
    const projectId = projectState.projectId;
    const mediaPath = projectState.mediaItems?.[0]?.filePath || '';
    if (!projectId || !mediaPath) {
      AppNotifier.error(t['workbench.export.error.clearCacheNoInfo']);
      return;
    }
    try {
      const res = await API.engine.clearChunkCache(projectId, mediaPath);
      if (!res?.success) {
        AppNotifier.error(res?.message || t['workbench.export.error.clearCacheFail']);
        return;
      }
      const s5 = useStep5Store.getState();
      s5.setMatchResults([]);
      s5.setVideoChunks([]);
      s5.setMatchDiagnostics(null);
      AppNotifier.success(res.message || t['workbench.export.success.clearCacheDone'], 2200);
      await onRunStep?.(5);
    } catch (err: any) {
      AppNotifier.error(
        t['workbench.export.error.clearCacheFailDetail'].replace('{error}', String(err?.message || err)),
      );
    }
  };

  const jumpToMatch = () => {
    const n = parseInt(gotoN, 10);
    if (!Number.isFinite(n) || n < 1 || n > sorted.length) return;
    const el = document.querySelector(`[data-match-slot="wb-${n - 1}"]`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setGotoN('');
    }
  };

  return (
    <div>
      <Sec
        title={t['workbench.export.match.title']}
        meta={t['workbench.export.match.meta']
          .replace('{count}', String(matches.length))
          .replace('{confirmed}', String(matches.filter((m) => m.confirmed).length))}
      >
        <KV
          label={t['workbench.export.match.engineLabel']}
          value={t['workbench.export.match.engineValue']}
          title={t['workbench.export.match.engineTitle']}
        />
        <KV
          label={t['workbench.export.match.poolLabel']}
          value={t['workbench.export.match.poolValue'].replace('{count}', String(chunks.length))}
        />
        {matchDiagnostics &&
          (typeof matchDiagnostics.totalQueries === 'number' || typeof matchDiagnostics.chunkCount === 'number') && (
            <KV
              label={t['workbench.export.match.diagLabel']}
              value={t['workbench.export.match.diagValue']
                .replace('{matched}', String(matchDiagnostics.matchedCount ?? 0))
                .replace('{total}', String(matchDiagnostics.totalQueries ?? 0))
                .replace('{chunks}', String(matchDiagnostics.chunkCount ?? 0))}
              title={t['workbench.export.match.diagTitle']
                .replace('{matched}', String(matchDiagnostics.originalMatchedCount ?? 0))
                .replace('{total}', String(matchDiagnostics.originalQueryCount ?? 0))}
            />
          )}
        {matchDiagnostics?.warnings?.length ? (
          <div className="mt-1 mb-1 rounded-[4px] border border-amber-500/30 bg-amber-500/[0.07] px-2 py-1.5 text-[10px] leading-[1.6] text-amber-200/90">
            {matchDiagnostics.warnings.map((w, i) => (
              <div key={i}>{w}</div>
            ))}
          </div>
        ) : null}
        {sorted.length === 0 ? (
          <Empty>{t['workbench.export.match.empty']}</Empty>
        ) : (
          sorted.map((m, index) => {
            const realIdx = matches.findIndex((x) => x.id === m.id);
            const btnCls =
              'h-[18px] px-1 rounded-[3px] bg-white/[0.04] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none disabled:opacity-30 disabled:cursor-default';
            /** 左侧状态色条：与经典步骤5 卡片（已确认绿 / 待匹配黄 / 匹配度分档）同口径 */
            const statusBorder = m.confirmed
              ? 'border-l-emerald-400/80'
              : m.degraded
                ? 'border-l-amber-400/80'
                : (m.score ?? 0) >= 0.8
                  ? 'border-l-emerald-400/80'
                  : (m.score ?? 0) >= 0.5
                    ? 'border-l-amber-400/80'
                    : 'border-l-rose-400/80';
            return (
              <div
                key={m.id}
                data-match-slot={`wb-${index}`}
                className={`py-0.5 pl-1.5 border-l-2 border-b border-b-white/[0.04] last:border-b-0 ${statusBorder}`}
              >
                <div className="flex items-center gap-2 min-h-[26px] text-[11px]">
                  <span className="shrink-0 w-[26px] font-mono text-[10px] text-fg-secondary">P{pad2(index + 1)}</span>
                  <button
                    onClick={() => {
                      const para = paragraphs.find((p) => p.id === m.id);
                      const chunkStart = (m.chunkData as any)?.startMs;
                      const shot = shots.find((s) => s.id === m.shotId);
                      const targetMs =
                        para && typeof para.startMs === 'number'
                          ? para.startMs
                          : typeof chunkStart === 'number'
                            ? chunkStart
                            : Math.max(0, (shot?.start || 0) * 1000);
                      seekTo(Math.max(0, targetMs));
                      onOpenRoom('edit');
                    }}
                    className="flex-1 min-w-0 truncate text-left text-foreground/88 cursor-pointer outline-none hover:text-foreground"
                    title={m.text || t['workbench.export.match.locate']}
                  >
                    {m.text || m.shotId || '—'}
                  </button>
                  {m.keepOriginalAudio && (
                    <span
                      className="shrink-0 text-[9px] px-1 rounded bg-white/[0.06] text-fg-secondary"
                      title={t['workbench.export.match.originalTitle']}
                    >
                      {t['workbench.export.match.original']}
                    </span>
                  )}
                  {!m.keepOriginalAudio &&
                    typeof m.appliedSpeedFactor === 'number' &&
                    Math.abs(m.appliedSpeedFactor - 1) > 0.01 && (
                      <span
                        className="shrink-0 text-[9px] px-1 rounded bg-rose-500/15 text-rose-300"
                        title={t['workbench.export.match.speedTitle']}
                      >
                        {m.appliedSpeedFactor.toFixed(2)}x
                      </span>
                    )}
                  {m.degraded && (
                    <span
                      className="shrink-0 text-[9px] px-1 rounded bg-amber-500/15 text-amber-300"
                      title={t['workbench.export.match.degradedTitle']}
                    >
                      {t['workbench.export.match.degraded']}
                    </span>
                  )}
                  {typeof m.score === 'number' && m.score > 0 ? (
                    <span
                      className="shrink-0 text-[10px] font-mono text-fg-tertiary"
                      title={t['workbench.export.match.scoreTitle']}
                    >
                      {Math.round(m.score * 100)}%
                    </span>
                  ) : !m.keepOriginalAudio ? (
                    <span
                      className="shrink-0 text-[10px] text-amber-300/80"
                      title={t['workbench.export.match.missTitle']}
                    >
                      {t['workbench.export.match.miss']}
                    </span>
                  ) : null}
                  {m.isUserLocked && (
                    <span className="shrink-0 text-fg-tertiary" title={t['workbench.export.match.lockedTitle']}>
                      <Lock size={10} />
                    </span>
                  )}
                  <ConfirmDot
                    on={!!m.confirmed}
                    onClick={() => void handleConfirmMatch(m.id)}
                    title={t['workbench.export.match.confirmTitle']}
                  />
                </div>
                {((typeof m.audioDurationMs === 'number' && m.audioDurationMs > 0) ||
                  (m.chunkData &&
                    typeof (m.chunkData as any).endMs === 'number' &&
                    typeof (m.chunkData as any).startMs === 'number')) && (
                  <div className="flex items-center gap-2 pl-[34px] text-[10px] text-fg-tertiary">
                    {!m.keepOriginalAudio && typeof m.audioDurationMs === 'number' && m.audioDurationMs > 0 && (
                      <span>
                        {t['workbench.export.match.voiceDuration'].replace(
                          '{seconds}',
                          String(Math.max(1, Math.round(m.audioDurationMs / 1000))),
                        )}
                      </span>
                    )}
                    {m.chunkData && typeof (m.chunkData as any).endMs === 'number' && (
                      <span>
                        {t['workbench.export.match.chunkDuration'].replace(
                          '{seconds}',
                          String(
                            Math.max(
                              1,
                              Math.round(
                                (((m.chunkData as any).endMs || 0) - ((m.chunkData as any).startMs || 0)) / 1000,
                              ),
                            ),
                          ),
                        )}
                      </span>
                    )}
                  </div>
                )}
                <div className="flex items-center gap-1 pl-[34px] pb-1">
                  <button
                    onClick={() => setPreviewId(m.id)}
                    className={btnCls}
                    title={t['workbench.export.match.previewTitle']}
                  >
                    {t['workbench.export.match.preview']}
                  </button>
                  <button
                    onClick={() => {
                      if (!m.text) return;
                      void navigator.clipboard
                        ?.writeText(m.text)
                        .then(() => AppNotifier.success(t['workbench.export.match.copied']))
                        .catch(() => AppNotifier.error(t['workbench.export.common.copyFail']));
                    }}
                    disabled={!m.text}
                    className={btnCls}
                    title={t['workbench.export.match.copyTitle']}
                  >
                    {t['workbench.export.common.copy']}
                  </button>
                  <button
                    onClick={() => setReplacingId(m.id)}
                    className={btnCls}
                    title={t['workbench.export.match.replaceTitle']}
                  >
                    {t['workbench.export.match.replace']}
                  </button>
                  {m.isUserLocked && (
                    <button
                      onClick={() => void unlockMatch(m.id)}
                      className={btnCls}
                      title={t['workbench.export.match.unlockTitle']}
                    >
                      {t['workbench.export.match.unlock']}
                    </button>
                  )}
                  <button
                    onClick={() => void moveMatch(m.id, -1)}
                    disabled={realIdx <= 0}
                    className={`${btnCls} inline-flex items-center`}
                    title={t['workbench.export.common.moveUp']}
                  >
                    <ArrowUp size={10} />
                  </button>
                  <button
                    onClick={() => void moveMatch(m.id, 1)}
                    disabled={realIdx < 0 || realIdx >= matches.length - 1}
                    className={`${btnCls} inline-flex items-center`}
                    title={t['workbench.export.common.moveDown']}
                  >
                    <ArrowDown size={10} />
                  </button>
                </div>
              </div>
            );
          })
        )}
        {sorted.length > 0 && (
          <div className="flex items-center gap-1 mt-1 text-[11px]">
            <span className="text-fg-secondary">{t['workbench.export.match.jumpTo']}</span>
            <input
              value={gotoN}
              onChange={(e) => setGotoN(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') jumpToMatch();
              }}
              placeholder="N"
              className="w-[40px] h-[22px] px-1 text-center rounded-[4px] bg-white/[0.05] text-[11px] text-foreground/90 placeholder:text-fg-subtle outline-none"
            />
            <span className="text-fg-secondary">{t['workbench.export.match.jumpUnit']}</span>
            <ActionBtn onClick={jumpToMatch} disabled={!gotoN}>
              {t['workbench.export.match.locateBtn']}
            </ActionBtn>
            <span className="ml-auto text-[10px] text-fg-tertiary">
              {t['workbench.export.match.totalCount'].replace('{count}', String(sorted.length))}
            </span>
          </div>
        )}
        <div className="flex flex-wrap gap-1 mt-1.5">
          <ActionBtn
            onClick={() => {
              const text = matches.map((m) => m.text || '').filter(Boolean).join('\n');
              if (text) void navigator.clipboard?.writeText(text);
            }}
            disabled={matches.length === 0}
          >
            {t['workbench.export.common.copyAll']}
          </ActionBtn>
          <ActionBtn onClick={() => onOpenRoom('edit')}>{t['workbench.export.match.overview']}</ActionBtn>
          <ActionBtn onClick={() => setSortAsc((v) => !v)}>
            {sortAsc ? t['workbench.export.match.sortAsc'] : t['workbench.export.match.sortDesc']}
          </ActionBtn>
          <ActionBtn primary onClick={handleRematch} disabled={step5Running}>
            {step5Running
              ? t['workbench.export.match.matching']
              : matches.length > 0
                ? t['workbench.export.match.rematch']
                : t['workbench.export.match.generate']}
          </ActionBtn>
          <ActionBtn onClick={() => void handleClearChunkCache()} disabled={step5Running}>
            {clearArmed
              ? t['workbench.export.match.clearConfirm']
              : t['workbench.export.match.clearCache']}
          </ActionBtn>
        </div>
        {unvoiced > 0 && (
          <Note>
            {t['workbench.export.match.unvoicedNote'].replace('{count}', String(unvoiced))}
          </Note>
        )}
        {clearArmed && <Note>{t['workbench.export.match.clearNote']}</Note>}
      </Sec>

      <Sec
        title={t['workbench.export.bgm.title']}
        meta={
          activeBgm
            ? t['workbench.export.bgm.metaSelected']
            : t['workbench.export.bgm.metaNone']
        }
      >
        {activeBgm ? (
          <div className="flex items-center gap-2 min-h-[32px] px-1 -mx-1 rounded-[4px] bg-white/[0.03]">
            <span className="shrink-0 w-[24px] h-[24px] rounded-[4px] bg-white/[0.06] grid place-items-center text-[10px] text-fg-secondary">
              ♪
            </span>
            <div className="flex-1 min-w-0">
              <div className="truncate text-[11px] text-foreground/90">
                {activeBgm.name || t['workbench.export.bgm.defaultName']}
              </div>
              <div className="truncate text-[10px] text-fg-tertiary">
                {step5Running
                  ? t['workbench.export.bgm.matchingBeat']
                  : t['workbench.export.bgm.loadedBeat']}
              </div>
            </div>
            <button
              onClick={previewBgm}
              className="shrink-0 h-[22px] px-2 rounded-[4px] bg-white/[0.05] text-[10px] text-foreground/85 hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
            >
              {t['workbench.export.bgm.audition']}
            </button>
          </div>
        ) : (
          <Empty>{t['workbench.export.bgm.empty']}</Empty>
        )}
        <div className="flex gap-1 mt-1">
          <ActionBtn onClick={() => void pickBgm()}>{t['workbench.export.bgm.pick']}</ActionBtn>
          <ActionBtn
            disabled={!activeBgm}
            onClick={() => {
              setActiveBgm(null);
              persistBgm();
              rematchAfterBgm();
            }}
          >
            {t['workbench.export.bgm.remove']}
          </ActionBtn>
          <ActionBtn onClick={() => void handleDeepRecommend()} disabled={deepLoading}>
            {deepLoading
              ? t['workbench.export.bgm.recommending']
              : t['workbench.export.bgm.recommend']}
          </ActionBtn>
          <ActionBtn onClick={toggleLocalBgm}>
            {localBgmOpen
              ? t['workbench.export.bgm.collapseLibrary']
              : t['workbench.export.bgm.localLibrary']}
          </ActionBtn>
        </div>
        {/* 试听播放条：曲名 + 播放/暂停 + 进度条 seek + 时间（经典步骤5 底部播放条等价能力） */}
        <div className="mt-1.5 rounded-[6px] bg-black/25 border border-white/[0.08] px-2 py-1.5 flex items-center gap-2 text-[11px]">
          <button
            onClick={() => trackPreview && previewTrackUrl(trackPreview.url, trackPreview.key, trackPreview.name)}
            disabled={!trackPreview}
            title={
              trackPreview
                ? trackPreview.paused
                  ? t['workbench.export.bgm.resumePreview']
                  : t['workbench.export.bgm.pausePreview']
                : t['workbench.export.bgm.previewHint']
            }
            className="shrink-0 w-[20px] h-[20px] rounded-full grid place-items-center bg-white/[0.08] text-foreground/90 hover:bg-white/[0.14] cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
          >
            {trackPreview && !trackPreview.paused ? <Square size={9} /> : <Play size={10} />}
          </button>
          <span className="shrink-0 max-w-[96px] truncate text-foreground/85" title={trackPreview?.name || ''}>
            {trackPreview?.name || t['workbench.export.bgm.notPreviewing']}
          </span>
          <div
            onClick={seekBgm}
            title={t['workbench.export.bgm.seekTitle']}
            className={`flex-1 h-[4px] rounded-full bg-white/[0.12] overflow-hidden ${trackPreview ? 'cursor-pointer' : ''}`}
          >
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-150"
              style={{
                width: `${trackPreview && trackPreview.dur > 0 ? Math.min(100, (trackPreview.cur / trackPreview.dur) * 100) : 0}%`,
              }}
            />
          </div>
          <span className="shrink-0 font-mono text-[10px] text-fg-tertiary tabular-nums">
            {trackPreview && trackPreview.dur > 0
              ? `${formatTime(trackPreview.cur)} / ${formatTime(trackPreview.dur)}`
              : '--:-- / --:--'}
          </span>
        </div>
        {localBgmOpen && (
          <div className="mt-1.5 pt-1.5 border-t border-white/[0.06]">
            <div className="flex items-center justify-between mb-1">
              <span className="text-[10px] text-fg-tertiary">
                {t['workbench.export.bgm.localLibrary']}
              </span>
              <span className="flex items-center gap-2">
                <button
                  onClick={() => void loadLocalBgm()}
                  disabled={localBgmLoading}
                  title={t['workbench.export.bgm.reloadTitle']}
                  className="text-[10px] text-fg-secondary hover:text-foreground underline underline-offset-2 cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
                >
                  {localBgmLoading
                    ? t['workbench.export.bgm.refreshing']
                    : t['workbench.export.bgm.refresh']}
                </button>
                <button
                  onClick={() => void pickBgm()}
                  title={t['workbench.export.bgm.importTitle']}
                  className="text-[10px] text-fg-secondary hover:text-foreground underline underline-offset-2 cursor-pointer outline-none"
                >
                  {t['workbench.export.bgm.import']}
                </button>
              </span>
            </div>
            <div className="relative mb-1">
              <input
                value={localBgmQuery}
                onChange={(e) => {
                  setLocalBgmQuery(e.target.value);
                  setLocalBgmPage(0);
                }}
                placeholder={t['workbench.export.bgm.searchPlaceholder']}
                className="w-full h-[24px] pl-2 pr-6 rounded-[4px] bg-white/[0.04] text-[11px] text-foreground/90 placeholder:text-fg-subtle outline-none"
              />
              {localBgmQuery && (
                <button
                  onClick={() => {
                    setLocalBgmQuery('');
                    setLocalBgmPage(0);
                  }}
                  title={t['workbench.export.bgm.clearSearch']}
                  className="absolute right-1 top-1/2 -translate-y-1/2 w-[16px] h-[16px] grid place-items-center rounded-[3px] text-[11px] leading-none text-fg-tertiary hover:text-foreground hover:bg-white/[0.08] cursor-pointer outline-none"
                >
                  ×
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1 mb-1">
              {LOCAL_BGM_TONE_TABS.map((tab) => {
                const cnt =
                  tab.value === 'all'
                    ? localBgmTracks.length
                    : localBgmTracks.filter((t) => (t.mood || '').includes(tab.value)).length;
                const active = localBgmTone === tab.value;
                return (
                  <button
                    key={tab.value}
                    onClick={() => {
                      setLocalBgmTone(tab.value);
                      setLocalBgmPage(0);
                    }}
                    className={`h-[20px] px-1.5 rounded-full text-[10px] border transition-colors cursor-pointer outline-none ${
                      active
                        ? 'bg-accent/15 text-accent border-accent/35'
                        : 'bg-white/[0.03] text-fg-secondary border-transparent hover:text-foreground hover:bg-white/[0.06]'
                    }`}
                  >
                    {tab.label}
                    <span className="ml-1 opacity-60">{cnt}</span>
                  </button>
                );
              })}
            </div>
            {localBgmLoading ? (
              <Note>{t['workbench.export.bgm.loadingLocal']}</Note>
            ) : filteredLocalBgm.length === 0 ? (
              <Note>
                {localBgmTracks.length === 0
                  ? t['workbench.export.bgm.localEmpty']
                  : t['workbench.export.bgm.noMatch']}
              </Note>
            ) : (
              <>
                <div className="max-h-[168px] overflow-y-auto pr-0.5">
                  {pageLocalBgm.map((track) => {
                    const key = `${track.libraryId || ''}|${track.name}|${track.artist}`;
                    const busy = applyingTrack === key;
                    return (
                      <div key={key} className="flex items-center gap-1.5 min-h-[28px] text-[11px]">
                        <div className="flex-1 min-w-0">
                          <div className="truncate text-foreground/88">
                            {track.name || t['workbench.export.bgm.untitledTrack']}
                          </div>
                          <div className="truncate text-[10px] text-fg-tertiary">
                            {track.artist || '—'}
                            {track.mood ? ` · ${track.mood}` : ''}
                            {track.bpm ? ` · ${track.bpm} BPM` : ''}
                            {track.durationMs ? ` · ${Math.round(track.durationMs / 1000)}s` : ''}
                          </div>
                        </div>
                        {track.previewUrl && (
                          <button
                            onClick={() =>
                              previewTrackUrl(
                                track.previewUrl,
                                `lib:${key}`,
                                track.name || t['workbench.export.bgm.previewTrackTitle'],
                              )
                            }
                            title={
                              trackPreview?.key === `lib:${key}` && !trackPreview.paused
                                ? t['workbench.export.bgm.pausePreview']
                                : t['workbench.export.bgm.previewTrackTitle']
                            }
                            className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                          >
                            {trackPreview?.key === `lib:${key}` && !trackPreview.paused
                              ? t['workbench.export.bgm.pause']
                              : t['workbench.export.bgm.audition']}
                          </button>
                        )}
                        <button
                          onClick={() => void applyRecommendTrack(track)}
                          disabled={!!applyingTrack}
                          title={t['workbench.export.bgm.applyTitle']}
                          className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.08] text-[10px] text-foreground/85 hover:bg-white/[0.14] cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
                        >
                          {busy
                            ? t['workbench.export.bgm.downloading']
                            : t['workbench.export.bgm.apply']}
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between gap-2 mt-1 text-[10px] text-fg-tertiary">
                  <span>
                    {t['workbench.export.bgm.totalTracks'].replace(
                      '{count}',
                      String(filteredLocalBgm.length),
                    )}
                    {filteredLocalBgm.length > 0
                      ? t['workbench.export.bgm.pageRange']
                          .replace('{start}', String(localBgmPageClamped * LOCAL_BGM_PAGE_SIZE + 1))
                          .replace(
                            '{end}',
                            String(
                              Math.min(
                                (localBgmPageClamped + 1) * LOCAL_BGM_PAGE_SIZE,
                                filteredLocalBgm.length,
                              ),
                            ),
                          )
                      : ''}
                  </span>
                  {localBgmTotalPages > 1 && (
                    <span className="flex items-center gap-1">
                      <button
                        onClick={() => setLocalBgmPage((p) => Math.max(0, p - 1))}
                        disabled={localBgmPageClamped <= 0}
                        className="h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-fg-secondary hover:text-foreground cursor-pointer outline-none disabled:opacity-30 disabled:cursor-default"
                      >
                        ‹
                      </button>
                      {(() => {
                        /** 页码按钮（经典步骤5 曲库数字页码对齐）：窄面板下只展示当前页附近 5 个页码 */
                        const total = localBgmTotalPages;
                        const cur = localBgmPageClamped;
                        const count = Math.min(5, total);
                        const start = Math.max(0, Math.min(cur - Math.floor(count / 2), total - count));
                        return Array.from({ length: count }, (_, i) => start + i).map((pi) => (
                          <button
                            key={pi}
                            onClick={() => setLocalBgmPage(pi)}
                            title={t['workbench.export.bgm.pageTitle'].replace('{page}', String(pi + 1))}
                            className={`min-w-[20px] h-[20px] px-1 rounded-[4px] font-mono text-[10px] cursor-pointer outline-none transition-colors ${
                              pi === cur
                                ? 'bg-foreground text-background font-medium'
                                : 'bg-white/[0.05] text-fg-secondary hover:text-foreground hover:bg-white/[0.09]'
                            }`}
                          >
                            {pi + 1}
                          </button>
                        ));
                      })()}
                      <button
                        onClick={() => setLocalBgmPage((p) => Math.min(localBgmTotalPages - 1, p + 1))}
                        disabled={localBgmPageClamped >= localBgmTotalPages - 1}
                        className="h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-fg-secondary hover:text-foreground cursor-pointer outline-none disabled:opacity-30 disabled:cursor-default"
                      >
                        ›
                      </button>
                    </span>
                  )}
                </div>
              </>
            )}
          </div>
        )}
        {deepError && (
          <div className="mt-1 mb-1 px-1.5 py-1 rounded-[4px] border border-red-500/30 bg-red-500/[0.07] text-[10px] leading-[1.6] text-red-400/90">
            {deepError}
          </div>
        )}
        {(() => {
          /** 已分离的伴奏：直接作为 BGM 使用（与经典步骤5「使用已分离伴奏」一致） */
          const accompaniment = mediaItems.filter((m: any) => !!m.extractedBgm);
          if (accompaniment.length === 0) return null;
          return (
            <div className="mt-1.5">
              <div className="text-[10px] text-fg-tertiary mb-0.5">
                {t['workbench.export.bgm.accompaniment']}
              </div>
              {accompaniment.map((m: any) => (
                <div key={m.id} className="flex items-center gap-1.5 min-h-[28px] text-[11px]">
                  <span className="flex-1 min-w-0 truncate text-foreground/88">
                    {m.name || m.fileName || t['workbench.export.bgm.accompanimentFallback']}
                  </span>
                  <button
                    onClick={() => {
                      setActiveBgm({
                        id: m.id,
                        filePath: m.extractedBgm,
                        name: m.name || m.fileName || t['workbench.export.bgm.accompanimentFallback'],
                      });
                      persistBgm();
                      rematchAfterBgm();
                    }}
                    title={t['workbench.export.bgm.useAccompaniment']}
                    className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.08] text-[10px] text-foreground/85 hover:bg-white/[0.14] cursor-pointer outline-none"
                  >
                    {t['workbench.export.bgm.apply']}
                  </button>
                </div>
              ))}
            </div>
          );
        })()}
        <Note>
          {t['workbench.export.bgm.personaNote']
            .replace('{persona}', STYLE_PERSONAS[stylePersona]?.name || stylePersona)
            .replace('{moods}', STYLE_PERSONA_BGM_PROFILE[stylePersona].moodTags.join(' / '))
            .replace('{min}', String(STYLE_PERSONA_BGM_PROFILE[stylePersona].bpmRange[0]))
            .replace('{max}', String(STYLE_PERSONA_BGM_PROFILE[stylePersona].bpmRange[1]))}
        </Note>
        {deepRecommendation && deepRecommendation.tracks?.length > 0 && (
          <div className="mt-1.5 pt-1.5 border-t border-white/[0.06]">
            <div className="text-[10px] text-fg-tertiary mb-0.5">
              {t['workbench.export.bgm.recommended'].replace('{tone}', deepRecommendation.toneLabel)}
              {deepRecommendation.toneDesc ? ` · ${deepRecommendation.toneDesc}` : ''}
            </div>
            <div className="flex flex-wrap items-center gap-1 mb-1 text-[10px] text-fg-secondary">
              {recHeroStats.bpmMin > 0 && recHeroStats.bpmMax > 0 && (
                <span className="px-1.5 py-0.5 rounded-[3px] bg-white/[0.05]">
                  BPM {recHeroStats.bpmMin}–{recHeroStats.bpmMax}
                </span>
              )}
              <span className="px-1.5 py-0.5 rounded-[3px] bg-white/[0.05]">
                {t['workbench.export.bgm.beatStrength'].replace(
                  '{strength}',
                  recHeroStats.beatStrength === '强'
                    ? t['workbench.export.bgm.beatStrong']
                    : t['workbench.export.bgm.beatMid'],
                )}
              </span>
            </div>
            {deepRecommendation.tracks.map((track) => {
              const key = `${track.libraryId || ''}|${track.name}|${track.artist}`;
              const busy = applyingTrack === key;
              return (
                <div key={key} className="flex items-center gap-1.5 min-h-[28px] text-[11px]">
                  <span className="shrink-0 text-[10px] text-fg-secondary">♪</span>
                  <div className="flex-1 min-w-0">
                    <div className="truncate text-foreground/88">
                      {track.name || t['workbench.export.bgm.untitledTrack']}
                    </div>
                    <div className="truncate text-[10px] text-fg-tertiary">
                      {[track.mood, track.artist, track.source].filter(Boolean).join(' · ') || '—'}
                      {track.beatFit
                        ? t['workbench.export.bgm.beatFitSuffix'].replace(
                            '{fit}',
                            track.beatFit.includes('高')
                              ? t['workbench.export.bgm.beatFit.high']
                              : track.beatFit.includes('低')
                                ? t['workbench.export.bgm.beatFit.low']
                                : t['workbench.export.bgm.beatFit.mid'],
                          )
                        : ''}
                      {track.bpm ? ` · ${track.bpm} BPM` : ''}
                      {track.durationMs ? ` · ${Math.round(track.durationMs / 1000)}s` : ''}
                    </div>
                    <div
                      className="mt-0.5 h-[3px] rounded-full bg-white/[0.08] overflow-hidden"
                      title={t['workbench.export.bgm.beatFitTitle'].replace(
                        '{fit}',
                        track.beatFit
                          ? track.beatFit.includes('高')
                            ? t['workbench.export.bgm.beatFit.high']
                            : track.beatFit.includes('低')
                              ? t['workbench.export.bgm.beatFit.low']
                              : t['workbench.export.bgm.beatFit.mid']
                          : t['workbench.export.bgm.beatFit.mid'],
                      )}
                    >
                      <div
                        className={`h-full rounded-full ${
                          beatFitHigh(track.beatFit)
                            ? 'bg-gradient-to-r from-accent to-accent-purple'
                            : 'bg-gradient-to-r from-accent to-[#00e5ff]'
                        }`}
                        style={{ width: `${beatFitPct(track.beatFit)}%` }}
                      />
                    </div>
                  </div>
                  {track.previewUrl && (
                    <button
                      onClick={() =>
                        previewTrackUrl(
                          track.previewUrl,
                          `rec:${key}`,
                          track.name || t['workbench.export.bgm.previewTrackTitle'],
                        )
                      }
                      title={
                        trackPreview?.key === `rec:${key}` && !trackPreview.paused
                          ? t['workbench.export.bgm.pausePreview']
                          : t['workbench.export.bgm.previewRecommendTitle']
                      }
                      className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                    >
                      {trackPreview?.key === `rec:${key}` && !trackPreview.paused
                        ? t['workbench.export.bgm.pause']
                        : t['workbench.export.bgm.audition']}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      const kw = `${track.name || ''} ${track.artist || ''}`.trim();
                      if (!kw) return;
                      void navigator.clipboard
                        .writeText(kw)
                        .then(() => {
                          setCopiedBgmKey(key);
                          setTimeout(() => setCopiedBgmKey((cur) => (cur === key ? null : cur)), 1500);
                          AppNotifier.success(
                            t['workbench.export.bgm.copiedKeyword'].replace('{keyword}', kw),
                          );
                        })
                        .catch(() => AppNotifier.error(t['workbench.export.common.copyFail']));
                    }}
                    title={t['workbench.export.bgm.findSongTitle']}
                    className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.05] text-[10px] text-fg-secondary hover:bg-white/[0.09] hover:text-foreground cursor-pointer outline-none"
                  >
                    {copiedBgmKey === key
                      ? t['workbench.export.bgm.copied']
                      : t['workbench.export.bgm.findSong']}
                  </button>
                  <button
                    onClick={() => void applyRecommendTrack(track)}
                    disabled={!!applyingTrack}
                    title={t['workbench.export.bgm.applyTitle']}
                    className="shrink-0 h-[20px] px-1.5 rounded-[4px] bg-white/[0.08] text-[10px] text-foreground/85 hover:bg-white/[0.14] cursor-pointer outline-none disabled:opacity-40 disabled:cursor-default"
                  >
                    {busy
                      ? t['workbench.export.bgm.downloading']
                      : t['workbench.export.bgm.apply']}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </Sec>

      <Sec
        title={t['workbench.export.output.title']}
        meta={t['workbench.export.output.meta'].replace('{ratio}', projectRatio)}
      >
        <KV
          label={t['workbench.export.output.ratioLabel']}
          value={t['workbench.export.output.meta'].replace('{ratio}', projectRatio)}
        />
        <KV
          label={t['workbench.export.output.durationLabel']}
          value={formatTime(totalSec)}
          title={t['workbench.export.output.durationTitle']}
        />
        <div className="flex items-center justify-between gap-2 min-h-[28px] px-1 -mx-1 text-[11px]">
          <span className="shrink-0 text-fg-secondary">{t['workbench.export.output.transition']}</span>
          <Stepper
            value={transitions}
            onChange={(v) => setExportSettings({ transitions: v })}
            min={0}
            max={Math.max(0, cutSegments.length - 1)}
            suffix={t['workbench.export.output.transitionSuffix']}
            width="w-[42px]"
          />
        </div>
        <div className="flex items-center justify-between gap-2 min-h-[28px] px-1 -mx-1 text-[11px]">
          <span className="shrink-0 text-fg-secondary">{t['workbench.export.output.bitrate']}</span>
          <Stepper
            value={bitrateMbps}
            onChange={(v) => setExportSettings({ bitrateMbps: v })}
            min={4}
            max={24}
            step={2}
            suffix=" Mbps"
            width="w-[62px]"
          />
        </div>
        <KV label={t['workbench.export.output.sizeLabel']} value={`${estimatedMb} MB`} />
        <KV
          label={t['workbench.export.output.subtitleLabel']}
          value={t['workbench.export.output.subtitleValue']}
        />
        <KV
          label={t['workbench.export.output.voiceLabel']}
          value={t['workbench.export.output.voiceValue']
            .replace('{ready}', String(ttsReady))
            .replace('{total}', String(matches.filter((m) => !m.keepOriginalAudio).length))}
        />
        <KV
          label={t['workbench.export.output.opedLabel']}
          value={t['workbench.export.output.opedValue']}
          title={t['workbench.export.output.opedTitle']}
        />
        <KV
          label={t['workbench.export.output.outDirLabel']}
          value={outDir || t['workbench.export.output.outDirUnset']}
          onClick={() => void pickOutDir()}
          title={t['workbench.export.output.outDirTitle']}
        />
        <Note>
          {t['workbench.export.output.note']
            .replace('{confirmed}', String(confirmedMatches))
            .replace('{total}', String(matches.length))
            .replace('{max}', String(Math.max(0, cutSegments.length - 1)))}
        </Note>
      </Sec>

      <Sec
        title={t['workbench.export.records.title']}
        meta={t['workbench.export.records.meta'].replace('{count}', String(exportRecords.length))}
      >
        {exportRecords.length === 0 ? (
          <Empty>{t['workbench.export.records.empty']}</Empty>
        ) : (
          <>
            {exportRecords.map((rec) => (
              <Row
                key={rec.id}
                onClick={() => void API.system.openPath(rec.filePath)}
                title={t['workbench.export.records.openTitle'].replace('{path}', rec.filePath)}
              >
                <span className="shrink-0 text-[10px] px-1 rounded bg-white/[0.06] text-fg-secondary">
                  {rec.kind}
                </span>
                <span className="flex-1 min-w-0 truncate text-foreground/88">{rec.fileName}</span>
                {rec.sizeBytes ? (
                  <span className="shrink-0 text-[10px] font-mono text-fg-tertiary">{formatBytes(rec.sizeBytes)}</span>
                ) : null}
                <span className="shrink-0 text-[10px] font-mono text-fg-tertiary">
                  {formatRecordTime(rec.createdAt)}
                </span>
              </Row>
            ))}
            <div className="flex gap-1 mt-1">
              <ActionBtn
                onClick={() => {
                  const first = exportRecords[0];
                  if (first) void API.system.openPath(first.filePath.replace(/[\\/][^\\/]*$/, ''));
                }}
              >
                {t['workbench.export.records.openFolder']}
              </ActionBtn>
              <ActionBtn
                onClick={() => {
                  clearExportRecords();
                  const pid = useProjectStore.getState().projectId;
                  if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
                }}
              >
                {t['workbench.export.records.clear']}
              </ActionBtn>
            </div>
          </>
        )}
      </Sec>

      {replacingId && <ReplaceChunkModal matchId={replacingId} onClose={() => setReplacingId(null)} />}
      {previewId && <MatchPreviewModal matchId={previewId} onClose={() => setPreviewId(null)} />}
    </div>
  );
};

// ── 入口 ─────────────────────────────────────────────────

export const WorkbenchSidePanes: React.FC<WorkbenchSidePanesProps> = ({ pane, onOpenRoom, onRunStep }) => {
  if (pane === 'lib') return <LibPane onOpenRoom={onOpenRoom} onRunStep={onRunStep} />;
  if (pane === 'watch') return <WatchPane onOpenRoom={onOpenRoom} onRunStep={onRunStep} />;
  if (pane === 'write') return <WritePane onOpenRoom={onOpenRoom} onRunStep={onRunStep} />;
  if (pane === 'voice') return <VoicePane onOpenRoom={onOpenRoom} onRunStep={onRunStep} />;
  return <ExportPane onOpenRoom={onOpenRoom} onRunStep={onRunStep} />;
};

export default WorkbenchSidePanes;
