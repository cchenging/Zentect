// StepIndicator - 步骤导航指示器
import React from 'react';
import { StatusIcon } from './status-icon';
import type { LucideIcon } from 'lucide-react';

interface Step {
  id: string | number;
  label: string;
  /** 可选：人设/剧组合职图标（如 lucide Search/Mic/Clapperboard），提升剧组观感 */
  icon?: LucideIcon;
  /** 可选：步骤号角标（默认直接用 step.id 数字） */
  badge?: string | number;
}

interface StepIndicatorProps {
  currentStep: number;
  steps: Step[];
  stepStatuses?: Array<'idle' | 'running' | 'completed' | 'failed'> | Record<string, string>;
  stepCompleted?: boolean[] | Record<string, boolean>;
  /** 🎫 阶段4：各步骤产物有效性（stale/unverified/legacy），仅用于过期提示，不阻断用户操作 */
  artifactStates?: string[];
  onStepClick?: (step: number) => void;
}

/**
 * 步骤导航指示器
 * - 点击步骤按钮时，将 step.id 转为数字传给 onStepClick（步骤号 1-N）
 * - 旧版 bug：传 index（0-N），导致点击步骤2实际进入步骤1，全错位
 * - 修复：传 Number(step.id)，与 STEPS 常量的 key（1-5）一致
 */
export const StepIndicator: React.FC<StepIndicatorProps> = ({
  currentStep,
  steps,
  stepStatuses,
  stepCompleted,
  artifactStates,
  onStepClick,
}) => {
  /** 安全取步骤状态：兼容数组和对象两种格式 */
  const getStatus = (index: number): 'idle' | 'running' | 'completed' | 'failed' => {
    if (Array.isArray(stepStatuses)) {
      return (stepStatuses[index] as any) || 'idle';
    }
    if (stepStatuses && typeof stepStatuses === 'object') {
      return (stepStatuses[index] as any) || (stepStatuses[String(index)] as any) || 'idle';
    }
    return 'idle';
  };

  /** 安全取完成状态：兼容数组和对象两种格式 */
  const isCompleted = (index: number): boolean => {
    if (Array.isArray(stepCompleted)) {
      return !!stepCompleted[index];
    }
    if (stepCompleted && typeof stepCompleted === 'object') {
      return !!(stepCompleted[index] ?? stepCompleted[String(index)]);
    }
    return false;
  };

  return (
    <div className="flex items-center gap-0">
      {steps.map((step, i) => {
        /** 💥 关键修复：stepId 用 Number(step.id)，不是 index i
         *  STEPS 常量 key 是 1-5，StepPanel.handleStepClick 期望接收 1-5 */
        const stepId = Number(step.id);
        const status = getStatus(i);
        const isActive = stepId === currentStep;
        const isDone = status === 'completed' || isCompleted(i);
        const isRunning = status === 'running';
        /** 🎫 阶段4：已完成但产物过期/未验证 → 用警示图标与暖色提示（不改变可点击行为） */
        const artifactState = Array.isArray(artifactStates) ? artifactStates[i] : undefined;
        const isArtifactExpired = isDone && (artifactState === 'stale' || artifactState === 'unverified');
        const expiredTitle = artifactState === 'stale'
          ? '上游已变更，产物已过期，需重跑该步骤'
          : artifactState === 'unverified'
            ? '产物版本未验证（执行中断或后端直写），需重跑该步骤'
            : undefined;
        const colorClass = isActive
          ? 'text-accent'
          : isArtifactExpired
            ? 'text-amber-500'
            : isDone ? 'text-accent-green' : isRunning ? 'text-primary' : 'text-muted-foreground';
        const bgClass = isActive
          ? 'bg-accent text-background'
          : isArtifactExpired
            ? 'bg-amber-500/20 text-amber-500'
            : isDone ? 'bg-accent-green/20 text-accent-green' : isRunning ? 'bg-primary/20' : 'bg-muted text-muted-foreground';
        return (
          <div key={step.id} className="flex items-center">
            <button onClick={() => onStepClick?.(stepId)} title={expiredTitle}
              className={`flex items-center gap-1.5 cursor-pointer outline-none ${colorClass}`}>
              <div className={`w-[22px] h-[22px] rounded-md flex items-center justify-center text-[12px] font-bold ${bgClass}`}>
                {isArtifactExpired ? <StatusIcon status="warning" size={12} /> : isDone ? <StatusIcon status="completed" size={12} /> : isRunning ? <StatusIcon status="running" size={12} /> : step.icon ? <step.icon size={13} className={colorClass} /> : <>{step.badge ?? stepId}</>}
              </div>
              <span className="text-[12px] font-medium hidden xl:inline">{step.label}</span>
            </button>
            {i < steps.length - 1 && (
              <div className={`w-7 h-px mx-1 ${stepId < currentStep ? 'bg-accent-green/40' : 'bg-border/30'}`} />
            )}
          </div>
        );
      })}
    </div>
  );
};

export default StepIndicator;
