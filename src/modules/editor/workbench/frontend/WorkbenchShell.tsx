// Module: editor/workbench/frontend/WorkbenchShell
// 新版工作台外壳（房间式布局）：原声 / 分镜 / 剧本 / 成片。
//
// 设计约束（方案 C）：
//   · 只新建「外壳」，不复制任何业务组件/导出逻辑；
//   · 5 个步骤内容与 <ExportModal /> 原样复用，保证导出行为与旧版完全一致；
//   · 房间切换 / 界面切换只重挂载 UI，不触碰 project/pipeline/step stores，数据不重载。

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useLocation } from 'react-router-dom';
import {
  AudioLines,
  BookOpen,
  Clapperboard,
  Scissors,
  Settings as SettingsIcon,
  Loader2,
  FolderOpen,
  Film,
  Eye,
  PenLine,
  Mic,
  Undo2,
  Redo2,
  Sun,
  Moon,
  Monitor,
  Sparkles,
  AlertTriangle,
  Play,
  ChevronRight,
  Upload,
} from 'lucide-react';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useStep2Store } from '@modules/pipeline/stores/useStep2Store';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep4Store } from '@modules/pipeline/stores/useStep4Store';
import { useStep5Store } from '@modules/pipeline/stores/useStep5Store';
import { usePlayerStore } from '@modules/editor/stores/usePlayerStore';
import { useEditorNavStore } from '@modules/editor/stores/useEditorNavStore';
import { usePipelineStore } from '@renderer/store/usePipelineStore';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { useStore, useEditorStore } from '@renderer/store/useStore';
import { WindowControls } from '@renderer/components/window-controls';
import { ExportModal } from '@modules/editor/shell/frontend/components/ExportModal';
import { UiVariantSwitch } from '@modules/editor/shell/frontend/components/UiVariantSwitch';
import { OneClickWizard, type OneClickConfig } from '@modules/editor/shell';
import { useStepRunner } from '@modules/editor/shell';
import { API } from '@renderer/api';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { usePipelineOrchestrator } from '@modules/editor/shell/frontend/hooks/usePipelineOrchestrator';
import { useArtifactEvaluations } from '@modules/editor/shell/frontend/hooks/useArtifactEvaluations';
import { AsrRoom } from './components/AsrRoom';
import { WriterRoom } from './components/WriterRoom';
import { BoardRoom } from './components/BoardRoom';
import { EditRoom } from './components/EditRoom';
import { WorkbenchTimeline, type TimelineMode } from './components/WorkbenchTimeline';
import { WorkbenchNotifications } from './components/WorkbenchNotifications';
import { WorkbenchSidePanes, type SidePaneKey } from './components/WorkbenchSidePanes';
import { WorkbenchPropBar } from './components/WorkbenchPropBar';
import { useAutoPilot } from './hooks/useAutoPilot';
import { useAutoPilotStore } from '@modules/pipeline/stores/useAutoPilotStore';
import { useI18n } from '@renderer/store/useI18n';

type RoomKey = 'asr' | 'writer' | 'script' | 'edit';

/** 一键成片向导参数 → 业务落点映射（与经典编辑器 editor/index.tsx 同口径） */
const ONE_CLICK_DURATION_SEC: Record<string, number> = { '1 分钟': 60, '3 分钟': 180, '5 分钟': 300 };
const ONE_CLICK_RATIO: Record<string, string> = { '9:16': '9/16', '16:9': '16/9', '1:1': '1/1' };
const ONE_CLICK_EDGE_VOICE: Record<string, string> = {
  '晓晓 · 活泼女声': 'zh-CN-XiaoxiaoNeural',
  '云希 · 温柔男声': 'zh-CN-YunxiNeural',
  '云扬 · 沉稳男声': 'zh-CN-YunyangNeural',
};
const ONE_CLICK_RECIPE: Record<
  string,
  { contentKind?: 'movie' | 'series' | 'science' | 'documentary'; audioStrategy: 'smart_keep' | 'pure_narration' | 'original_focus' }
> = {
  story: { contentKind: 'movie', audioStrategy: 'smart_keep' },
  talk: { audioStrategy: 'pure_narration' },
  mix: { audioStrategy: 'original_focus' },
};

const ROOMS: { key: RoomKey; labelKey: string; icon: React.ElementType; hintKey: string }[] = [
  { key: 'asr', labelKey: 'workbench.shell.rooms.asr.label', icon: AudioLines, hintKey: 'workbench.shell.rooms.asr.hint' },
  { key: 'script', labelKey: 'workbench.shell.rooms.script.label', icon: Clapperboard, hintKey: 'workbench.shell.rooms.script.hint' },
  { key: 'writer', labelKey: 'workbench.shell.rooms.writer.label', icon: BookOpen, hintKey: 'workbench.shell.rooms.writer.hint' },
  { key: 'edit', labelKey: 'workbench.shell.rooms.edit.label', icon: Scissors, hintKey: 'workbench.shell.rooms.edit.hint' },
];

/** 节点 → i18n key（与经典 EditorStatusBar ROLE_NARRATION 同源，仅展示层包装） */
const ROLE_NARRATION_KEY: Record<string, string> = {
  关键帧提取: 'workbench.shell.node.frames',
  音频分离: 'workbench.shell.node.audio',
  人声分离: 'workbench.shell.node.audio',
  'ASR 识别': 'workbench.shell.node.asr',
  人脸检测: 'workbench.shell.node.faceDetect',
  人脸聚类: 'workbench.shell.node.faceCluster',
  数据组装: 'workbench.shell.node.assemble',
  语义提取: 'workbench.shell.node.semantic',
  语义流生成: 'workbench.shell.node.semanticFlow',
  初始化: 'workbench.shell.node.init',
  完成: 'workbench.shell.node.done',
};

export const WorkbenchShell: React.FC = () => {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { id } = useParams();
  const projectName = useProjectStore((s) => s.projectName) || t['workbench.shell.project.unnamed'];
  const mediaItems = useProjectStore((s) => s.mediaItems);
  const videoItems = mediaItems.filter((item) => item.type === 'video');
  const audioItems = mediaItems.filter((item) => item.type === 'audio');
  const shots = useProjectStore((s) => s.shots);
  const asrCount = useStep1Store((s) => s.asrLines.length);
  const vlmCount = useStep2Store((s) => s.vlmFrames.length);
  const scriptCount = useStep3Store((s) => s.scriptParagraphs.length);
  const ttsCount = useStep4Store((s) => s.ttsResults.length);
  const matchCount = useStep5Store((s) => s.matchResults.length);
  const canUndo = useProjectStore((s) => s.pastSnapshots.length > 0);
  const canRedo = useProjectStore((s) => s.futureSnapshots.length > 0);
  const undo = useProjectStore((s) => s.undo);
  const redo = useProjectStore((s) => s.redo);
  const saveStatus = useEditorStore((s) => s.saveStatus);
  const lastSavedTime = useEditorStore((s) => s.lastSavedTime);
  const mode = useEditorStore((s) => s.mode);
  const cycleMode = useEditorStore((s) => s.cycleMode);
  const activePlaySourceId = usePlayerStore((s) => s.activePlaySource?.id);
  const setActivePlaySource = usePlayerStore((s) => s.setActivePlaySource);
  const [railPane, setRailPane] = useState<'proj' | SidePaneKey>('proj');
  /** 素材行选中态：单击仅高亮，双击才载入左侧监看 */
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  /** 属性栏选中项（素材行单击） */
  const selectItem = useEditorStore((s) => s.selectItem);
  const hydrationStatus = useStore((s) => s.hydrationStatus);
  const [room, setRoom] = useState<RoomKey>('asr');
  /** 时间线不再手动切换：仅「成片」房间且已有匹配数据时显示成片，其余页签一律原片 */
  const timelineMode: TimelineMode = room === 'edit' && matchCount > 0 ? 'cut' : 'orig';

  /** 复用旧版导入/替换/步骤运行逻辑，保证素材与管线入口行为一致 */
  const { handleVideoImport, handleReplaceVideo, handleRunStep, handleAbortPipeline, startCurrentStep, handleStart } = useStepRunner(id);
  const { executeStep } = usePipelineOrchestrator();
  const pipelineRunning = usePipelineStore((s) => s.pipelineRunning);
  const pipelineProgress = usePipelineStore((s) => s.pipelineProgress);
  const pipelineNode = usePipelineStore((s) => s.pipelineNode);
  const pipelineError = usePipelineStore((s) => s.pipelineError);
  const resetPipeline = usePipelineStore((s) => s.resetPipeline);
  const stepStatuses = usePipelineStore((s) => s.stepStatuses);
  /** 手动 / 自动模式（与经典 StepPanel 同源：自动=本步完成后自动进入下一步） */
  const isAutoMode = useEditorNavStore((s) => s.isAutoMode);
  const setIsAutoMode = useEditorNavStore((s) => s.setIsAutoMode);
  /** 当前步骤（与经典导航同源）：房间切换同步 currentStep，自动模式推进时房间/面板跟随 */
  const currentStep = useEditorNavStore((s) => s.currentStep);
  /** 产物有效性（与经典 StepPanel 底部状态徽标同源）：已过期 / 未验证提示当前步骤需重跑 */
  const artifactEvaluations = useArtifactEvaluations();
  const currentArtifactState = artifactEvaluations[currentStep - 1]?.state;
  const currentArtifactExpired =
    stepStatuses[currentStep - 1] === 'completed' &&
    (currentArtifactState === 'stale' || currentArtifactState === 'unverified');
  /** 房间 → 步骤号映射（4 步配音在经典里没有独立房间，落到剧本房间并打开播音面板） */
  const openRoom = useCallback((r: RoomKey) => {
    setRoom(r);
    const stepByRoom: Record<RoomKey, number> = { asr: 1, script: 2, writer: 3, edit: 5 };
    useEditorNavStore.getState().setCurrentStep(stepByRoom[r]);
  }, []);
  /** 下一步（对齐经典 StepPanel 底部按钮）：仅当前步骤已完成时允许前进 */
  const goNextStep = () => {
    if (currentStep >= 5 || stepStatuses[currentStep - 1] !== 'completed') return;
    const next = currentStep + 1;
    useEditorNavStore.getState().setCurrentStep(next);
    setRoom(next === 2 ? 'script' : next === 3 ? 'writer' : next <= 4 ? 'writer' : 'edit');
    if (next === 4) setRailPane('voice');
  };
  const autoRoomStepRef = useRef(currentStep);
  useEffect(() => {
    if (!isAutoMode) {
      autoRoomStepRef.current = currentStep;
      return;
    }
    if (autoRoomStepRef.current === currentStep) return;
    autoRoomStepRef.current = currentStep;
    setRoom(currentStep <= 1 ? 'asr' : currentStep === 2 ? 'script' : currentStep <= 4 ? 'writer' : 'edit');
    if (currentStep === 4) setRailPane('voice');
  }, [currentStep, isAutoMode]);
  /** 整条管线总进度（与经典 EditorStatusBar 同口径：(已完成步骤 + 当前步骤进度/100) / 5） */
  const completedSteps = stepStatuses.filter((st) => st === 'completed').length;
  const overallProgress = pipelineRunning
    ? Math.min(
        100,
        Math.round(((completedSteps + Math.min(100, Math.max(0, pipelineProgress)) / 100) / 5) * 100),
      )
    : Math.round((completedSteps / 5) * 100);
  /** 一键成片向导（经典 StepPanel 入口对齐） */
  const [wizardOpen, setWizardOpen] = useState(false);
  /** 新建项目（无素材）进入工作台时自动弹向导一次（与经典编辑器同口径） */
  const location = useLocation();
  const justCreated = (location.state as { justCreated?: boolean } | null)?.justCreated === true;
  const wizardAutoOpened = useRef(false);
  useEffect(() => {
    if (wizardAutoOpened.current || hydrationStatus !== 'READY') return;
    wizardAutoOpened.current = true;
    if (justCreated && videoItems.length === 0) setWizardOpen(true);
  }, [hydrationStatus, videoItems.length, justCreated]);
  /** 项目名行内重命名（经典 TopBar 能力对齐） */
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(projectName);
  const confirmRename = async () => {
    const trimmed = nameDraft.trim();
    setEditingName(false);
    if (!trimmed || trimmed === projectName) return;
    const pid = useProjectStore.getState().projectId;
    if (!pid) return;
    try {
      await API.project.rename(pid, trimmed);
      useProjectStore.getState().setProjectMeta(pid, trimmed);
    } catch (err: any) {
      AppNotifier.error(
        t['workbench.shell.error.renameFailed'].replace('{error}', err?.message || t['workbench.shell.error.unknown']),
      );
    }
  };
  /** 向导确认：写入配方/时长/比例/音色/创作描述后启动管线（与经典编辑器同口径） */
  const handleWizardStart = useCallback(
    async (cfg: OneClickConfig) => {
      const step3 = useStep3Store.getState();
      const base = step3.pipelineParams;
      const recipe = ONE_CLICK_RECIPE[cfg.recipe] ?? ONE_CLICK_RECIPE.talk;
      step3.setPipelineParams({
        ...base,
        audioStrategy: recipe.audioStrategy,
        contentKind: recipe.contentKind ?? base.contentKind ?? 'series',
        targetDurationSec: ONE_CLICK_DURATION_SEC[cfg.duration] ?? base.targetDurationSec ?? 0,
        creativeBrief: cfg.brief?.trim() || undefined,
      });
      const ratio = ONE_CLICK_RATIO[cfg.ratio];
      if (ratio) useStore.getState().setProjectRatio(ratio);
      if (useStep4Store.getState().ttsEngine === 'edge') {
        const voiceId = ONE_CLICK_EDGE_VOICE[cfg.voice];
        if (voiceId) useStep4Store.getState().selectVoiceManual(voiceId);
      }
      const pid = useProjectStore.getState().projectId;
      if (pid) {
        const s4 = useStep4Store.getState();
        void API.project
          .saveData(pid, {
            pipelineParams: useStep3Store.getState().pipelineParams,
            ttsVoiceId: s4.ttsVoiceId,
            ttsVoiceManual: s4.voiceManual,
          })
          .catch((err) => console.error('[工作台·一键成片] 参数落盘失败:', err));
      }
      setRoom('asr');
      setRailPane('lib');
      await handleStart();
    },
    [handleStart]
  );

  /** 手动执行某步：清空自动重跑计数，避免用户反复小改触发「超限暂停」；
   *  用户主动运行一律 force=true（与经典「启动」一致），步骤1 走子任务链入口 */
  const runStepManual = useCallback(
    (step: number) => {
      useAutoPilotStore.getState().resetCounts();
      if (step === 1) {
        useEditorNavStore.getState().setCurrentStep(1);
        return startCurrentStep();
      }
      return executeStep(step, true);
    },
    [executeStep, startCurrentStep]
  );

  /** Auto-Pilot：空闲即按产物有效性自动推进 1→5，全部有效后停在成片预览 */
  useAutoPilot({
    runStep: handleRunStep,
    onStepStart: (step) =>
      setRoom(step <= 1 ? 'asr' : step === 2 ? 'script' : step === 3 ? 'writer' : 'edit'),
    onFinished: () => setRoom('edit'),
  });

  /** 导入 / 替换后自动切到原声视图：边识别边看进度与逐句结果
   *  autoStart=true 只在工作台生效，经典界面沿用原手动启动行为 */
  const importAndOpenAsr = async () => {
    setRoom('asr');
    await handleVideoImport(true);
  };
  const replaceAndOpenAsr = async () => {
    setRoom('asr');
    await handleReplaceVideo(true);
  };

  /** 兜底自动入队：从项目列表「新建 + 导入视频」直接进入工作台时不会经过上面的导入按钮，
   *  这里检测「已有视频但没有任何步骤1 产物」时补一次入队；同一项目同一素材只补一次 */
  const bootstrappedRef = useRef<string | null>(null);
  const firstVideoId = videoItems[0]?.id;
  useEffect(() => {
    if (!firstVideoId || hydrationStatus !== 'READY') return;
    const st = useProjectStore.getState();
    const key = `${st.projectId}:${firstVideoId}`;
    if (bootstrappedRef.current === key) return;
    const { extractedData } = st;
    const hasArtifacts =
      extractedData.framePaths.length > 0 ||
      !!extractedData.videoPath ||
      !!extractedData.vocalPath ||
      extractedData.asrLines.length > 0;
    if (hasArtifacts || usePipelineStore.getState().pipelineRunning) return;
    const video = st.mediaItems.find((m) => m.id === firstVideoId);
    if (!video?.filePath) return;
    bootstrappedRef.current = key;
    useEditorNavStore.getState().setCurrentStep(1);
    console.log('[工作台] 检测到新导入视频且无产物，自动入队步骤1 · media=' + video.id);
    void startCurrentStep({ onlyKeys: ['frames', 'audio', 'whisper'], media: video });
  }, [firstVideoId, hydrationStatus, startCurrentStep]);

  /** 拖拽导入视频（经典编辑器拖拽导入对齐）：仅接受视频后缀，导入后切到原声房间 */
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounterRef = useRef(0);
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);
  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current++;
    if (e.dataTransfer.types.includes('Files')) setIsDragOver(true);
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragCounterRef.current--;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragOver(false);
    }
  }, []);
  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    dragCounterRef.current = 0;
    const files = e.dataTransfer.files;
    if (!files || files.length === 0) return;
    const pid = useProjectStore.getState().projectId;
    if (!pid) return;
    const videoExts = ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.flv', '.wmv', '.m4v'];
    const filePaths: string[] = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i] as File & { path?: string };
      const fp = f.path || f.name;
      const ext = '.' + fp.split('.').pop()?.toLowerCase();
      if (videoExts.includes(ext)) filePaths.push(fp);
    }
    if (filePaths.length === 0) {
      AppNotifier.warning(t['workbench.shell.error.dragUnsupported']);
      return;
    }
    try {
      usePlayerStore.setState({ currentTime: 0, isPlaying: false });
      const newItems = await API.media.import(pid, filePaths);
      if (Array.isArray(newItems) && newItems.length > 0) {
        useProjectStore.getState().addMediaItems(newItems);
        usePlayerStore.getState().setActivePlaySource(newItems[0]);
        setRoom('asr');
        setRailPane('lib');
      }
    } catch (err: any) {
      console.error('[工作台] 拖拽导入失败:', err);
      AppNotifier.error(
        t['workbench.shell.error.dragFailed'].replace('{error}', err?.message || t['workbench.shell.error.unknown']),
      );
    }
  }, []);

  /** 右栏素材行：点击切换监看源，并从 0 开始（原型 .vid.on） */
  const selectMedia = (item: (typeof mediaItems)[number]) => {
    setActivePlaySource(item);
    const st = usePlayerStore.getState();
    st.pause();
    st.seek(0);
  };

  /** 右栏标题与计数：六个面板共用一条头部 */
  const paneTitle =
    railPane === 'proj'
      ? t['workbench.shell.pane.project']
      : railPane === 'lib'
        ? t['workbench.shell.pane.lib']
        : railPane === 'watch'
          ? t['workbench.shell.pane.watch']
          : railPane === 'write'
            ? t['workbench.shell.pane.write']
            : railPane === 'voice'
              ? t['workbench.shell.pane.voice']
              : t['workbench.shell.pane.export'];
  const paneMeta =
    railPane === 'proj'
      ? projectName
      : railPane === 'lib'
        ? t['workbench.shell.meta.frames'].replace('{count}', String(vlmCount))
        : railPane === 'watch'
          ? t['workbench.shell.meta.shots'].replace('{count}', String(shots.length))
          : railPane === 'write'
            ? t['workbench.shell.meta.sentences'].replace('{count}', String(scriptCount))
            : railPane === 'voice'
              ? t['workbench.shell.meta.items'].replace('{count}', String(ttsCount))
              : t['workbench.shell.meta.segments'].replace('{count}', String(matchCount));
  const paneRight =
    railPane === 'proj'
      ? t['workbench.shell.meta.media'].replace('{count}', String(mediaItems.length))
      : railPane === 'lib'
        ? t['workbench.shell.meta.asrLines'].replace('{count}', String(asrCount))
        : railPane === 'watch'
          ? t['workbench.shell.meta.matches'].replace('{count}', String(matchCount))
          : railPane === 'write'
            ? t['workbench.shell.meta.tts'].replace('{count}', String(ttsCount))
            : railPane === 'voice'
              ? t['workbench.shell.meta.tts'].replace('{count}', String(ttsCount))
              : t['workbench.shell.meta.output'];

  return (
    <div
      className={`relative flex flex-col h-screen w-screen bg-bg-primary text-foreground overflow-hidden ${
        isDragOver ? 'ring-2 ring-accent ring-inset' : ''
      }`}
      style={{
        background:
          'radial-gradient(120% 80% at 12% -10%, color-mix(in srgb, #fff 5%, transparent), transparent 62%), var(--bg-primary)',
      }}
      onDragOver={handleDragOver}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleDrop(e)}
    >
      {/* 拖拽导入视频视觉覆盖层（经典编辑器拖拽导入对齐） */}
      {isDragOver && (
        <div className="absolute inset-0 z-50 bg-accent/10 backdrop-blur-sm flex items-center justify-center pointer-events-none">
          <div className="glass-card px-8 py-6 rounded-2xl border-2 border-accent border-dashed flex flex-col items-center gap-3">
            <Upload size={36} className="text-accent" />
            <span className="text-accent font-semibold text-sm">{t['workbench.shell.drag.title']}</span>
            <span className="text-muted-foreground text-xs">{t['workbench.shell.drag.desc']}</span>
          </div>
        </div>
      )}
      {/* 工作台头部：返回 / 项目名 / 房间导航 / 界面切换 / 导出（原样复用 ExportModal） */}
      <header className="h-[40px] w-full bg-transparent flex items-center justify-between pl-2 pr-1 shrink-0 select-none relative z-40 [-webkit-app-region:drag]">
        <div className="flex items-center gap-2 [-webkit-app-region:no-drag]">
          <button
            onClick={() => navigate('/')}
            className="h-6 pl-1 text-[13px] font-semibold tracking-[0.2px] text-foreground shrink-0 hover:opacity-80 transition-opacity cursor-pointer outline-none"
            title={t['workbench.shell.header.returnHome']}
          >
            Zentect
          </button>
          {editingName ? (
            <input
              value={nameDraft}
              autoFocus
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => void confirmRename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void confirmRename();
                else if (e.key === 'Escape') setEditingName(false);
              }}
              className="w-[200px] h-[24px] px-2 rounded-md bg-white/[0.06] border border-white/20 text-[13px] font-semibold text-foreground outline-none"
            />
          ) : (
            <button
              onClick={() => {
                setNameDraft(projectName);
                setEditingName(true);
              }}
              title={t['workbench.shell.header.renameTitle']}
              className="text-[13px] font-semibold text-foreground max-w-[200px] truncate hover:text-accent transition-colors cursor-pointer outline-none"
            >
              {projectName}
            </button>
          )}
        </div>

        <div className="flex items-center gap-0.5 [-webkit-app-region:no-drag]">
          <button
            onClick={() => setWizardOpen(true)}
            title={t['workbench.shell.header.wizardTitle']}
            className="inline-flex items-center gap-1 h-[24px] px-2 mr-1 rounded-md text-[12px] text-muted-foreground hover:text-foreground hover:bg-white/[0.06] transition-colors cursor-pointer outline-none"
          >
            <Sparkles size={13} />
            {t['workbench.shell.header.wizard']}
          </button>
          <UiVariantSwitch />
          <button
            onClick={cycleMode}
            className="w-7 h-[26px] flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-white/[0.04] rounded-md transition-colors cursor-pointer outline-none"
            title={
              mode === 'dark'
                ? t['workbench.shell.header.theme.dark']
                : mode === 'light'
                  ? t['workbench.shell.header.theme.light']
                  : t['workbench.shell.header.theme.system']
            }
          >
            {mode === 'dark' ? <Moon size={17} /> : mode === 'light' ? <Sun size={17} /> : <Monitor size={17} />}
          </button>
          <WorkbenchNotifications
            onOpenRoom={openRoom}
            onOpenQueue={() => setRailPane('lib')}
            onOpenPane={(pane) => setRailPane(pane)}
          />
          <ExportModal useProjectExportSettings />
          <button
            onClick={() => navigate('/settings')}
            className="w-7 h-[26px] flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-white/[0.04] rounded-md transition-colors cursor-pointer outline-none"
            title={t['workbench.shell.header.settings']}
          >
            <SettingsIcon size={17} />
          </button>
          <div className="w-[1px] h-[18px] bg-white/[0.14] mx-1" />
          <WindowControls
            hoverBgClassName="hover:bg-muted hover:text-foreground"
            closeHoverBgClassName="hover:bg-accent-rose hover:text-background"
            onClose={() => navigate('/')}
            closeTitle={t['workbench.shell.header.returnHome']}
          />
        </div>
      </header>

      {/* 全局进度线：2px 贴顶横跨，口径与经典 EditorStatusBar 一致 */}
      <div className="h-[2px] w-full shrink-0 bg-white/[0.06] overflow-hidden">
        <div
          className="h-full bg-accent transition-all duration-500 ease-out"
          style={{ width: `${overallProgress}%` }}
        />
      </div>

      {/* 一级导航：原型的 40px 纯文字页签行 */}
      <div className="h-10 shrink-0 flex items-center gap-0.5 px-3 select-none" role="tablist">
        {ROOMS.map((item) => {
          const active = room === item.key;
          return (
            <button
              key={item.key}
              role="tab"
              aria-selected={active}
              onClick={() => openRoom(item.key)}
              title={t[item.hintKey]}
              className={`h-8 px-3 rounded-md text-[14px] transition-colors cursor-pointer outline-none ${
                active
                  ? 'text-foreground font-semibold bg-white/[0.08]'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {t[item.labelKey]}
            </button>
          );
        })}
        <div className="ml-auto flex items-center gap-4 text-[12px] text-muted-foreground">
          {/* 当前步骤状态徽标（对齐经典 StepPanel 底部徽标：已完成 / 已过期需重跑 / 未验证需重跑 / 失败 / 等待） */}
          {!pipelineRunning &&
            (() => {
              const st = stepStatuses[currentStep - 1];
              if (currentArtifactExpired) {
                return (
                  <span
                    className="inline-flex items-center h-[20px] px-1.5 rounded border border-amber-500/35 bg-amber-500/10 text-amber-300 text-[11px] shrink-0"
                    title={t['workbench.shell.status.staleTitle']}
                  >
                    {currentArtifactState === 'stale'
                      ? t['workbench.shell.status.stale']
                      : t['workbench.shell.status.unverified']}
                  </span>
                );
              }
              if (st === 'completed') {
                return (
                  <span
                    className="inline-flex items-center h-[20px] px-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 text-[11px] shrink-0"
                    title={t['workbench.shell.status.completedTitle'].replace('{step}', String(currentStep))}
                  >
                    {t['workbench.shell.status.completed']}
                  </span>
                );
              }
              if (st === 'failed') {
                return (
                  <span
                    className="inline-flex items-center h-[20px] px-1.5 rounded border border-red-500/30 bg-red-500/10 text-red-300 text-[11px] shrink-0"
                    title={t['workbench.shell.status.failedTitle'].replace('{step}', String(currentStep))}
                  >
                    {t['workbench.shell.status.failed']}
                  </span>
                );
              }
              if (st === 'idle') {
                return (
                  <span
                    className="inline-flex items-center h-[20px] px-1.5 rounded border border-white/[0.10] bg-white/[0.04] text-fg-tertiary text-[11px] shrink-0"
                    title={t['workbench.shell.status.idleTitle']}
                  >
                    {t['workbench.shell.status.idle']}
                  </span>
                );
              }
              return null;
            })()}
          {pipelineRunning && (
            <>
              {pipelineNode && (
                <span
                  className="hidden xl:inline-block text-[11px] text-muted-foreground max-w-[220px] truncate"
                  title={t['workbench.shell.status.runningNode'].replace('{node}', pipelineNode)}
                >
                  {ROLE_NARRATION_KEY[pipelineNode]
                    ? t[ROLE_NARRATION_KEY[pipelineNode]]
                    : t['workbench.shell.status.runningNode'].replace('{node}', pipelineNode)}
                </span>
              )}
              <button
                onClick={() => void handleAbortPipeline()}
                title={t['workbench.shell.status.abortTitle']
                  .replace('{progress}', String(overallProgress))
                  .replace('{step}', String(Math.round(pipelineProgress)))}
                className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[12px] text-red-300 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 transition-colors cursor-pointer outline-none"
              >
                <Loader2 size={12} className="animate-spin" />
                {t['workbench.shell.status.abort'].replace('{progress}', String(overallProgress))}
              </button>
            </>
          )}
          {!pipelineRunning && (
            <>
              <button
                onClick={() => void runStepManual(currentStep)}
                title={t['workbench.shell.status.startTitle'].replace('{step}', String(currentStep))}
                className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[12px] text-foreground bg-white/[0.06] hover:bg-white/[0.10] border border-white/[0.08] transition-colors cursor-pointer outline-none"
              >
                <Play size={11} />
                {t['workbench.shell.status.start']}
              </button>
              {currentStep < 5 && stepStatuses[currentStep - 1] === 'completed' && (
                <button
                  onClick={goNextStep}
                  title={t['workbench.shell.status.nextTitle'].replace('{step}', String(currentStep + 1))}
                  className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[12px] text-foreground bg-white/[0.06] hover:bg-white/[0.10] border border-white/[0.08] transition-colors cursor-pointer outline-none"
                >
                  {t['workbench.shell.status.next']}
                  <ChevronRight size={11} />
                </button>
              )}
            </>
          )}
          <div
            className="flex items-center gap-0.5 bg-white/[0.04] rounded-md p-[2px]"
            title={t['workbench.shell.status.modeTitle']}
          >
            <button
              onClick={() => setIsAutoMode(false)}
              aria-pressed={!isAutoMode}
              className={`h-[20px] px-1.5 rounded-[4px] text-[11px] transition-colors cursor-pointer outline-none ${
                !isAutoMode ? 'bg-white/[0.12] text-foreground font-medium' : 'text-fg-secondary hover:text-foreground'
              }`}
            >
              {t['workbench.shell.status.manual']}
            </button>
            <button
              onClick={() => setIsAutoMode(true)}
              aria-pressed={isAutoMode}
              className={`h-[20px] px-1.5 rounded-[4px] text-[11px] transition-colors cursor-pointer outline-none ${
                isAutoMode ? 'bg-white/[0.12] text-foreground font-medium' : 'text-fg-secondary hover:text-foreground'
              }`}
            >
              {t['workbench.shell.status.auto']}
            </button>
          </div>
          <div className="flex items-center gap-[2px] mr-1">
            <button
              onClick={undo}
              disabled={!canUndo}
              title={t['workbench.shell.status.undoTitle']}
              className="w-[26px] h-[22px] grid place-items-center rounded-md text-muted-foreground hover:bg-white/[0.04] hover:text-foreground disabled:opacity-30 disabled:cursor-default cursor-pointer outline-none"
            >
              <Undo2 size={14} />
            </button>
            <button
              onClick={redo}
              disabled={!canRedo}
              title={t['workbench.shell.status.redoTitle']}
              className="w-[26px] h-[22px] grid place-items-center rounded-md text-muted-foreground hover:bg-white/[0.04] hover:text-foreground disabled:opacity-30 disabled:cursor-default cursor-pointer outline-none"
            >
              <Redo2 size={14} />
            </button>
          </div>
          <span>
            {t['workbench.shell.status.shots']} <b className="font-medium text-foreground">{shots.length}</b> ·{' '}
            {t['workbench.shell.status.matches']} <b className="font-medium text-foreground">{matchCount}</b>
          </span>
          <span>
            {saveStatus === 'saving'
              ? t['workbench.shell.status.saving']
              : lastSavedTime
                ? t['workbench.shell.status.savedAt'].replace('{time}', lastSavedTime)
                : t['workbench.shell.status.saved']}
          </span>
        </div>
      </div>

      {pipelineError && (
        <div className="mx-3 mb-1 shrink-0 flex items-center gap-2 px-3 py-1.5 rounded-lg border border-accent-rose/25 bg-accent-rose/10">
          <AlertTriangle size={13} className="text-accent-rose shrink-0" />
          <span className="text-[12px] text-accent-rose flex-1 min-w-0 truncate" title={pipelineError}>
            {pipelineError}
          </span>
          <button
            onClick={() => resetPipeline()}
            className="shrink-0 text-[12px] text-accent-rose hover:underline cursor-pointer outline-none"
          >
            {t['workbench.shell.status.close']}
          </button>
        </div>
      )}

      <div className="flex-1 flex flex-col overflow-hidden px-3 pb-2 pt-2">
        {hydrationStatus !== 'READY' ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted-foreground">
            <Loader2 size={24} className="animate-spin text-accent" />
            <span className="text-[12px] tracking-widest animate-pulse">{t['workbench.shell.status.loading']}</span>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex">
            <div
              className="flex-1 min-w-0 min-h-0 flex flex-col rounded-[14px] overflow-hidden"
              style={{
                background: 'color-mix(in srgb, var(--bg-tertiary) 70%, transparent)',
                backdropFilter: 'blur(18px) saturate(1.4)',
                boxShadow: '0 16px 38px color-mix(in srgb, #000 42%, transparent)',
              }}
            >
              <div className="flex-1 min-h-0 flex overflow-hidden">
                {room === 'asr' ? (
                  <AsrRoom
                    onImportClick={importAndOpenAsr}
                    onReplaceClick={replaceAndOpenAsr}
                  />
                ) : room === 'writer' ? (
                  <WriterRoom
                    onImportClick={importAndOpenAsr}
                    onReplaceClick={replaceAndOpenAsr}
                    onRunStep={() => runStepManual(3)}
                  />
                ) : room === 'script' ? (
                  <BoardRoom
                    onImportClick={importAndOpenAsr}
                    onReplaceClick={replaceAndOpenAsr}
                    onRunStep={() => runStepManual(2)}
                  />
                ) : (
                  <EditRoom
                    onImportClick={importAndOpenAsr}
                    onReplaceClick={replaceAndOpenAsr}
                    onRunStep={() => runStepManual(5)}
                    onRunVoice={() => runStepManual(4)}
                  />
                )}
              </div>
              {/* 属性栏：选中镜头 / 素材后回填属性（对齐原型 #propBar） */}
              <WorkbenchPropBar />
              {/* 公共时间轴：视图模式随页签自动切换（原片 / 成片），不提供手动切换 */}
              <WorkbenchTimeline mode={timelineMode} />
            </div>

            {/* 右侧常驻区：项目素材 + 一级菜单（对齐原型 right-area） */}
            <aside className="shrink-0 min-h-0 flex ml-[7px]" style={{ width: 360 }}>
              <div className="flex flex-col min-h-0 mr-2" style={{ width: 290 }}>
                <div className="h-[38px] shrink-0 flex items-center gap-[7px] px-3">
                  <span className="text-[14px] font-semibold">{paneTitle}</span>
                  <span className="font-mono text-[12px] text-muted-foreground truncate">{paneMeta}</span>
                  <span className="ml-auto shrink-0 text-[12px] text-muted-foreground">{paneRight}</span>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto px-2.5 pt-2 pb-3.5">
                  {railPane === 'proj' && (
                    <>
                      <button
                        onClick={importAndOpenAsr}
                        className="w-full flex items-center gap-2 p-2.5 mb-2 rounded-xl text-left bg-white/[0.06] hover:bg-white/[0.09] transition-colors cursor-pointer outline-none"
                      >
                        <span className="w-[30px] h-[30px] shrink-0 grid place-items-center rounded-lg bg-white/[0.08] text-[15px]">
                          ＋
                        </span>
                        <span className="min-w-0 flex flex-col gap-[2px]">
                          <b className="text-[13px] font-medium">{t['workbench.shell.project.importTitle']}</b>
                          <em className="not-italic text-[11px] text-muted-foreground truncate">
                            {t['workbench.shell.project.importSub']}
                          </em>
                        </span>
                        <span className="ml-auto shrink-0 h-[22px] px-2 grid place-items-center rounded-md bg-white/[0.08] text-[11px] text-muted-foreground">
                          {t['workbench.shell.project.importAction']}
                        </span>
                      </button>

                      <div
                        className="mb-2.5 px-2.5 pb-2.5 rounded-xl"
                        style={{
                          background: 'var(--glass)',
                          boxShadow: '0 8px 22px color-mix(in srgb, #080808 24%, transparent)',
                        }}
                      >
                      <div className="flex items-center justify-between px-0 pt-[9px] pb-1.5 text-[12px] text-muted-foreground">
                        <b className="font-semibold text-foreground">{t['workbench.shell.project.video']}</b>
                        <span className="text-[11px]">
                          {t['workbench.shell.project.count'].replace('{count}', String(videoItems.length))}
                        </span>
                      </div>
                      {videoItems.length === 0 ? (
                        <div className="px-1 py-1 text-[11px] text-fg-subtle">{t['workbench.shell.project.noVideo']}</div>
                      ) : (
                        videoItems.map((item) => {
                          const thumb = getSafeMediaUrl(item.thumbnail || item.coverPath || '');
                          return (
                          <div
                            key={item.id}
                            onClick={() => {
                              setSelectedMediaId(item.id);
                              selectItem(item.id, 'media');
                            }}
                            onDoubleClick={() => selectMedia(item)}
                            className={`flex items-center gap-[7px] h-[30px] px-1 -mx-1 rounded-md cursor-pointer ${
                              (selectedMediaId ?? activePlaySourceId) === item.id
                                ? 'bg-white/[0.08]'
                                : 'hover:bg-white/[0.04]'
                            }`}
                            title={t['workbench.shell.project.videoOpenHint'].replace('{path}', item.filePath)}
                          >
                            <span className="w-11 h-[25px] shrink-0 rounded-[4px] overflow-hidden bg-black/40">
                              {thumb && (
                                <img src={thumb} alt="" draggable={false} className="w-full h-full object-cover" />
                              )}
                            </span>
                            <span className="min-w-0 flex-1 flex flex-col">
                              <b
                                className={`text-[13px] font-normal truncate ${
                                  activePlaySourceId === item.id ? 'text-foreground' : 'text-foreground/90'
                                }`}
                              >
                                {item.fileName || item.name || t['workbench.shell.project.unnamedItem']}
                              </b>
                              <em className="not-italic text-[11px] text-muted-foreground truncate">
                                {typeof item.duration === 'number'
                                  ? t['workbench.shell.project.videoDuration'].replace(
                                      '{seconds}',
                                      String(Math.round(item.duration)),
                                    )
                                  : t['workbench.shell.project.videoFallback']}
                              </em>
                            </span>
                          </div>
                          );
                        })
                      )}
                      </div>

                      <div
                        className="mb-2.5 px-2.5 pb-2.5 rounded-xl"
                        style={{
                          background: 'var(--glass)',
                          boxShadow: '0 8px 22px color-mix(in srgb, #080808 24%, transparent)',
                        }}
                      >
                      <div className="flex items-center justify-between px-0 pt-[9px] pb-1.5 text-[12px] text-muted-foreground">
                        <b className="font-semibold text-foreground">{t['workbench.shell.project.audio']}</b>
                        <span className="text-[11px]">
                          {t['workbench.shell.project.count'].replace('{count}', String(audioItems.length))}
                        </span>
                      </div>
                      {audioItems.length === 0 ? (
                        <div className="px-1 py-1 text-[11px] text-fg-subtle">{t['workbench.shell.project.noAudio']}</div>
                      ) : (
                        audioItems.map((item) => {
                          const thumb = getSafeMediaUrl(item.thumbnail || item.coverPath || '');
                          return (
                          <div
                            key={item.id}
                            onClick={() => {
                              setSelectedMediaId(item.id);
                              selectItem(item.id, 'media');
                            }}
                            onDoubleClick={() => selectMedia(item)}
                            className={`flex items-center gap-[7px] h-[30px] px-1 -mx-1 rounded-md cursor-pointer ${
                              (selectedMediaId ?? activePlaySourceId) === item.id
                                ? 'bg-white/[0.08]'
                                : 'hover:bg-white/[0.04]'
                            }`}
                            title={t['workbench.shell.project.audioOpenHint'].replace('{path}', item.filePath)}
                          >
                            <span className="w-11 h-[25px] shrink-0 rounded-[4px] overflow-hidden bg-black/40">
                              {thumb && (
                                <img src={thumb} alt="" draggable={false} className="w-full h-full object-cover" />
                              )}
                            </span>
                            <b
                              className={`text-[13px] font-normal truncate flex-1 ${
                                activePlaySourceId === item.id ? 'text-foreground' : 'text-foreground/90'
                              }`}
                            >
                              {item.fileName || item.name || t['workbench.shell.project.unnamedItem']}
                            </b>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                selectMedia(item);
                                usePlayerStore.getState().play();
                              }}
                              title={t['workbench.shell.project.previewAudio']}
                              className="shrink-0 w-[22px] h-[22px] grid place-items-center rounded-[4px] text-fg-secondary hover:bg-white/[0.08] hover:text-foreground cursor-pointer outline-none"
                            >
                              <Play size={12} />
                            </button>
                          </div>
                          );
                        })
                      )}
                      </div>
                    </>
                  )}

                  {railPane !== 'proj' && (
                    <WorkbenchSidePanes pane={railPane} onOpenRoom={openRoom} onRunStep={runStepManual} />
                  )}
                </div>
              </div>

              <div className="w-[62px] shrink-0 flex flex-col items-center gap-[3px] pt-[6px] pb-[10px]">
                {[
                  { key: 'proj' as const, labelKey: 'workbench.shell.pane.project', Icon: FolderOpen, titleKey: 'workbench.shell.nav.projectTitle' },
                  { key: 'lib' as const, labelKey: 'workbench.shell.pane.lib', Icon: Film, titleKey: 'workbench.shell.nav.libTitle' },
                  { key: 'watch' as const, labelKey: 'workbench.shell.pane.watch', Icon: Eye, titleKey: 'workbench.shell.nav.watchTitle' },
                  { key: 'write' as const, labelKey: 'workbench.shell.pane.write', Icon: PenLine, titleKey: 'workbench.shell.nav.writeTitle' },
                  { key: 'voice' as const, labelKey: 'workbench.shell.pane.voice', Icon: Mic, titleKey: 'workbench.shell.nav.voiceTitle' },
                  { key: 'export' as const, labelKey: 'workbench.shell.pane.export', Icon: Clapperboard, titleKey: 'workbench.shell.nav.exportTitle' },
                ].map(({ key, labelKey, Icon, titleKey }) => (
                  <button
                    key={key}
                    onClick={() => setRailPane(key)}
                    title={t[titleKey]}
                    aria-pressed={railPane === key}
                    className={`relative w-12 h-12 flex flex-col items-center justify-center gap-1 rounded-[10px] text-[11px] leading-none transition-colors cursor-pointer outline-none ${
                      railPane === key
                        ? 'bg-white/[0.08] text-foreground'
                        : 'text-muted-foreground hover:bg-white/[0.04] hover:text-foreground'
                    }`}
                  >
                    {railPane === key && (
                      <span className="absolute -left-[7px] top-3 bottom-3 w-[2px] rounded bg-foreground" />
                    )}
                    <Icon size={17} />
                    {t[labelKey]}
                  </button>
                ))}
              </div>
            </aside>
          </div>
        )}
      </div>

      <OneClickWizard
        open={wizardOpen}
        projectName={projectName}
        mediaItems={mediaItems}
        onImport={importAndOpenAsr}
        onClose={() => setWizardOpen(false)}
        onStart={handleWizardStart}
      />
    </div>
  );
};

export default WorkbenchShell;
