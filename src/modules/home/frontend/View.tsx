// Home 模块 — 纯 View 组件（不访问 Store / API / Hooks）
import React, { useState } from 'react';
import {
  Play, Search, LayoutGrid, List, FolderOpen, ArrowUp, Plus,
  Clock, Film, Mic, Scissors, Crop, Smartphone, Monitor, Square, Type, Ban,
} from 'lucide-react';
import type { ProjectRecord } from '../types';
import { ProjectCard } from './components/ProjectCard';
import { RenameModal } from './components/RenameModal';
import { DeleteModal } from './components/DeleteModal';
import { BindShowModal } from './components/BindShowModal';
import { ParamMenu } from './components/ParamMenu';
import { ModelMenu } from './components/ModelMenu';
import type { ModelOption } from './components/ModelMenu';
import { EffectMenu } from './components/EffectMenu';
import { ImportMenu } from './components/ImportMenu';
import { ComposerInput } from './components/ComposerInput';
import { ComposerParticles } from './components/ComposerParticles';
import type { ComposerParticleScene } from './components/ComposerParticles';

/** 输入框里暂存的视频（cover 为抽帧封面 data URL） */
export interface StagedMedia {
  path: string;
  cover?: string;
}

/** 一次最多导入的视频数，防止导入过多拖垮抽帧/导入 */
export const MAX_STAGED_VIDEOS = 5;

/** 场景卡：模板 + 导入方式，点击直接选视频开工 */
export interface TemplateImport {
  mode: 'file' | 'folder';
  preset: {
    recipe: 'talk' | 'mix' | 'story';
    duration: string;
    ratio: string;
    voice: string;
    subtitle: boolean;
  };
}

export interface HomeViewProps {
  loading: boolean;
  filteredProjects: ProjectRecord[];
  searchText: string;
  onSearchChange: (text: string) => void;
  onCreateProject: () => void;
  onProjectClick: (id: string, type?: string) => void;
  onRenameClick: (proj: ProjectRecord) => void;
  onDuplicateProject: (id: string) => void;
  onDeleteClick: (id: string, name: string) => void;
  renameVisible: boolean;
  currentEditProj: ProjectRecord | null;
  onRenameClose: () => void;
  onRenameConfirm: (id: string, newName: string) => Promise<void> | void;
  deleteVisible: boolean;
  currentDeleteProj: { id: string; name: string } | null;
  onDeleteClose: () => void;
  onDeleteConfirm: (id: string) => void;
  viewMode: 'grid' | 'list';
  onViewModeChange: (mode: 'grid' | 'list') => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  formatDate: (dateStr: string) => string;
  /** 🎬 P3-3 关联剧集 */
  bindShowVisible: boolean;
  currentBindShowProj: ProjectRecord | null;
  onBindShowClick: (proj: ProjectRecord) => void;
  onBindShowClose: () => void;
  onBindShowBound: () => void;
  /** 输入框粒子强度倍数：0.6 弱 / 1 中 / 1.5 强 */
  particleIntensity?: number;
  /** 页面级导航（快捷入口使用），由 Container 注入 navigate */
  onNavigate?: (path: string) => void;
  /** 参数行：带入一键成片向导的初值 */
  oneClickRecipe?: 'talk' | 'mix' | 'story';
  oneClickDuration?: string;
  onRecipeChange?: (key: 'talk' | 'mix' | 'story') => void;
  onDurationChange?: (duration: string) => void;
  oneClickRatio?: string;
  oneClickVoice?: string;
  oneClickSubtitle?: boolean;
  onRatioChange?: (ratio: string) => void;
  onVoiceChange?: (voice: string) => void;
  onSubtitleChange?: (on: boolean) => void;
  /** 导入：先把视频暂存到输入框，右下角新建时才真正建项目 */
  importing?: boolean;
  stagedFiles?: StagedMedia[];
  onRemoveStaged?: (filePath: string) => void;
  onImportFiles?: () => void;
  onImportFolder?: () => void;
  /** 拖拽视频到输入框 */
  onDropPaths?: (paths: string[]) => void;
  /** 输入框文本（用于创作描述） */
  composerText?: string;
  onComposerTextChange?: (value: string) => void;
  /** 场景卡：模板 + 直接上传 */
  onTemplateImport?: (tpl: TemplateImport) => void;
  /** 模型胶囊：可绑定的云模型 + 当前绑定（taskType → modelName） */
  modelOptions?: ModelOption[];
  modelBindings?: Record<string, string>;
  onModelChange?: (taskType: string, modelName: string, profileId: string | null) => void;
  /** 输入框右上角：粒子效果 */
  effectId?: string;
  onEffectChange?: (presetId: string) => void;
  onEffectIntensityChange?: (value: number) => void;
}

/** 解说类型：与 OneClickWizard 的 RECIPES 一一对应 */
const RECIPE_OPTIONS = [
  { key: 'story', label: '影视解说', icon: Film },
  { key: 'talk', label: '口播解说', icon: Mic },
  { key: 'mix', label: '混剪卡点', icon: Scissors },
] as const;

const DURATION_OPTIONS = [
  { key: '1 分钟', label: '1 分钟', icon: Clock },
  { key: '3 分钟', label: '3 分钟', icon: Clock },
  { key: '5 分钟', label: '5 分钟', icon: Clock },
] as const;

/** 比例 / 音色 / 字幕：与 OneClickWizard 的初值一一对应 */
const RATIO_OPTIONS = [
  { key: '9:16', label: '9:16', icon: Smartphone },
  { key: '16:9', label: '16:9', icon: Monitor },
  { key: '1:1', label: '1:1', icon: Square },
] as const;

/** 真实 Edge 音色：与步骤4 音色 id 一一对应（晓晓/云希/云扬），首页选择直接写入步骤4 */
const VOICE_OPTIONS = [
  { key: '晓晓 · 活泼女声', label: '晓晓', icon: Mic },
  { key: '云希 · 温柔男声', label: '云希', icon: Mic },
  { key: '云扬 · 沉稳男声', label: '云扬', icon: Mic },
] as const;

const SUBTITLE_OPTIONS = [
  { key: 'on', label: '自动烧录', icon: Type },
  { key: 'off', label: '关闭', icon: Ban },
] as const;

/** 快捷入口：全部指向已有路由，不新增业务；封面与原型同风格 */
/**
 * 场景卡 = 模板快捷方式：点击先选视频，再用该模板建项目并导入。
 * 四个模板对应一键成片现有配方，不新增业务。
 */
const HOME_TEMPLATES: Array<{
  key: string;
  title: string;
  desc: string;
  badge?: string;
  img: string;
  mode: 'file' | 'folder';
  preset: TemplateImport['preset'];
}> = [
  {
    key: 'short',
    title: '短剧工作室',
    desc: '整集识别，按集出片',
    badge: '推荐',
    img: 'https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image?prompt=cinematic%20still%20of%20a%20tense%20confrontation%20between%20two%20people%20in%20a%20modern%20apartment%2C%20shallow%20depth%20of%20field%2C%20moody%20lighting%2C%20no%20text&image_size=landscape_4_3',
    mode: 'file',
    preset: { recipe: 'story', duration: '3 分钟', ratio: '9:16', voice: '晓晓 · 活泼女声', subtitle: true },
  },
  {
    key: 'movie',
    title: '电影解说',
    desc: '长片压成 3 分钟',
    img: 'https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image?prompt=cinematic%20wide%20shot%20of%20a%20lone%20figure%20on%20an%20empty%20city%20street%20at%20dusk%2C%20anamorphic%20lens%2C%20film%20grain%2C%20no%20text&image_size=landscape_4_3',
    mode: 'file',
    preset: { recipe: 'story', duration: '3 分钟', ratio: '16:9', voice: '云扬 · 沉稳男声', subtitle: true },
  },
  {
    key: 'batch',
    title: '批量剧集',
    desc: '一季连着做，排队跑',
    img: 'https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image?prompt=film%20reels%20and%20a%20clapperboard%20stacked%20on%20a%20dark%20wooden%20table%2C%20moody%20studio%20light%2C%20shallow%20depth%20of%20field%2C%20no%20text&image_size=landscape_4_3',
    mode: 'folder',
    preset: { recipe: 'story', duration: '5 分钟', ratio: '9:16', voice: '云希 · 温柔男声', subtitle: true },
  },
  {
    key: 'mix',
    title: '原声混剪',
    desc: '留台词和音效，不配音',
    img: 'https://trae-api-cn.mchost.guru/api/ide/v1/text_to_image?prompt=close%20up%20of%20an%20audio%20waveform%20on%20a%20mixing%20console%20in%20a%20dark%20studio%2C%20glowing%20faders%2C%20no%20text&image_size=landscape_4_3',
    mode: 'file',
    preset: { recipe: 'mix', duration: '1 分钟', ratio: '16:9', voice: '云希 · 温柔男声', subtitle: true },
  },
];

export const HomeView: React.FC<HomeViewProps> = ({
  loading,
  filteredProjects, searchText, onSearchChange,
  onCreateProject,
  onProjectClick, onRenameClick, onDuplicateProject, onDeleteClick,
  renameVisible, currentEditProj, onRenameClose, onRenameConfirm,
  deleteVisible, currentDeleteProj, onDeleteClose, onDeleteConfirm,
  viewMode, onViewModeChange, searchOpen, onToggleSearch, formatDate,
  bindShowVisible, currentBindShowProj, onBindShowClick, onBindShowClose, onBindShowBound,
  particleIntensity = 1, onNavigate,
  oneClickRecipe = 'story', oneClickDuration = '3 分钟', onRecipeChange, onDurationChange,
  oneClickRatio = '9:16', oneClickVoice = '晓晓 · 活泼女声', oneClickSubtitle = true,
  onRatioChange, onVoiceChange, onSubtitleChange,
  importing = false, stagedFiles = [], onRemoveStaged, onImportFiles, onImportFolder, onDropPaths,
  composerText = '', onComposerTextChange, onTemplateImport,
  modelOptions = [], modelBindings = {}, onModelChange,
  effectId, onEffectChange, onEffectIntensityChange,
}) => {
  const [composerFocused, setComposerFocused] = useState(false);
  /** 设置里的粒子 id → 参考页场景 id（auto 已在 Container 归一到 dandelion） */
  const particleScene: ComposerParticleScene = (
    ['dandelion', 'stardust', 'dust', 'snow', 'firefly', 'none'].includes(effectId || '')
      ? effectId
      : 'dandelion'
  ) as ComposerParticleScene;
  const recipeLabel = RECIPE_OPTIONS.find((o) => o.key === oneClickRecipe)?.label || '影视解说';
  // 触发项只显示音色短名（原型：音色 晓晓），完整名留在弹层 title 里
  const voiceLabel = oneClickVoice.split(' · ')[0];
  /** 粒子隐藏条件：输入框聚焦（出现输入光标）或已导入/正在导入素材 */
  const particlesHidden = composerFocused || importing || stagedFiles.length > 0;

  return (
    <div className="flex flex-col h-full w-full bg-bg-primary text-foreground overflow-hidden relative [-webkit-app-region:no-drag]">
      {/* 页面内边距对齐原型 .content：上 16 / 左右 24 / 下 40 */}
      <div className="flex-1 overflow-y-auto px-6 pt-4 pb-10">

          {/* 标题：居中，量取自原型 hp-top（max 1040 居中 + 30px 间距） */}
          <div className="mx-auto w-full max-w-[1040px] text-center mb-[30px]">
            <h1 className="text-[22px] font-semibold tracking-tight leading-snug">你好，准备点亮你的星辰大海了吗？</h1>
          </div>

          {/* 输入框：玻璃面板，只承载输入与参数，点击不触发新建 */}
          <div
            className="relative mx-auto w-full max-w-[1040px] p-4 rounded-[20px] bg-bg-tertiary/60 backdrop-blur-3xl shadow-lg shadow-black/5 [-webkit-app-region:no-drag]"
            onFocus={(e) => { if ((e.target as HTMLElement).tagName === 'TEXTAREA') setComposerFocused(true); }}
            onBlur={(e) => { if ((e.target as HTMLElement).tagName === 'TEXTAREA') setComposerFocused(false); }}
          >
            {/* 粒子只在输入框内部：圆角裁切 + 边缘渐隐；聚焦或已导入素材时隐藏并暂停，空闲时显示 */}
            <div
              aria-hidden
              className={`pointer-events-none absolute inset-0 z-0 rounded-[20px] overflow-hidden transition-opacity duration-200 ${particlesHidden ? 'opacity-0' : 'opacity-90'}`}
              style={{
                maskImage: 'radial-gradient(75% 95% at 50% 45%, #000 25%, transparent 88%)',
                WebkitMaskImage: 'radial-gradient(75% 95% at 50% 45%, #000 25%, transparent 88%)',
              }}
            >
              <ComposerParticles
                scene={particleScene}
                level={particleIntensity}
                paused={particlesHidden}
                className="w-full h-full"
              />
            </div>

            {/* 粒子效果入口：右上角，低透明度，悬停才明显 */}
            <EffectMenu
              current={effectId || 'none'}
              intensity={particleIntensity}
              onChange={(id) => onEffectChange?.(id)}
              onIntensityChange={(v) => onEffectIntensityChange?.(v)}
            />

            {/* 输入区：左侧封面/导入瓦片 + 右侧文本输入区（参考截图布局） */}
            <div className="relative z-[1] flex items-start gap-2.5">
              <div className="flex flex-wrap items-start gap-1.5 max-w-[360px]">
                {stagedFiles.map((item) => (
                  <div
                    key={item.path}
                    title={item.path}
                    className="group/tile relative w-16 h-[80px] shrink-0 rounded-md overflow-hidden bg-muted"
                  >
                    {item.cover ? (
                      <img src={item.cover} alt="" className="w-full h-full object-cover" />
                    ) : (
                      <span className="w-full h-full grid place-items-center">
                        <Film size={20} className="text-muted-foreground" />
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label="移除"
                      onClick={() => onRemoveStaged?.(item.path)}
                      className="absolute top-1 right-1 grid place-items-center w-4 h-4 rounded-full bg-black/70 text-white text-[11px] leading-none hover:bg-red-500 transition-colors cursor-pointer outline-none"
                    >
                      ×
                    </button>
                  </div>
                ))}
                {stagedFiles.length < MAX_STAGED_VIDEOS && (
                  <button
                    type="button"
                    aria-label="选择视频"
                    title="选择视频文件"
                    disabled={importing}
                    onClick={() => onImportFiles?.()}
                    className="rotate-[-8deg] shrink-0 grid place-items-center w-16 h-[80px] rounded-md bg-bg-tertiary text-muted-foreground hover:bg-muted hover:text-foreground hover:rotate-0 disabled:opacity-40 disabled:cursor-not-allowed transition-all duration-200 cursor-pointer outline-none"
                  >
                    <Plus size={26} />
                  </button>
                )}
              </div>
              <ComposerInput
                value={composerText}
                onChange={(v) => onComposerTextChange?.(v)}
                disabled={importing}
                onDropPaths={(paths) => onDropPaths?.(paths)}
              />
            </div>

            {/* 参数行：最左上传入口（视频/文件夹），中间参数项，右侧新建 */}
            <div className="relative z-[1] flex flex-wrap items-center gap-0.5 pt-1.5">
              <ImportMenu
                disabled={importing}
                onPickFiles={() => onImportFiles?.()}
                onPickFolder={() => onImportFolder?.()}
              />
              <span className="w-px h-3 bg-border/70 mx-1" />
              <ParamMenu
                title="解说类型"
                icon={Film}
                value={recipeLabel}
                options={RECIPE_OPTIONS.map((o) => ({ key: o.key, label: o.label, icon: o.icon }))}
                onChange={(key) => onRecipeChange?.(key as 'talk' | 'mix' | 'story')}
              />
              <ParamMenu
                title="时长"
                icon={Clock}
                value={oneClickDuration}
                options={DURATION_OPTIONS.map((o) => ({ key: o.key, label: o.label, icon: o.icon }))}
                onChange={(key) => onDurationChange?.(key)}
              />
              <ModelMenu
                options={modelOptions}
                bindings={modelBindings}
                onChange={(taskType, modelName, profileId) => onModelChange?.(taskType, modelName, profileId)}
                onManage={() => onNavigate?.('/settings?tab=ai')}
              />

              <span className="w-px h-3 bg-border/70 mx-1" />

              <ParamMenu
                title="比例"
                icon={Crop}
                value={oneClickRatio}
                options={RATIO_OPTIONS.map((o) => ({ key: o.key, label: o.label, icon: o.icon }))}
                onChange={(ratio) => onRatioChange?.(ratio)}
              />
              <ParamMenu
                title="音色"
                icon={Mic}
                value={voiceLabel}
                options={VOICE_OPTIONS.map((o) => ({ key: o.key, label: o.label, icon: o.icon }))}
                onChange={(voice) => onVoiceChange?.(voice)}
              />
              <ParamMenu
                title="字幕"
                icon={Type}
                value={oneClickSubtitle ? '自动烧录' : '关闭'}
                options={SUBTITLE_OPTIONS.map((o) => ({ key: o.key, label: o.label, icon: o.icon }))}
                onChange={(key) => onSubtitleChange?.(key === 'on')}
              />

              <span className="w-px h-3 bg-border/70 mx-1" />
              <span className="flex-1" />

              <button
                type="button"
                title={
                  stagedFiles.length > 0 || composerText.trim()
                    ? '开始创作（Enter）'
                    : '请输入文本或添加视频'
                }
                aria-label="新建项目"
                disabled={importing || (stagedFiles.length === 0 && composerText.trim().length === 0)}
                onClick={onCreateProject}
                className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-primary text-primary-foreground shadow-md shadow-black/20 hover:brightness-110 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:brightness-100 transition-all cursor-pointer outline-none shrink-0"
              >
                <ArrowUp size={16} />
              </button>
            </div>
          </div>

          {/* 快捷入口：四张图片封面卡（真实落点，不新增业务） */}
          <div className="grid grid-cols-4 gap-4 mt-4">
            {HOME_TEMPLATES.map(({ key, title, desc, badge, img, mode, preset }) => (
              <button
                key={key}
                disabled={importing}
                title={`${title} · 选择视频后套用该模板`}
                onClick={() => onTemplateImport?.({ mode, preset })}
                className="group relative h-[112px] p-0 overflow-hidden rounded-xl text-left bg-bg-tertiary hover:-translate-y-0.5 hover:shadow-lg transition-all duration-200 cursor-pointer outline-none disabled:opacity-50 disabled:cursor-not-allowed [-webkit-app-region:no-drag]"
              >
                <img
                  src={img}
                  alt=""
                  loading="lazy"
                  className="absolute inset-0 w-full h-full object-cover opacity-90 transition-transform duration-300 group-hover:scale-[1.04]"
                />
                <span className="absolute inset-0 bg-gradient-to-b from-black/10 via-transparent to-black/80 pointer-events-none" />
                {badge && (
                  <span className="absolute right-2 top-2 h-4 px-2 inline-flex items-center rounded-full border border-white/20 bg-black/55 backdrop-blur-md text-[10px] leading-none text-white">
                    {badge}
                  </span>
                )}
                <span className="absolute left-3 right-3 bottom-2.5">
                  <b className="block text-[13px] font-semibold leading-tight text-white">{title}</b>
                  <small className="block mt-0.5 text-[10.5px] leading-snug text-white/75 truncate">{desc}</small>
                </span>
              </button>
            ))}
          </div>

          {/* 项目列表区 */}
          <div className="mt-6">
            <div className="flex items-center justify-between mb-3 gap-3">
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[13px] font-semibold">我的项目</span>
                <span className="text-[11px] text-muted-foreground font-normal">({filteredProjects.length})</span>
              </div>
              <div className="flex items-center gap-2.5 flex-1 justify-end">
                <div className="flex items-center gap-2">
                  <button
                    onClick={onToggleSearch}
                    className="w-[34px] h-[34px] rounded-[10px] flex items-center justify-center text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer outline-none shrink-0"
                  >
                    <Search size={17} />
                  </button>
                  <div className={`overflow-hidden transition-all duration-250 ${searchOpen ? 'w-[240px] opacity-100' : 'w-0 opacity-0'}`}>
                    <div className="relative">
                      <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                      <input
                        value={searchText}
                        onChange={(e) => onSearchChange(e.target.value)}
                        placeholder="搜索项目..."
                        className="w-full text-[13px] py-[7px] pl-8 pr-3 rounded-[10px] bg-bg-secondary text-foreground placeholder-muted-foreground outline-none focus:bg-bg-tertiary"
                        autoFocus={searchOpen}
                      />
                    </div>
                  </div>
                </div>

                <div className="flex gap-0.5 bg-bg-secondary rounded-[10px] p-[3px]">
                  <button
                    onClick={() => onViewModeChange('grid')}
                    className={`w-[30px] h-[28px] rounded-md flex items-center justify-center transition-colors cursor-pointer outline-none ${viewMode === 'grid' ? 'bg-foreground/5 text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    <LayoutGrid size={15} />
                  </button>
                  <button
                    onClick={() => onViewModeChange('list')}
                    className={`w-[30px] h-[28px] rounded-md flex items-center justify-center transition-colors cursor-pointer outline-none ${viewMode === 'list' ? 'bg-foreground/5 text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                  >
                    <List size={15} />
                  </button>
                </div>
              </div>
            </div>

            {loading ? (
              /* 加载中骨架屏：避免空状态"还没有项目"闪烁后变成项目列表 */
              <div className="grid grid-cols-4 min-[1181px]:grid-cols-5 gap-x-4 gap-y-8">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="aspect-[16/10] rounded-[14px] bg-bg-tertiary/60 animate-pulse" />
                ))}
              </div>
            ) : filteredProjects.length === 0 ? (
              <div className="text-center py-12">
                <div className="w-16 h-16 mx-auto mb-4 bg-bg-secondary rounded-full flex items-center justify-center">
                  <FolderOpen size={28} className="text-muted-foreground" />
                </div>
                <div className="text-base font-semibold text-muted-foreground mb-2">
                  {searchText ? '没有找到匹配的项目' : '还没有项目'}
                </div>
                <div className="text-sm text-muted-foreground leading-relaxed">
                  {searchText ? '试试其他关键词' : '点击上方「开始创作」按钮创建你的第一个项目'}
                </div>
              </div>
            ) : viewMode === 'grid' ? (
              <div className="grid grid-cols-4 min-[1181px]:grid-cols-5 gap-x-4 gap-y-8">
                {filteredProjects.map(proj => (
                  <ProjectCard
                    key={proj.id}
                    project={proj}
                    onClick={(id) => onProjectClick(id, proj.type)}
                    onRename={onRenameClick}
                    onDuplicate={onDuplicateProject}
                    onDelete={onDeleteClick}
                    onBindShow={onBindShowClick}
                  />
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {filteredProjects.map(proj => (
                  <div
                    key={proj.id}
                    onClick={() => onProjectClick(proj.id, proj.type)}
                    className="flex items-center gap-4 px-4 py-3 rounded-[12px] bg-bg-secondary/70 cursor-pointer hover:bg-bg-tertiary transition-colors"
                  >
                    <div className="w-12 h-9 rounded-md bg-bg-tertiary flex items-center justify-center shrink-0">
                      <Play size={18} className="text-muted-foreground opacity-50" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">{proj.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {proj.duration && `${proj.duration} · `}{formatDate(proj.createdAt || proj.updatedAt || '')}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
      </div>

      <RenameModal visible={renameVisible} project={currentEditProj} onClose={onRenameClose} onConfirm={onRenameConfirm} />
      <DeleteModal visible={deleteVisible} projectId={currentDeleteProj?.id || null} projectName={currentDeleteProj?.name || ''} onClose={onDeleteClose} onConfirm={onDeleteConfirm} />
      {/* 🎬 P3-3 关联剧集对话框 */}
      {bindShowVisible && currentBindShowProj && (
        <BindShowModal
          project={currentBindShowProj}
          onClose={onBindShowClose}
          onBound={onBindShowBound}
        />
      )}
    </div>
  );
};
