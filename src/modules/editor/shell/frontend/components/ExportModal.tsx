import React, { useState, useMemo, useEffect } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useProjectStore } from '@modules/editor/stores/useProjectStore';
import { useStore } from '@renderer/store/useStore';
import { useStep3Store } from '@modules/pipeline/stores/useStep3Store';
import { useStep1Store } from '@modules/pipeline/stores/useStep1Store';
import { useStep5Store, type ExportRecord } from '@modules/pipeline/stores/useStep5Store';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { formatDurationStandard } from '@renderer/utils/timeUtils';
import { AppNotifier } from '@renderer/core/AppNotifier';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@renderer/components/ui/select';
import { useI18n } from '@renderer/store/useI18n';
import { API } from '@renderer/api';
import { AppIcon } from '@renderer/components/app-icon';
import { ExportCheckbox } from './ExportCheckbox';
import { evaluateProjectArtifacts } from '@modules/editor/shell/utils/pipelineArtifactState';
import { persistProjectSnapshot } from '@modules/editor/shell/utils/persistSnapshot';
import { splitTextIntoCues, buildWordCues } from '../../../../../shared/utils/subtitleCues';

export const ExportModal: React.FC<{
  /**
   * 是否消费成片面板（右侧「成片」）的输出明细：码率 / 转场 / 输出目录。
   * 仅工作台传 true；经典界面保持原有导出行为不变。
   */
  useProjectExportSettings?: boolean;
}> = ({ useProjectExportSettings = false }) => {
  const { t } = useI18n();

  const [open, setOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [currentExportPath, setCurrentExportPath] = useState('');
  const [coverError, setCoverError] = useState(false);

  const [exportVideo, setExportVideo] = useState(true);
  const [exportJianying, setExportJianying] = useState(false);
  const [exportAudio, setExportAudio] = useState(false);
  const [exportSubtitle, setExportSubtitle] = useState(false);
  const [exportTxt, setExportTxt] = useState(false);
  const [subtitleFormat, setSubtitleFormat] = useState<'srt' | 'ass'>('srt');
  const [exportProgress, setExportProgress] = useState(0);

  const [videoFormat, setVideoFormat] = useState('mp4');
  const [exportRatio, setExportRatio] = useState<'16:9' | '9:16'>('16:9');
  const [videoRes, setVideoRes] = useState<'4k' | '2k' | '1080p' | '720p'>('1080p');
  const [videoFps, setVideoFps] = useState<'30' | '60'>('30');
  const [previewMode, setPreviewMode] = useState(false);
  const [subtitleMode, setSubtitleMode] = useState<'none' | 'burn' | 'file' | 'both'>('both');
  /** 🎬 字幕敏感词打码（导出期生效，不影响配音）：高危词替换为「哔——」，设置项持久化复用上次选择 */
  const [subtitleMask, setSubtitleMask] = useState(false);
  const [audioFormat, setAudioFormat] = useState('mp3');
  /** 完成后打开：'none'=不打开 / 'folder'=打开文件夹 / 'player'=用系统播放器播放成片 */
  const [afterOpen, setAfterOpen] = useState<'none' | 'folder' | 'player'>('none');
  /** 导出范围：'all'=全部片段 / 'selected'=仅导出当前选中的片段 */
  const [exportRange, setExportRange] = useState<'all' | 'selected'>('all');
  /** 🛡️ 未匹配段拦截：装配层发现"有配音无画面切片"段时抛错，此处弹二次确认让用户选「忽略并继续」 */
  const [skipUnmatchedOpen, setSkipUnmatchedOpen] = useState(false);
  const [skipBlockMessage, setSkipBlockMessage] = useState('');
  /** 🛡️ 未确认匹配拦截：导出前提示「仍有 N 段未确认」，由用户决定是否继续 */
  const [unconfirmedOpen, setUnconfirmedOpen] = useState(false);
  const [unconfirmedCount, setUnconfirmedCount] = useState(0);
  /** 🎫 产物版本过期拦截（阶段4：硬门禁，不再允许忽略继续） */
  const [staleOpen, setStaleOpen] = useState(false);
  const [staleWarnings, setStaleWarnings] = useState<string[]>([]);

  /** 成片面板的输出明细（码率 / 转场 / 输出目录）：仅工作台生效，经典界面不消费 */
  const panelExportSettings = useStep5Store((s) => s.exportSettings);
  const setPanelExportSettings = useStep5Store((s) => s.setExportSettings);
  const panelSettings = useProjectExportSettings ? panelExportSettings : null;

  useEffect(() => {
    API.system.getSetting<boolean>('subtitleMask', false)
      .then((v) => setSubtitleMask(v === true))
      .catch(() => {});
  }, []);

  const toggleSubtitleMask = (on: boolean) => {
    setSubtitleMask(on);
    API.system.setSetting('subtitleMask', on).catch(() => {});
  };

  const { coverUrl, currentDuration, exactResolutionStr, estimatedSizeMB } = useMemo(() => {
    if (!open) return { coverUrl: '', currentDuration: 0, exactResolutionStr: '1920x1080', estimatedSizeMB: '0.0 MB' };

    const state = useProjectStore.getState();
    const activeShots = state.storyboardMode === 'ai' ? state.aiShots : state.shots;
    const mediaArray = Array.isArray(state.mediaItems) ? state.mediaItems : [];
    let url = '';
    if (activeShots.length > 0 && mediaArray.length > 0) {
      const firstMedia = mediaArray.find((m) => m.id === activeShots[0].mediaId) || mediaArray[0];
      // 封面优先用 coverPath/thumbnail（图片素材），避免用视频文件路径渲染导致缩略图损坏
      if (firstMedia) url = getSafeMediaUrl(firstMedia.coverPath || firstMedia.thumbnail || firstMedia.filePath);
    }
    const dur = activeShots.length > 0 ? activeShots[activeShots.length - 1].end : 0;
    const resMap = {
      '4k': { w: 3840, h: 2160 },
      '2k': { w: 2560, h: 1440 },
      '1080p': { w: 1920, h: 1080 },
      '720p': { w: 1280, h: 720 }
    };
    const baseRes = resMap[videoRes];
    const width = exportRatio === '9:16' ? baseRes.h : baseRes.w;
    const height = exportRatio === '9:16' ? baseRes.w : baseRes.h;

    /** 🔧 体积估算码率（kbps）：按 CRF 档位 + 分辨率对齐 x264 实测典型码率，
     *   不再用旧"固定 8000 kbps"硬编码（旧码率对应 crf 18 的 1/2，估算比实际小 2 倍）。
     *   - preview=true  → CRF 28 / preset ultrafast：~30% 码率 × 超快速编码
     *   - preview=false → CRF 23 / preset fast：x264 出厂默认档（D1 新默认）
     *   （历史默认 CRF 18 对应 1080p≈14000kbps，现已不作为默认档）
     *   音频码率统一 192kbps（直出线）/ BGM 128kbps 混合；这里粗估 +192kbps。
     *   公式：MB = (kbps_video + kbps_audio) × 秒 ÷ 8192 × 封装冗余 1.02
     */
    const baseKbps = { '4k': 26000, '2k': 12000, '1080p': 6200, '720p': 3800 }[videoRes] || 6200;
    const previewFactor = previewMode ? 0.32 : 1.0; // CRF 28 vs 23 码率约 32%
    /** 成片面板指定码率时按面板码率估算（预览档固定 CRF 快出档，不受面板码率影响） */
    const panelKbps = panelSettings && !previewMode && panelSettings.bitrateMbps > 0
      ? Math.round(panelSettings.bitrateMbps * 1000)
      : null;
    const videoBitrate = panelKbps ?? Math.round(baseKbps * previewFactor);
    const sizeMB = ((videoBitrate + 192) * dur) / 8192 * 1.02;
    return {
      coverUrl: url,
      currentDuration: dur,
      exactResolutionStr: `${width}x${height}`,
      estimatedSizeMB: sizeMB > 0 ? sizeMB.toFixed(1) + ' MB' : '0.0 MB'
    };
  }, [open, videoRes, exportRatio, previewMode, panelSettings]);

  const handleOpen = async () => {
    const state = useProjectStore.getState();
    const activeShots = state.storyboardMode === 'ai' ? state.aiShots : state.shots;
    if (!activeShots || activeShots.length === 0) {
      AppNotifier.warn('BIZ_TRACK_EMPTY');
      return;
    }
    // 📐 比例同源：显示窗口（工程画幅）即导出画幅，打开弹窗时跟随当前工程比例
    const ratioText = String(useStore.getState().projectRatio || '16:9').replace('/', ':');
    setExportRatio(ratioText === '9:16' ? '9:16' : '16:9');
    const paths = await API.system.getPaths();
    /** 成片面板已选输出目录时优先用它（工作台）；否则沿用全局导出目录设置 */
    setCurrentExportPath(panelSettings?.outputDir || paths.exports);
    setCoverError(false);
    setOpen(true);
  };

  /** 将秒数格式化为 SRT 时间格式 (HH:MM:SS,mmm) */
  const formatSrtTime = (seconds: number): string => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.round((seconds % 1) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };

  /** 将秒数格式化为 ASS 时间格式 (H:MM:SS.cc) */
  const formatAssTime = (seconds: number): string => {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const cs = Math.round((seconds % 1) * 100);
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  };

  /** 原片模式：直接按 ASR 词级时间生成 SRT，边界与时间线字幕一致 */
  const generateSRTFromAsr = (): string => {
    const lines = useStep1Store.getState().asrLines || [];
    const blocks: string[] = [];
    let index = 1;
    for (const line of lines) {
      const cues =
        line.words && line.words.length > 0
          ? buildWordCues(line.words, line.text)
          : splitTextIntoCues(line.text || '', line.startMs || 0, line.endMs || 0);
      for (const cue of cues) {
        blocks.push(
          `${index}\n${formatSrtTime(cue.startMs / 1000)} --> ${formatSrtTime(cue.endMs / 1000)}\n${cue.text}\n`,
        );
        index += 1;
      }
    }
    return blocks.join('\n');
  };

  /** 根据 shots 数据生成 SRT 格式字幕内容：每个镜头按文案拆成多条字幕 */
  const generateSRT = (shots: any[]): string => {
    const blocks: string[] = [];
    let index = 1;
    for (const shot of shots) {
      const text = shot.aiText || shot.ttsText || shot.text || '';
      if (!text) continue;
      const startSec = shot.start ?? 0;
      const endSec = shot.end ?? (startSec + (shot.duration ?? 3));
      const cues = splitTextIntoCues(text, startSec * 1000, endSec * 1000);
      for (const cue of cues) {
        blocks.push(
          `${index}\n${formatSrtTime(cue.startMs / 1000)} --> ${formatSrtTime(cue.endMs / 1000)}\n${cue.text}\n`,
        );
        index += 1;
      }
    }
    return blocks.join('\n');
  };

  /** 根据 shots 数据生成 ASS 格式字幕内容 */
  const generateASS = (shots: any[], projectName: string): string => {
    const header = `[Script Info]
Title: ${projectName}
ScriptType: v4.00+
WrapStyle: 0
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Microsoft YaHei,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2,1,2,10,10,30,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
    const dialogues = shots
      .filter((shot) => shot.text || shot.aiText || shot.ttsText)
      .map((shot) => {
        const text = (shot.aiText || shot.ttsText || shot.text || '').replace(/\n/g, '\\N');
        const start = shot.start ?? 0;
        const end = shot.end ?? (start + (shot.duration ?? 3));
        return `Dialogue: 0,${formatAssTime(start)},${formatAssTime(end)},Default,,0,0,0,,${text}`;
      })
      .join('\n');
    return header + dialogues;
  };

  /** 根据 scriptParagraphs 数据生成文案 TXT 内容 */
  const generateTXT = (paragraphs: any[]): string => {
    return paragraphs
      .map((p) => p.text || p.content || p.narration || '')
      .filter((text) => text.trim())
      .join('\n\n');
  };

  const executeExport = async (
    skipUnmatched = false,
    skipUnconfirmed = false,
  ) => {
    if (!exportVideo && !exportJianying && !exportAudio && !exportSubtitle && !exportTxt) {
      AppNotifier.warn('请勾选输出管线');
      return;
    }
    setIsExporting(true);
    setExportProgress(0);
    try {
      const state = useProjectStore.getState();
      const isAiExport = state.storyboardMode === 'ai';
      const targetShots = isAiExport ? state.aiShots : state.shots;

      // 导出范围：选中片段时仅导出当前在时间线上选中的镜头
      let scopedShots = targetShots;
      let selectedShotIds: string[] = [];
      if (exportRange === 'selected') {
        const sel = useStore.getState();
        const selectedShot = sel.selectedItemType === 'shot' && sel.selectedItemId
          ? targetShots.find((s) => s.id === sel.selectedItemId)
          : null;
        if (!selectedShot) {
          AppNotifier.warn('请先在时间线上选中要导出的片段');
          setIsExporting(false);
          return;
        }
        scopedShots = [selectedShot];
        selectedShotIds = [selectedShot.id];
      }

      // 🎫 阶段4：产物版本过期硬阻断（视频/音频/剪映）。
      //   过期产物拼进成片会产生「新文案 + 旧配音/旧画面」的错片，因此不再提供「仍然导出」；
      //   TXT / 纯字幕不依赖渲染产物，不受此门禁限制。
      if (exportVideo || exportJianying || exportAudio) {
        const blocking = evaluateProjectArtifacts().filter((a) => a.exportBlocked);
        if (blocking.length > 0) {
          console.warn(
            '[导出] 产物版本拦截:',
            blocking.map((a) => `step${a.key}=${a.state}`).join(', '),
          );
          setStaleWarnings(blocking.map((a) => `步骤${a.key}（${a.state === 'stale' ? '已过期' : '未验证'}）`));
          setStaleOpen(true);
          setIsExporting(false);
          return;
        }
      }

      // 🛡️ P1：未确认匹配不静默导出。步骤5 的「已确认」不能只是装饰标签——
      //   只要本次导出包含画面（视频/剪映/音频），且项目里还有未确认的匹配段，就先二次确认。
      //   注：AI 模式下导出装配读的是 matchResults（不是弹窗里的 shots 快照），故以 matchResults 为准。
      if (!skipUnconfirmed && (exportVideo || exportJianying || exportAudio)) {
        const pending = useStep5Store.getState().matchResults.filter((m) => !m.confirmed);
        if (pending.length > 0) {
          setUnconfirmedCount(pending.length);
          setUnconfirmedOpen(true);
          setIsExporting(false);
          return;
        }
      }

      if (isAiExport && scopedShots.find((s) => s.aiText && !s.audioPath))
        throw new Error('存在未配音台词，拒绝渲染。');
      const [exactWidth, exactHeight] = exactResolutionStr.split('x').map(Number);
      const payload = {
        projectId: state.projectId || '',
        projectName: state.projectName || '',
        ratio: exportRatio,
        resolution: videoRes,
        fps: Number(videoFps),
        preview: previewMode,
        subtitleMode,
        subtitleMask,
        exactWidth,
        exactHeight,
        shots: JSON.parse(JSON.stringify(scopedShots)),
        mediaItems: JSON.parse(JSON.stringify(state.mediaItems)),
        isAiMode: isAiExport,
        activeShots: JSON.parse(JSON.stringify(scopedShots)),
        subtitleFormat,
        audioFormat,
        exportPath: currentExportPath,
        // 导出范围参数：后端按 selectedShotIds 过滤待渲染镜头
        exportRange,
        selectedShotIds,
        // 🛡️ 未匹配段策略：false=拦截报错（默认）；true=跳过未匹配段继续导出
        skipUnmatched,
        /** 🎚️🎬 成片面板输出明细（仅工作台）：码率进编码器，转场进切点渲染 */
        ...(panelSettings
          ? {
              videoBitrateKbps: Math.round(panelSettings.bitrateMbps * 1000),
              transitions: panelSettings.transitions,
            }
          : {}),
      };

      const tasks: { kind: string; promise: Promise<any> }[] = [];
      if (exportJianying) tasks.push({ kind: '剪映草稿', promise: API.export.jianying(payload) });
      if (exportVideo) tasks.push({ kind: '视频成片', promise: API.export.localVideo({ ...payload, format: videoFormat }) });
      /** 音频导出：复用 localVideo 通道，传入 audioOnly 标记和音频格式 */
      if (exportAudio) tasks.push({ kind: '音频', promise: API.export.localVideo({ ...payload, format: audioFormat, audioOnly: true }) });
      /** 字幕导出：前端生成字幕内容，通过 IPC 写入文件 */
      if (exportSubtitle) {
        const subtitleContent = subtitleFormat === 'ass'
          ? generateASS(scopedShots, state.projectName || 'untitled')
          : (isAiExport ? generateSRT(scopedShots) : generateSRTFromAsr());
        tasks.push({
          kind: subtitleFormat.toUpperCase(),
          promise: API.export.subtitle({
            ...payload,
            content: subtitleContent,
            format: subtitleFormat,
            exportPath: currentExportPath,
          }),
        });
      }
      /** 文案 TXT 导出：前端生成文本内容，通过 IPC 写入文件 */
      if (exportTxt) {
        const txtContent = generateTXT(useStep3Store.getState().scriptParagraphs || []);
        tasks.push({
          kind: 'TXT 文案',
          promise: API.export.txt({
            ...payload,
            content: txtContent,
            exportPath: currentExportPath,
          }),
        });
      }

      /** 订阅真实导出进度（EXPORT_PROGRESS 通道），按 projectId 过滤并发任务 */
      const unsubscribe = API.export.onProgress(({ projectId, percent }) => {
        if (projectId !== payload.projectId) return;
        setExportProgress(percent);
      });

      try {
        const results = await Promise.all(tasks.map((task) => task.promise));
        setExportProgress(100);
        AppNotifier.success('TASK_EXPORT_SUCCESS');
        setOpen(false);
        /** 导出记录落库：路径/时间/大小等写入步骤5 store 并随项目快照持久化（不阻塞弹窗关闭） */
        if (payload.projectId) {
          const createdAt = Date.now();
          const baseRecords: ExportRecord[] = [];
          results.forEach((r: any, i: number) => {
            const outputPath = r && typeof r === 'object' ? (r.outputPath || r.filePath || '') : '';
            if (!outputPath) return;
            const durRaw = typeof r?.duration === 'number' ? r.duration : 0;
            baseRecords.push({
              id: `exp_${createdAt}_${i}`,
              filePath: String(outputPath),
              fileName: String(outputPath).split(/[\\/]/).pop() || String(outputPath),
              kind: tasks[i]?.kind || '导出文件',
              createdAt,
              durationSec: durRaw > 0 ? Math.round(durRaw > 1000 ? durRaw / 1000 : durRaw) : undefined,
            });
          });
          if (baseRecords.length > 0) {
            void (async () => {
              try {
                const enriched = await Promise.all(
                  baseRecords.map(async (rec) => {
                    try {
                      const info = await API.media.getInfo(rec.filePath);
                      return {
                        ...rec,
                        sizeBytes: info?.sizeBytes,
                        durationSec: rec.durationSec ?? info?.durationSec,
                      };
                    } catch {
                      return rec;
                    }
                  }),
                );
                const s5 = useStep5Store.getState();
                enriched.forEach((rec) => s5.addExportRecord(rec));
                await persistProjectSnapshot(payload.projectId);
              } catch (e) {
                console.warn('[导出] 写入导出记录失败:', e);
              }
            })();
          }
        }
        // S9 完成后打开：根据用户选择打开文件夹或播放成片
        if (afterOpen !== 'none') {
          const output = results.find(
            (r) => r && typeof r === 'object' && (r as any).outputPath,
          ) as any;
          const target = output?.outputPath;
          if (target) {
            if (afterOpen === 'folder') {
              // 打开成片所在文件夹
              await API.system.openPath(target.replace(/[\\/][^\\/]*$/, ''));
            } else {
              // 用系统默认播放器播放成片
              await API.system.openPath(target);
            }
          }
        }
      } finally {
        unsubscribe();
      }
    } catch (e: any) {
      const msg = e?.message || '导出失败';
      // 🛡️ 未匹配段拦截：引导用户选择「忽略未匹配段」二次确认后再继续（不清空勾选与进度）
      if (!skipUnmatched && msg.includes('未匹配到画面切片')) {
        setSkipBlockMessage(msg);
        setSkipUnmatchedOpen(true);
        return;
      }
      AppNotifier.error(msg);
    } finally {
      setIsExporting(false);
      setExportProgress(0);
    }
  };

  /** 二次确认后：按「忽略未匹配段（不导出其配音/字幕）」重新发起导出 */
  const continueExportIgnoringUnmatched = async () => {
    setSkipUnmatchedOpen(false);
    setSkipBlockMessage('');
    await executeExport(true, true);
  };

  /** 二次确认后：用户已知晓未确认匹配仍要继续导出 */
  const continueExportWithUnconfirmed = async () => {
    setUnconfirmedOpen(false);
    await executeExport(false, true);
  };

  const dialogOpenChange = (next: boolean) => {
    if (!isExporting) setOpen(next);
  };

  const projectName = useProjectStore((s) => s.projectName) || '';
  const storyboardMode = useProjectStore((s) => s.storyboardMode);

  return (
    <>
      <Button size="sm" onClick={handleOpen} className="h-6 px-[11px] mr-1 font-semibold shadow-sm text-[12px] rounded-md">
        {t.export.topbar_export}
      </Button>

      <DialogPrimitive.Root open={open} onOpenChange={dialogOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="fixed inset-0 z-[100] bg-black/80 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
          <DialogPrimitive.Content className="fixed left-[50%] top-[50%] z-[100] w-[580px] translate-x-[-50%] translate-y-[-50%] bg-background border border-border rounded-lg shadow-xl flex flex-col overflow-hidden outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 duration-200">
            <div className="px-4 py-3 border-b border-border flex justify-between items-center bg-muted/30 shrink-0">
              <DialogPrimitive.Title className="m-0 text-body font-semibold text-foreground tracking-wide">
                {t.export.title}
              </DialogPrimitive.Title>
              <div className="flex items-center gap-3">
                <span className="text-muted-foreground text-caption">
                  {storyboardMode === 'ai' ? t.editor?.engine_ai : t.editor?.engine_phy}
                </span>
                <DialogPrimitive.Close asChild>
                  <button className="bg-transparent border-none text-muted-foreground hover:text-foreground cursor-pointer outline-none p-1 rounded-sm hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring">
                    <AppIcon name="X" size={16} />
                  </button>
                </DialogPrimitive.Close>
              </div>
            </div>

            <div className="flex flex-row h-[340px] bg-background">
              <div className="w-[220px] border-r border-border p-4 overflow-y-auto shrink-0 flex flex-col bg-muted/10">
                <div className="w-full aspect-video bg-black/50 rounded border border-border mb-4 overflow-hidden flex items-center justify-center shrink-0 shadow-inner">
                  {coverUrl && !coverError ? (
                    <img
                      src={coverUrl}
                      alt="Cover"
                      className="w-full h-full object-cover"
                      onError={() => setCoverError(true)}
                    />
                  ) : (
                    <AppIcon name="Film" size={28} className="text-muted-foreground/40" />
                  )}
                </div>
                <h6 className="text-foreground m-0 mb-4 text-body break-all font-medium">{projectName}</h6>
                <div className="flex flex-col gap-3">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground text-caption">{t.export.info_duration}</span>
                    <span className="text-foreground text-mini font-mono">
                      {formatDurationStandard(currentDuration)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground text-caption">{t.export.info_ratio}</span>
                    <span className="text-foreground text-mini">{exportRatio}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground text-caption">{t.export.info_resolution}</span>
                    <span className="text-foreground text-mini">{exactResolutionStr}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground text-caption">{t.export.info_fps}</span>
                    <span className="text-foreground text-mini font-mono">30 fps</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground text-caption">{t.export.info_size}</span>
                    <span className="text-foreground text-mini font-bold">{estimatedSizeMB}</span>
                  </div>
                </div>
              </div>

              <div className="flex-1 p-5 flex flex-col gap-6 overflow-y-auto">
                <ExportCheckbox
                  id="v-check"
                  checked={exportVideo}
                  onCheckedChange={setExportVideo}
                  label={t.export.video_check}
                >
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.video_format}</span>
                    <Select value={videoFormat} onValueChange={setVideoFormat}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent><SelectItem value="mp4">MP4</SelectItem><SelectItem value="mov">MOV</SelectItem></SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.video_ratio}</span>
                    <Select value={exportRatio} onValueChange={(v) => { setExportRatio(v as any); useStore.getState().setProjectRatio(v); }}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="16:9">{t.editor?.ratio_16_9}</SelectItem>
                        <SelectItem value="9:16">{t.editor?.ratio_9_16}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.video_res}</span>
                    <Select value={videoRes} onValueChange={(v) => setVideoRes(v as any)}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="4k">{t.export.res_4k}</SelectItem>
                        <SelectItem value="2k">{t.export.res_2k}</SelectItem>
                        <SelectItem value="1080p">{t.export.res_1080p}</SelectItem>
                        <SelectItem value="720p">{t.export.res_720p}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.video_fps}</span>
                    <Select value={videoFps} onValueChange={(v) => setVideoFps(v as any)}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="30">30 fps</SelectItem>
                        <SelectItem value="60">60 fps</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.video_preview}</span>
                    <Select value={previewMode ? 'on' : 'off'} onValueChange={(v) => setPreviewMode(v === 'on')}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="off">{t.export.preview_off}</SelectItem>
                        <SelectItem value="on">{t.export.preview_on}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.video_subtitle}</span>
                    <Select value={subtitleMode} onValueChange={(v) => setSubtitleMode(v as any)}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">{t.export.subtitle_none}</SelectItem>
                        <SelectItem value="burn">{t.export.subtitle_burn}</SelectItem>
                        <SelectItem value="file">{t.export.subtitle_file}</SelectItem>
                        <SelectItem value="both">{t.export.subtitle_both}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">字幕打码</span>
                    <Select value={subtitleMask ? 'on' : 'off'} onValueChange={(v) => toggleSubtitleMask(v === 'on')}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="off">关闭（原文）</SelectItem>
                        <SelectItem value="on">开启（高危词→哔——）</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </ExportCheckbox>

                <div className="h-[1px] bg-border w-full" />

                <ExportCheckbox
                  id="j-check"
                  checked={exportJianying}
                  onCheckedChange={setExportJianying}
                  label={t.export.jy_check}
                >
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.jy_platform}</span>
                    <Select value="pro" onValueChange={() => {}}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent><SelectItem value="pro">剪映专业版 (Win/Mac)</SelectItem></SelectContent>
                    </Select>
                  </div>
                </ExportCheckbox>

                <div className="h-[1px] bg-border w-full" />

                <ExportCheckbox
                  id="a-check"
                  checked={exportAudio}
                  onCheckedChange={setExportAudio}
                  label={t.export.audio_check}
                >
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">{t.export.audio_format}</span>
                    <Select value={audioFormat} onValueChange={setAudioFormat}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent><SelectItem value="mp3">MP3</SelectItem><SelectItem value="wav">WAV</SelectItem></SelectContent>
                    </Select>
                  </div>
                </ExportCheckbox>

                <div className="h-[1px] bg-border w-full" />

                {/* SRT 字幕导出 */}
                <ExportCheckbox
                  id="s-check"
                  checked={exportSubtitle}
                  onCheckedChange={setExportSubtitle}
                  label="字幕文件"
                >
                  <div className="flex items-center">
                    <span className="text-muted-foreground text-caption w-14 shrink-0">格式</span>
                    <Select value={subtitleFormat} onValueChange={(v) => setSubtitleFormat(v as any)}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent><SelectItem value="srt">SRT</SelectItem><SelectItem value="ass">ASS</SelectItem></SelectContent>
                    </Select>
                  </div>
                </ExportCheckbox>

                <div className="h-[1px] bg-border w-full" />

                {/* TXT 文案导出 */}
                <ExportCheckbox
                  id="t-check"
                  checked={exportTxt}
                  onCheckedChange={setExportTxt}
                  label="解说文案 (TXT)"
                />

                <div className="h-[1px] bg-border w-full" />

                {/* S8 导出范围 */}
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-foreground font-medium text-caption">{t.export.export_range}</span>
                    <Select value={exportRange} onValueChange={(v) => setExportRange(v as any)}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">{t.export.export_range_all}</SelectItem>
                        <SelectItem value="selected">{t.export.export_range_selected}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                {/* S9 完成后打开 */}
                <div className="flex flex-col gap-3">
                  <div className="flex items-center gap-2">
                    <span className="text-foreground font-medium text-caption">{t.export.after_open}</span>
                    <Select value={afterOpen} onValueChange={(v) => setAfterOpen(v as any)}>
                      <SelectTrigger className="w-[160px] h-7 text-caption"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">{t.export.after_open_none}</SelectItem>
                        <SelectItem value="folder">{t.export.after_open_folder}</SelectItem>
                        <SelectItem value="player">{t.export.after_open_player}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="flex flex-col gap-2 mt-2 p-3 bg-muted/30 border border-border rounded-md">
                  <span className="text-muted-foreground text-caption font-medium">视频保存位置</span>
                  <div className="flex items-center gap-2">
                    <Input
                      readOnly
                      value={currentExportPath}
                      className="flex-1 text-[12px] font-mono text-muted-foreground bg-background h-7"
                    />
                    <Button
                      variant="outline"
                      className="h-7 px-3 text-[12px]"
                      onClick={async () => {
                        const newPath = await API.system.openDirectory();
                        if (newPath) {
                          await API.system.setSetting('exportPath', newPath);
                          setCurrentExportPath(newPath);
                          /** 工作台：同步回成片面板「输出路径」并落库，两处保持同源 */
                          if (panelSettings) {
                            setPanelExportSettings({ outputDir: newPath });
                            const pid = useProjectStore.getState().projectId;
                            if (pid) void persistProjectSnapshot(pid).catch(() => undefined);
                          }
                          AppNotifier.success('导出路径已更新');
                        }
                      }}
                    >
                      更改
                    </Button>
                  </div>
                  <span className="text-[12px] text-muted-foreground">
                    成片将保存在此目录下的【当前工程名】文件夹中。
                  </span>
                </div>
              </div>
            </div>

            <div className="shrink-0 flex flex-col gap-2 px-4 py-3 bg-muted/30 border-t border-border">
              {/* 导出进度条 */}
              {isExporting && (
                <div className="flex items-center gap-3">
                  <div className="flex-1 h-1.5 bg-muted rounded-full overflow-hidden">
                    <div className="h-full bg-accent rounded-full transition-all duration-300" style={{ width: `${exportProgress}%` }} />
                  </div>
                  <span className="text-[12px] text-accent font-medium">{Math.round(exportProgress)}%</span>
                </div>
              )}
              <div className="flex justify-end gap-3">

              <Button
                disabled={isExporting}
                variant="outline"
                size="sm"
                onClick={() => setOpen(false)}
                className="h-8"
              >
                {t.common.cancel}
              </Button>
              <Button disabled={isExporting} size="sm" onClick={() => executeExport(false)} className="h-8 shadow-sm">
                {isExporting ? t.export.btn_rendering : t.export.btn_submit}
              </Button>
              </div>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>

        {/* 🛡️ 未匹配段拦截二次确认：存在有配音但无画面切片的段落时，明确告知并让用户选择是否忽略后继续 */}
        {skipUnmatchedOpen && (
          <DialogPrimitive.Root open onOpenChange={(o) => { if (!o) setSkipUnmatchedOpen(false); }}>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-[200] bg-black/70" />
              <DialogPrimitive.Content className="fixed left-[50%] top-[50%] z-[200] w-[480px] translate-x-[-50%] translate-y-[-50%] bg-background border border-border rounded-lg shadow-xl p-5 flex flex-col gap-4 outline-none">
                <DialogPrimitive.Title className="m-0 text-body font-semibold text-foreground">
                  存在未匹配到画面的段落
                </DialogPrimitive.Title>
                <div className="text-[13px] leading-relaxed text-muted-foreground whitespace-pre-wrap max-h-[200px] overflow-y-auto">
                  {skipBlockMessage}
                  {'\n\n勾选继续将跳过这些段落的配音与字幕（不出现在成片里）；不忽略则请返回步骤5 为这些段落重跑匹配。'}
                </div>
                <div className="flex justify-end gap-3">
                  <Button variant="outline" size="sm" onClick={() => setSkipUnmatchedOpen(false)} className="h-8">
                    {t.common.cancel}
                  </Button>
                  <Button size="sm" onClick={continueExportIgnoringUnmatched} className="h-8 shadow-sm">
                    忽略未匹配段并继续
                  </Button>
                </div>
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
        )}
        {/* 🎫 产物版本过期拦截：阶段4 硬门禁，只能返回重跑，不能忽略继续 */}
        {staleOpen && (
          <DialogPrimitive.Root open onOpenChange={(o) => { if (!o) setStaleOpen(false); }}>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-[200] bg-black/70" />
              <DialogPrimitive.Content className="fixed left-[50%] top-[50%] z-[200] w-[460px] translate-x-[-50%] translate-y-[-50%] bg-background border border-border rounded-lg shadow-xl p-5 flex flex-col gap-4 outline-none">
                <DialogPrimitive.Title className="m-0 text-body font-semibold text-foreground">
                  有产物需要先重跑
                </DialogPrimitive.Title>
                <div className="text-[13px] leading-relaxed text-muted-foreground">
                  {staleWarnings.join('、')}在上游改动后尚未重跑，直接导出会出现「新文案 + 旧配音/旧画面」。
                </div>
                <div className="flex justify-end gap-3">
                  <Button size="sm" onClick={() => setStaleOpen(false)} className="h-8 shadow-sm">
                    返回重跑
                  </Button>
                </div>
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
        )}
        {/* 🛡️ 未确认匹配二次确认：未确认 ≠ 匹配错误，但必须让用户明确知晓后再导出 */}
        {unconfirmedOpen && (
          <DialogPrimitive.Root open onOpenChange={(o) => { if (!o) setUnconfirmedOpen(false); }}>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-[200] bg-black/70" />
              <DialogPrimitive.Content className="fixed left-[50%] top-[50%] z-[200] w-[460px] translate-x-[-50%] translate-y-[-50%] bg-background border border-border rounded-lg shadow-xl p-5 flex flex-col gap-4 outline-none">
                <DialogPrimitive.Title className="m-0 text-body font-semibold text-foreground">
                  仍有未确认的镜头匹配
                </DialogPrimitive.Title>
                <div className="text-[13px] leading-relaxed text-muted-foreground">
                  本次导出的片段中有 <span className="text-foreground font-semibold">{unconfirmedCount}</span> 段尚未在步骤5 确认。
                  未确认只代表没有人工核对，不代表一定错配。
                  {'\n\n'}建议返回步骤5 快速过一遍；也可以直接继续导出。
                </div>
                <div className="flex justify-end gap-3">
                  <Button variant="outline" size="sm" onClick={() => setUnconfirmedOpen(false)} className="h-8">
                    {t.common.cancel}
                  </Button>
                  <Button size="sm" onClick={continueExportWithUnconfirmed} className="h-8 shadow-sm">
                    仍然导出
                  </Button>
                </div>
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>
        )}
      </DialogPrimitive.Root>
    </>
  );
};
