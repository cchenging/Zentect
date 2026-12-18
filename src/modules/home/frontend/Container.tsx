// Home 模块 — Container 组件（持有状态/Hooks，传 Props 给 View）
import React, { useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { HomeView } from './View';
import type { TemplateImport, StagedMedia } from './View';
import { MAX_STAGED_VIDEOS } from './View';
import { useProjectManager } from './hooks/useProjectManager';
import type { ProjectRecord } from '../types';
import { API } from '@renderer/api';
import { FrontendLogger } from '@renderer/utils/logger';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { useEditorStore } from '@renderer/store/useStore';
import type { ModelOption } from './components/ModelMenu';

/** 主进程未热更新时只提示一次，避免每个文件都弹 */
let staleMainWarned = false;
const describeIpcError = (e: any): string => {
  const msg = e?.message || '';
  if (/No handler registered/i.test(msg)) {
    if (!staleMainWarned) {
      staleMainWarned = true;
      return '主进程未更新：请完全退出应用后重新启动（仅刷新页面无效）';
    }
    return '主进程未更新，请重启应用';
  }
  return msg || '操作失败';
};

export const HomeContainer: React.FC = () => {
  const navigate = useNavigate();

  const {
    filteredProjects, loading, searchText, setSearchText,
    createProject, deleteProject, renameProject, duplicateProject, refresh: refreshProjects
  } = useProjectManager();

  const [renameVisible, setRenameVisible] = useState(false);
  const [currentEditProj, setCurrentEditProj] = useState<ProjectRecord | null>(null);
  const [deleteVisible, setDeleteVisible] = useState(false);
  const [currentDeleteProj, setCurrentDeleteProj] = useState<{ id: string; name: string } | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  /** 首页参数行：带入一键成片向导的初值（不新增流程，只预选） */
  const [oneClickRecipe, setOneClickRecipe] = useState<'talk' | 'mix' | 'story'>('story');
  const [oneClickDuration, setOneClickDuration] = useState('3 分钟');
  const [oneClickRatio, setOneClickRatio] = useState('9:16');
  const [oneClickVoice, setOneClickVoice] = useState('晓晓 · 活泼女声');
  const [oneClickSubtitle, setOneClickSubtitle] = useState(true);
  /** 导入视频中：禁用入口，避免重复建项目 */
  const [importing, setImporting] = useState(false);
  /** 输入框里暂存的视频路径：有内容才允许右下角新建 */
  const [stagedFiles, setStagedFiles] = useState<StagedMedia[]>([]);
  /** 输入框文本：与拖拽视频互不干扰，二者任一存在即可创建 */
  const [composerText, setComposerText] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [bindShowVisible, setBindShowVisible] = useState(false);
  const [currentBindShowProj, setCurrentBindShowProj] = useState<ProjectRecord | null>(null);

  // 首页挂载不再强制改窗口尺寸/居中：点击「首页」只切路由，尊重用户当前窗口位置与大小

  const particleStyle = useEditorStore((s) => s.particleStyle);
  const particleIntensity = useEditorStore((s) => s.particleIntensity);
  const setParticleStyle = useEditorStore((s) => s.setParticleStyle);
  const setParticleIntensity = useEditorStore((s) => s.setParticleIntensity);
  /** 输入框粒子场景：auto 跟随默认的蒲公英 */
  const effectId = particleStyle === 'auto' ? 'dandelion' : particleStyle;
  /** 模型胶囊：可绑定模型 + 当前绑定（taskType → modelName） */
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [modelBindings, setModelBindings] = useState<Record<string, string>>({});

  // 读取云模型与管线绑定（与设置页 AITab 同源：apiProfile / profileBinding）
  useEffect(() => {
    (async () => {
      try {
        const rawP = await (window as any).api?.apiProfile?.getAll();
        const profiles = (rawP as any)?.data ?? rawP;
        if (Array.isArray(profiles)) {
          const opts = profiles
            .filter((p: any) => (p.enabled ?? 1) !== 0)
            .flatMap((p: any) =>
              (Array.isArray(p.models) ? p.models : [])
                .map((m: any) => (typeof m === 'string' ? { name: m, checked: true } : m))
                .filter((m: any) => m?.checked && m?.name)
                .map((m: any) => ({
                  modelName: m.name,
                  profileId: p.id,
                  profileName: p.alias || p.name || p.provider || '',
                })),
            );
          setModelOptions(opts);
        }
      } catch { /* 读取失败时保持空列表，弹层内提示去设置里配置 */ }
      try {
        const rawB = await (window as any).api?.profileBinding?.getAll();
        const arr = (rawB as any)?.data ?? rawB;
        if (Array.isArray(arr)) {
          const map: Record<string, string> = {};
          arr.forEach((b: any) => {
            if (b?.taskType && b?.modelName) map[b.taskType] = b.modelName;
          });
          setModelBindings(map);
        }
      } catch { /* 同上 */ }
    })();
  }, []);

  const handleModelChange = useCallback(
    async (taskType: string, modelName: string, profileId: string | null) => {
      try {
        await (window as any).api?.profileBinding?.upsert(taskType, profileId, modelName);
        setModelBindings((prev) => {
          const next = { ...prev };
          if (modelName) next[taskType] = modelName;
          else delete next[taskType];
          return next;
        });
        AppNotifier.success(modelName ? '模型已切换' : '已恢复跟随设置');
      } catch (e: any) {
        AppNotifier.error(e?.message || '模型绑定保存失败');
      }
    },
    [],
  );

  /** 为暂存视频抽 1 帧封面（串行，避免多个 ffmpeg 同时解码抢占 CPU） */
  const hydrateCovers = useCallback(async (paths: string[]) => {
    const covers: Record<string, string> = {};
    for (const p of paths.slice(0, MAX_STAGED_VIDEOS)) {
      try {
        const cover = await API.media.thumbnail(p);
        if (cover) covers[p] = cover;
      } catch (e: any) {
        // 封面失败不影响暂存；主进程未更新时提示一次并停止
        if (/No handler registered/i.test(e?.message || '')) {
          AppNotifier.error(describeIpcError(e));
          break;
        }
      }
    }
    if (Object.keys(covers).length > 0) {
      setStagedFiles((prev) => prev.map((it) => (covers[it.path] ? { ...it, cover: covers[it.path] } : it)));
    }
  }, []);

  /** 暂存视频路径：选择、拖拽、文件夹扫描共用；超过上限截断 */
  const handleStagePaths = useCallback((paths: string[]) => {
    if (!paths || paths.length === 0) return;
    const room = MAX_STAGED_VIDEOS - stagedFiles.length;
    if (room <= 0) {
      AppNotifier.info(`一次最多 ${MAX_STAGED_VIDEOS} 个视频`);
      return;
    }
    const fresh = paths.filter((p) => !stagedFiles.some((it) => it.path === p));
    const accepted = fresh.slice(0, room);
    if (fresh.length > accepted.length) {
      AppNotifier.info(`一次最多 ${MAX_STAGED_VIDEOS} 个视频，已保留前 ${accepted.length} 个`);
    }
    if (accepted.length === 0) return;
    setStagedFiles((prev) => {
      const merged = [...prev];
      accepted.forEach((p) => {
        if (!merged.some((it) => it.path === p)) merged.push({ path: p });
      });
      return merged;
    });
    void hydrateCovers(accepted);
  }, [stagedFiles, hydrateCovers]);

  /** 输入框里暂存视频：只选文件，不建项目 */
  const handleStagePick = useCallback(async (mode: 'file' | 'folder') => {
    if (importing) return;
    try {
      const paths = mode === 'folder'
        ? await API.system.openMediaFolder()
        : await API.system.openMediaDialog();
      if (!paths || paths.length === 0) return;
      handleStagePaths(paths);
    } catch (e: any) {
      AppNotifier.error(describeIpcError(e));
    }
  }, [importing, handleStagePaths]);

  const handleRemoveStaged = useCallback((filePath: string) => {
    setStagedFiles((prev) => prev.filter((it) => it.path !== filePath));
  }, []);

  /** 右下角新建：必须已有暂存视频，否则不创建 */
  const handleCreateProject = useCallback(async () => {
    if (stagedFiles.length === 0 && composerText.trim().length === 0) return;
    const traceId = FrontendLogger.generateTraceId();
    FrontendLogger.info('HomeManager', 'Create project with staged media', traceId, { count: stagedFiles.length });
    setImporting(true);
    try {
      AppNotifier.info(`正在导入 ${stagedFiles.length} 个视频，请稍候…`);
      const newId = await createProject('video');
      // justCreated：告诉编辑器这次是「新建」而非「回看」，只有新建才自动弹一键成片向导
      if (newId) {
        if (stagedFiles.length > 0) {
          await API.media.import(newId, stagedFiles.map((it) => it.path));
        }
        setStagedFiles([]);
        setComposerText('');
        navigate(`/editor/${newId}`, {
          state: {
            justCreated: true,
            oneClick: {
              recipe: oneClickRecipe,
              duration: oneClickDuration,
              ratio: oneClickRatio,
              voice: oneClickVoice,
              subtitle: oneClickSubtitle,
              /** 输入框创作描述 → 步骤3 文案提示词 */
              brief: composerText.trim() || undefined,
            },
          },
        });
      }
    } catch (error: any) {
      FrontendLogger.error('HomeManager', 'Failed to create project', traceId, error.message);
      AppNotifier.error(error?.message || '视频导入失败');
    } finally {
      setImporting(false);
    }
  }, [stagedFiles, composerText, createProject, navigate, oneClickRecipe, oneClickDuration, oneClickRatio, oneClickVoice, oneClickSubtitle]);

  /**
   * 场景卡 / hero 的 +：先选视频（或文件夹），再建项目并导入，最后带着模板进向导。
   * 上传即开工，不再是「新建项目」快捷入口。
   */
  const handleTemplateImport = useCallback(async ({ mode, preset }: TemplateImport) => {
    if (importing) return;
    setImporting(true);
    try {
      const paths = mode === 'folder'
        ? await API.system.openMediaFolder()
        : await API.system.openMediaDialog();
      if (!paths || paths.length === 0) return;
      const picked = paths.slice(0, MAX_STAGED_VIDEOS);
      if (paths.length > picked.length) {
        AppNotifier.info(`一次最多导入 ${MAX_STAGED_VIDEOS} 个视频，已截取前 ${picked.length} 个`);
      }
      AppNotifier.info(`正在导入 ${picked.length} 个视频，请稍候…`);
      const newId = await createProject('video');
      if (!newId) return;
      await API.media.import(newId, picked);
      navigate(`/editor/${newId}`, {
        state: { justCreated: true, oneClick: { ...preset, brief: composerText.trim() || undefined } },
      });
    } catch (e: any) {
      AppNotifier.error(describeIpcError(e));
    } finally {
      setImporting(false);
    }
  }, [importing, createProject, navigate, composerText]);

  const handleProjectClick = useCallback((id: string, _type?: string) => {
    navigate(`/editor/${id}`);
  }, [navigate]);

  const handleRenameConfirm = useCallback(async (id: string, newName: string) => {
    await renameProject(id, newName);
    setRenameVisible(false);
  }, [renameProject]);

  const handleDeleteConfirm = useCallback((id: string) => {
    deleteProject(id);
    setDeleteVisible(false);
  }, [deleteProject]);

  const handleRenameClick = useCallback((proj: ProjectRecord) => {
    setCurrentEditProj(proj);
    setRenameVisible(true);
  }, []);

  const handleDeleteClick = useCallback((id: string, name: string) => {
    setCurrentDeleteProj({ id, name });
    setDeleteVisible(true);
  }, []);

  /** 🎬 P3-3 打开关联剧集对话框 */
  const handleBindShowClick = useCallback((proj: ProjectRecord) => {
    setCurrentBindShowProj(proj);
    setBindShowVisible(true);
  }, []);

  /** 🎬 P3-3 关联/解绑后刷新列表 */
  const handleBindShowBound = useCallback(() => {
    refreshProjects();
  }, [refreshProjects]);

  const toggleSearch = () => {
    setSearchOpen(prev => !prev);
    if (searchOpen) setSearchText('');
  };

  const formatDate = (dateStr: string) => {
    if (!dateStr) return '';
    const d = new Date(dateStr);
    const now = new Date();
    const diffMs = now.getTime() - d.getTime();
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    if (diffDays === 0) return '今天';
    if (diffDays === 1) return '昨天';
    if (diffDays < 7) return `${diffDays} 天前`;
    if (diffDays < 30) return `${Math.floor(diffDays / 7)} 周前`;
    return `${Math.floor(diffDays / 30)} 个月前`;
  };

  return (
    <HomeView
      loading={loading}
      particleIntensity={particleIntensity}
      effectId={effectId}
      onEffectChange={setParticleStyle}
      onEffectIntensityChange={setParticleIntensity}
      modelOptions={modelOptions}
      modelBindings={modelBindings}
      onModelChange={handleModelChange}
      filteredProjects={filteredProjects}
      searchText={searchText}
      onSearchChange={setSearchText}
      onCreateProject={handleCreateProject}
      onProjectClick={handleProjectClick}
      onRenameClick={handleRenameClick}
      onDuplicateProject={duplicateProject}
      onDeleteClick={handleDeleteClick}
      renameVisible={renameVisible}
      currentEditProj={currentEditProj}
      onRenameClose={() => setRenameVisible(false)}
      onRenameConfirm={handleRenameConfirm}
      deleteVisible={deleteVisible}
      currentDeleteProj={currentDeleteProj}
      onDeleteClose={() => setDeleteVisible(false)}
      onDeleteConfirm={handleDeleteConfirm}
      viewMode={viewMode}
      onViewModeChange={setViewMode}
      searchOpen={searchOpen}
      onToggleSearch={toggleSearch}
      formatDate={formatDate}
      bindShowVisible={bindShowVisible}
      currentBindShowProj={currentBindShowProj}
      onBindShowClick={handleBindShowClick}
      onBindShowClose={() => setBindShowVisible(false)}
      onBindShowBound={handleBindShowBound}
      onNavigate={(path) => navigate(path)}
      oneClickRecipe={oneClickRecipe}
      oneClickDuration={oneClickDuration}
      oneClickRatio={oneClickRatio}
      oneClickVoice={oneClickVoice}
      oneClickSubtitle={oneClickSubtitle}
      onRecipeChange={setOneClickRecipe}
      onDurationChange={setOneClickDuration}
      onRatioChange={setOneClickRatio}
      onVoiceChange={setOneClickVoice}
      onSubtitleChange={setOneClickSubtitle}
      importing={importing}
      stagedFiles={stagedFiles}
      onRemoveStaged={handleRemoveStaged}
      onImportFiles={() => handleStagePick('file')}
      onImportFolder={() => handleStagePick('folder')}
      onDropPaths={handleStagePaths}
      composerText={composerText}
      onComposerTextChange={setComposerText}
      onTemplateImport={handleTemplateImport}
    />
  );
};
