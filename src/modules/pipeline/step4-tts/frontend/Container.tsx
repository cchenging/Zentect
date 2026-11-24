// Module: pipeline/step4-tts - Container
// @migrated 阶段三：从 useStore → useStep4Store + useStep3Store + usePipelineStore + useProjectStore
// 阶段四：移除 mapPipelineResultToState 的 useStore fallback

import React, { useState, useCallback, useRef, useEffect } from "react";
import { useStep4Store } from "../../stores/useStep4Store";
import { useStep3Store } from "../../stores/useStep3Store";
import { useProjectStore } from "@modules/editor/stores/useProjectStore";
import { API } from "@renderer/api";
import { runStep } from "@modules/editor/shell/utils/pipelineStepRunner";
import { touchArtifact, markArtifactsStale } from "@modules/editor/shell/utils/pipelineArtifactState";
import { AppNotifier } from "@renderer/core/AppNotifier";
import { getSafeMediaUrl } from "@renderer/utils/formatUrl";
import { StepTTSSynthesisView } from "./View";
import type { TtsVoiceOption } from "../types";
import type { OriginalAudioParagraph } from "../../../../shared/types/entities/editor";
// 🎭 风格包 → Edge 推荐音色：跟随/手选切换的唯一映射源
import { STYLE_PERSONAS, STYLE_PERSONA_EDGE_VOICE, resolveStylePackPauseMs } from "../../../../shared/types/entities/stylePack";

const VOICE_OPTIONS: Record<string, TtsVoiceOption[]> = {
  edge: [
    { id: "zh-CN-liaoning-XiaobeiNeural", name: "辽宁小北", lang: "中文·女·东北" },
    // 🗣 其他方言 / 地区口音：与主进程 getVoicesForEngine('edge') 保持一致；
    // 仅收录 Edge 免费网关真实可用者（山东/四川/河南音色会 404，勿加）
    { id: "zh-CN-shaanxi-XiaoniNeural", name: "陕西小妮", lang: "中文·女·陕西" },
    { id: "zh-HK-HiuMaanNeural", name: "粤语晓曼", lang: "粤语·女" },
    { id: "zh-HK-HiuGaaiNeural", name: "粤语晓佳", lang: "粤语·女" },
    { id: "zh-HK-WanLungNeural", name: "粤语云龙", lang: "粤语·男" },
    { id: "zh-TW-HsiaoChenNeural", name: "台湾晓臻", lang: "中文·女·台湾" },
    { id: "zh-TW-HsiaoYuNeural", name: "台湾晓雨", lang: "中文·女·台湾" },
    { id: "zh-TW-YunJheNeural", name: "台湾云哲", lang: "中文·男·台湾" },
    { id: "zh-CN-XiaoxiaoNeural", name: "晓晓", lang: "中文·女" },
    { id: "zh-CN-YunxiNeural", name: "云希", lang: "中文·男" },
    { id: "zh-CN-YunyangNeural", name: "云扬", lang: "中文·男" },
    { id: "zh-CN-XiaoyiNeural", name: "晓伊", lang: "中文·女" },
    { id: "zh-CN-YunjianNeural", name: "云健", lang: "中文·男" },
  ],
  doubao: [
    { id: "zh_female_meilinvyou_saturn_bigtts", name: "美女邻居", lang: "中文·女" },
    { id: "zh_male_shaunglangxueke_moon_bigtts", name: "爽朗学客", lang: "中文·男" },
  ],
  // Kokoro-82M 本地推理引擎（官方 v1.0-zh 仅 8 个音色，与 HF voices/*.pt 一一对应）
  // 注意：勿添加不存在的音色 id（如 zf_xiaomo/zm_yunye），HF 无此文件会导致试听合成 404
  kokoro: [
    { id: "zf_xiaobei", name: "小北", lang: "中文·女" },
    { id: "zf_xiaoni", name: "小妮", lang: "中文·女" },
    { id: "zf_xiaoxiao", name: "小小", lang: "中文·女" },
    { id: "zf_xiaoyi", name: "小一", lang: "中文·女" },
    { id: "zm_yunjian", name: "云健", lang: "中文·男" },
    { id: "zm_yunxi", name: "云希", lang: "中文·男" },
    { id: "zm_yunxia", name: "云霞", lang: "中文·男" },
    { id: "zm_yunyang", name: "云扬", lang: "中文·男" },
  ],
};

export const StepTTSSynthesis: React.FC = () => {
  const ttsEngine = useStep4Store((s) => s.ttsEngine);
  const ttsVoiceId = useStep4Store((s) => s.ttsVoiceId);
  const ttsResults = useStep4Store((s) => s.ttsResults);
  const setTtsEngine = useStep4Store((s) => s.setTtsEngine);
  const setTtsVoiceId = useStep4Store((s) => s.setTtsVoiceId);
  const selectVoiceManual = useStep4Store((s) => s.selectVoiceManual);
  const resetVoiceFollow = useStep4Store((s) => s.resetVoiceFollow);
  const pauseMs = useStep4Store((s) => s.pauseMs);
  const setPauseMs = useStep4Store((s) => s.setPauseMs);
  const selectPauseMs = useStep4Store((s) => s.selectPauseMs);
  const resetPauseFollow = useStep4Store((s) => s.resetPauseFollow);
  const pauseManual = useStep4Store((s) => s.pauseManual);
  const voiceManual = useStep4Store((s) => s.voiceManual);
  // 🎭 情绪语气 / 🔊 响度统一（默认开启，随项目设置持久化）
  const emotionProsody = useStep4Store((s) => s.emotionProsody);
  const emotionStrength = useStep4Store((s) => s.emotionStrength);
  const loudnessNorm = useStep4Store((s) => s.loudnessNorm);
  const setEmotionProsody = useStep4Store((s) => s.setEmotionProsody);
  const setEmotionStrength = useStep4Store((s) => s.setEmotionStrength);
  const setLoudnessNorm = useStep4Store((s) => s.setLoudnessNorm);
  const stylePack = useStep3Store((s) => s.stylePack);

  /** 当前风格包对应的 Edge 推荐音色（仅 Edge 有东北女声，其他引擎不参与跟随） */
  const recommendedVoiceId = STYLE_PERSONA_EDGE_VOICE[stylePack.persona];
  /** 当前风格包解析出的默认句尾停顿（人格基准 + 浓度偏移） */
  const pauseDefaultMs = resolveStylePackPauseMs(stylePack);

  const scriptParagraphs = useStep3Store((s) => s.scriptParagraphs);

  // 语速持久化在 useStep4Store（local state 会导致重开项目后输入指纹漂移）
  const speechRate = useStep4Store((s) => s.speechRate);
  const setSpeechRate = useStep4Store((s) => s.setSpeechRate);
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  // 顺序播放状态：isSequentialPlaying 是否正在顺序播放；sequentialIdx 当前播放段索引；isPaused 是否暂停中
  const [isSequentialPlaying, setIsSequentialPlaying] = useState(false);
  const [sequentialIdx, setSequentialIdx] = useState<number | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  // 单段配音：当前正在合成的段落索引（null 表示无单段合成进行中）
  const [singleSynthIdx, setSingleSynthIdx] = useState<number | null>(null);

  // ── 步骤4 参数即时持久化 ──
  // 根因同步骤3：音色/语速/停顿只在管线执行时落盘，用户改完不合成直接关窗 → 重开回退默认。
  // 修复：任一参数变更即 500ms 防抖写入 metadata；不依赖合成动作。
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleTtsSave = useCallback(() => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      const projectId = useProjectStore.getState().projectId;
      if (!projectId) return;
      const s4 = useStep4Store.getState();
      API.project.saveData(projectId, {
        ttsEngine: s4.ttsEngine,
        ttsVoiceId: s4.ttsVoiceId,
        ttsSpeechRate: s4.speechRate,
        ttsPauseMs: s4.pauseMs,
        ttsPauseManual: s4.pauseManual,
        ttsVoiceManual: s4.voiceManual,
        ttsEmotionProsody: s4.emotionProsody,
        ttsEmotionStrength: s4.emotionStrength,
        ttsLoudnessNorm: s4.loudnessNorm,
      }).catch((err) => {
        console.error("[步骤4] 参数落盘失败:", err);
      });
    }, 500);
  }, []);

  // 🎭 跟随风格包：Edge 引擎下未手选音色时，人格切换即同步推荐音色（只 Edge 有东北女声）
  useEffect(() => {
    if (ttsEngine !== "edge" || voiceManual) return;
    if (ttsVoiceId === recommendedVoiceId) return;
    setTtsVoiceId(recommendedVoiceId);
    scheduleTtsSave();
  }, [ttsEngine, voiceManual, recommendedVoiceId, ttsVoiceId, setTtsVoiceId, scheduleTtsSave]);

  // 🎭 跟随风格包：未手调句尾停顿时，人格/浓度变化即同步解析默认值
  useEffect(() => {
    if (pauseManual) return;
    if (pauseMs === pauseDefaultMs) return;
    setPauseMs(pauseDefaultMs);
    scheduleTtsSave();
  }, [pauseManual, pauseMs, pauseDefaultMs, setPauseMs, scheduleTtsSave]);

  const handleSetEngine = useCallback((engine: string) => {
    setTtsEngine(engine);
    scheduleTtsSave();
  }, [setTtsEngine, scheduleTtsSave]);
  const handleSelectVoice = useCallback((voiceId: string) => {
    selectVoiceManual(voiceId);
    scheduleTtsSave();
  }, [selectVoiceManual, scheduleTtsSave]);
  const handleResetVoiceFollow = useCallback(() => {
    resetVoiceFollow();
    scheduleTtsSave();
  }, [resetVoiceFollow, scheduleTtsSave]);
  const handleSelectPause = useCallback((value: number) => {
    selectPauseMs(value);
    scheduleTtsSave();
  }, [selectPauseMs, scheduleTtsSave]);
  const handleResetPauseFollow = useCallback(() => {
    resetPauseFollow();
    scheduleTtsSave();
  }, [resetPauseFollow, scheduleTtsSave]);
  const handleSetSpeechRate = useCallback((rate: number) => {
    setSpeechRate(rate);
    scheduleTtsSave();
  }, [setSpeechRate, scheduleTtsSave]);
  const handleSetEmotionProsody = useCallback((enabled: boolean) => {
    setEmotionProsody(enabled);
    scheduleTtsSave();
  }, [setEmotionProsody, scheduleTtsSave]);
  const handleSetEmotionStrength = useCallback((strength: 'weak' | 'normal' | 'strong') => {
    setEmotionStrength(strength);
    scheduleTtsSave();
  }, [setEmotionStrength, scheduleTtsSave]);
  const handleSetLoudnessNorm = useCallback((enabled: boolean) => {
    setLoudnessNorm(enabled);
    scheduleTtsSave();
  }, [setLoudnessNorm, scheduleTtsSave]);

  const PREVIEW_TEXT_MAP: Record<string, string> = {
    zh: '欢迎使用 Zentect 智能剪辑，这是一段语音合成测试。',
    en: 'Welcome to Zentect, this is a voice synthesis preview.',
    ja: 'Zentectへようこそ、これは音声合成のテストです。',
  };

  const getPreviewText = (voiceId: string, lang?: string): string => {
    // 优先用后端返回的 lang 字段判断语言
    const langLower = (lang || '').toLowerCase();
    if (langLower.startsWith('english') || langLower.startsWith('en')) return PREVIEW_TEXT_MAP.en;
    if (langLower.startsWith('japanese') || langLower.startsWith('ja')) return PREVIEW_TEXT_MAP.ja;
    // 回退：用 voiceId 前缀判断 edge/doubao 引擎的音色
    if (voiceId.startsWith('en-')) return PREVIEW_TEXT_MAP.en;
    if (voiceId.startsWith('ja-')) return PREVIEW_TEXT_MAP.ja;
    return PREVIEW_TEXT_MAP.zh;
  };
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // 播放令牌：每次启动播放递增，async 试听返回后校验，防止竞态覆盖
  // 解决「先点试听、再点列表播放、试听返回后覆盖列表播放」的竞态
  const playTokenRef = useRef(0);
  // 顺序播放队列快照：启动顺序播放时一次性捕获有效段落索引列表，避免播放期间 ttsResults 变动影响队列
  const sequentialQueueRef = useRef<number[]>([]);
  // 顺序播放队列游标：当前播放到队列的第几项（与 sequentialIdx 不同，queue 存的是有效段落索引）
  const sequentialCursorRef = useRef(0);

  // 停止当前音频并对称清空所有播放状态（单段播放、试听、顺序播放）
  const stopAudio = useCallback(() => {
    if (audioRef.current) { audioRef.current.pause(); audioRef.current.currentTime = 0; }
    setPlayingIdx(null);
    setPreviewingVoiceId(null);
    setIsSequentialPlaying(false);
    setSequentialIdx(null);
    setIsPaused(false);
  }, []);

    // 配音列表播放：直接使用已合成的 audioUrl
    // 注意：不得设置 audio.playbackRate —— speechRate 已由后端合成时应用（Edge/豆包等引擎
    // 的 speed/speed_ratio 参数），前端再变速会语速双重应用 + 音调变调，导致"听不清"
    const handlePreview = useCallback((idx: number, audioUrl: string) => {
    console.log('[handlePreview] 点击配音列表播放按钮', { idx, audioUrl, ttsResults: useStep4Store.getState().ttsResults });
    if (!audioUrl) return;
    if (playingIdx === idx) { stopAudio(); return; }
    stopAudio();
    // 递增 token，使进行中的 async 试听失效
    const token = ++playTokenRef.current;
    const audio = new Audio(audioUrl); audioRef.current = audio;
    // 🐛 双提示去重：同一音频加载失败会同时触发 play().catch 与 error 事件，
    //   用标志保证只弹一次提示（此前原声段试听失败会重复弹框）
    let errorNotified = false;
    const notifyOnce = (msg: string) => {
      if (errorNotified || playTokenRef.current !== token) return;
      errorNotified = true;
      setPlayingIdx(null);
      AppNotifier.warning(msg);
    };
    audio.play().catch(() => {
      // 播放失败：文件可能已失效（旧项目脏数据、L2 cache 被清理等），提示用户重新合成
      notifyOnce("音频文件已失效，请重新合成");
    }); setPlayingIdx(idx);
    audio.onended = () => { if (playTokenRef.current === token) setPlayingIdx(null); };
    audio.onerror = () => {
      // 加载失败（HTTP 错误/范围非法）：补充一次性提示，不再重复弹框
      notifyOnce("音频文件加载失败，请重新合成");
    };
  }, [playingIdx, speechRate, stopAudio]);

  /**
   * 原声段试听：基于原片时间轴截取 [sourceStartMs, sourceEndMs] 的音频片段播放。
   *
   * 原声段永远无 TTS 结果（后端已过滤），其"试听"必须是原片对应时间窗的真实台词。
   * 实现：给源视频 magic:// URL 追加 ?start/end（ms）查询参数，后端 magic 协议用 ffmpeg
   * 精确提取该时间窗纯音频返回；与解说段 TTS 试听互不影响。
   * 错就错：音频源信息缺失/时间窗非法时明确提示，不静默降级播放整片。
   */
  const handleOriginalAudioPreview = useCallback((idx: number, audioSource: OriginalAudioParagraph['audioSource']) => {
    console.log('[handleOriginalAudioPreview] 点击原声段试听', { idx, audioSource });
    const projectState = useProjectStore.getState();
    const mediaPath = projectState.mediaItems?.[0]?.filePath;
    const startMs = audioSource?.sourceStartMs;
    const endMs = audioSource?.sourceEndMs;
    if (!mediaPath || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      AppNotifier.warning("原声段音频时间窗不完整，无法试听");
      return;
    }
    const url = `${getSafeMediaUrl(mediaPath)}?start=${Math.round(startMs)}&end=${Math.round(endMs)}`;
    handlePreview(idx, url);
  }, [handlePreview]);

  // 音色试听：调用后端动态合成临时音频后播放（async，存在竞态，用 token 防护）
  const handleVoicePreview = useCallback(async (voiceId: string) => {
    console.log('[handleVoicePreview] 点击音色试听按钮', { voiceId, previewingVoiceId });
    // 点击正在试听的音色：停止
    if (previewingVoiceId === voiceId) { stopAudio(); return; }
    // 停止当前所有播放（列表播放或其他试听）
    stopAudio();
    setPreviewingVoiceId(voiceId);
    // 递增 token，使进行中的其他播放或试听失效
    const token = ++playTokenRef.current;
    try {
      const step4State = useStep4Store.getState();
      // 从当前音色列表中查找 lang 字段，用于判断预览文本语言
      const voiceList = VOICE_OPTIONS[step4State.ttsEngine] || [];
      const voice = voiceList.find((v) => v.id === voiceId);
      const previewText = getPreviewText(voiceId, voice?.lang);
      // 传 speechRate / pauseMs 让后端按当前语速与句尾停顿合成试听音频
      const result = await API.voice.preview(step4State.ttsEngine, voiceId, previewText, speechRate, pauseMs, useProjectStore.getState().projectId || undefined);
      // token 校验：等待期间若有新播放启动（列表播放或切换试听），放弃此次试听结果
      if (playTokenRef.current !== token) return;
      if (result?.audioPath) {
        let url = result.audioPath;
        if (!url.startsWith("http") && !url.startsWith("magic://")) url = "magic://local/" + url.replace(/\\/g, "/");
        const audio = new Audio(url); audioRef.current = audio;
        // 注意：不得设置 playbackRate —— 后端已按 speechRate 合成试听音频，前端变速会双重应用+变调
        audio.play().catch(() => {});
        audio.onended = () => { if (playTokenRef.current === token) { setPlayingIdx(null); setPreviewingVoiceId(null); } };
        audio.onerror = () => { if (playTokenRef.current === token) setPreviewingVoiceId(null); };
      } else {
        // 无音频返回，清空试听状态
        setPreviewingVoiceId(null);
      }
    } catch {
      AppNotifier.error("试听失败");
      if (playTokenRef.current === token) setPreviewingVoiceId(null);
    }
  }, [previewingVoiceId, speechRate, stopAudio]);

  // 顺序播放：按段落顺序播放所有已合成成功的段落，支持暂停/继续，失败段自动跳过
  // 同一时间只能有一个播放上下文（单段/试听/顺序），启动顺序播放会停止其他播放
  const handleSequentialPlay = useCallback(() => {
    const results = useStep4Store.getState().ttsResults;
    const paragraphs = useStep3Store.getState().scriptParagraphs;

    // 暂停中再次点击：从当前位置继续播放
    if (isSequentialPlaying && isPaused) {
      if (audioRef.current) {
        audioRef.current.play().catch(() => {});
        setIsPaused(false);
      }
      return;
    }

    // 正在顺序播放中再次点击：暂停
    if (isSequentialPlaying && !isPaused) {
      if (audioRef.current) { audioRef.current.pause(); }
      setIsPaused(true);
      return;
    }

    // 启动新的顺序播放：构建有效段落索引队列（仅成功段，跳过失败/待合成）
    // ✅ 身份键统一：段落主键 p.id 与产物 id 同源，严格按 id 匹配，禁止下标回退，删除了旧 shotId 双门
    const queue: number[] = [];
    paragraphs.forEach((p: any, idx: number) => {
      const r = results.find((rr: any) => rr.id === p.id);
      if (r && !r._failed && r.audioUrl) queue.push(idx);
    });
    if (queue.length === 0) {
      AppNotifier.warning("暂无已合成的段落可播放");
      return;
    }

    // 停止当前所有播放，启动顺序播放
    if (audioRef.current) { audioRef.current.pause(); audioRef.current.currentTime = 0; }
    setPlayingIdx(null);
    setPreviewingVoiceId(null);

    sequentialQueueRef.current = queue;
    sequentialCursorRef.current = 0;
    setIsSequentialPlaying(true);
    setIsPaused(false);

    const token = ++playTokenRef.current;

    // 播放队列中指定游标的段落，播放完自动前进到下一段
    const playAtCursor = () => {
      if (playTokenRef.current !== token) return;
      const cursor = sequentialCursorRef.current;
      const queueArr = sequentialQueueRef.current;
      if (cursor >= queueArr.length) {
        // 队列播放完毕，清空状态
        setIsSequentialPlaying(false);
        setSequentialIdx(null);
        setIsPaused(false);
        return;
      }
      const paragraphIdx = queueArr[cursor];
      const p = paragraphs[paragraphIdx];
      const r = results.find((rr: any) => rr.id === p?.id);
      if (!r || !r.audioUrl) {
        // 防御：队列构建时已过滤，理论上不会进入；若进入则跳过下一段
        sequentialCursorRef.current = cursor + 1;
        playAtCursor();
        return;
      }
      const audio = new Audio(r.audioUrl);
      // 注意：不得设置 playbackRate —— speechRate 已由后端合成时应用，前端变速会双重应用+变调
      audioRef.current = audio;
      setSequentialIdx(paragraphIdx);
      audio.play().catch(() => {
        // 播放失败：跳过本段，前进到下一段
        sequentialCursorRef.current = cursor + 1;
        playAtCursor();
      });
      audio.onended = () => {
        if (playTokenRef.current !== token) return;
        sequentialCursorRef.current = cursor + 1;
        playAtCursor();
      };
      audio.onerror = () => {
        if (playTokenRef.current !== token) return;
        sequentialCursorRef.current = cursor + 1;
        playAtCursor();
      };
    };

    playAtCursor();
  }, [isSequentialPlaying, isPaused, speechRate]);

  // 停止顺序播放（独立停止按钮，区别于暂停）
  const handleSequentialStop = useCallback(() => {
    stopAudio();
  }, [stopAudio]);

  const handleSynthesize = useCallback(async () => {
    const step3State = useStep3Store.getState();
    if (!step3State.scriptParagraphs?.length) { AppNotifier.warning("请先完成步骤3（解说文案）"); return; }
    console.log('[步骤4诊断] scriptParagraphs 数量=', step3State.scriptParagraphs.length, '首个=', JSON.stringify(step3State.scriptParagraphs[0]));
    setIsSynthesizing(true);
    try {
      // 统一执行入口：清空/快照/失效/执行/映射/版本提交/落盘全部由 runner 负责
      // 语速以 useStep4Store.speechRate 为准（入口可传 uiOverrides 覆盖）
      await runStep(4, { force: true });
    } finally {
      setIsSynthesizing(false);
    }
  }, []);

  // 单段配音：仅合成指定段落，立即更新 ttsResults 对应条目（不依赖全局 pipeline）
  // 语速 speechRate 只在合成时传给后端（Edge/豆包生效），播放端不变速
  const handleSingleSynthesize = useCallback(async (idx: number) => {
    const step3State = useStep3Store.getState();
    const step4State = useStep4Store.getState();
    const projectState = useProjectStore.getState();
    const p = step3State.scriptParagraphs?.[idx];
    // 判别联合三段式拦截：段落不存在 / 原声保留段（无解说词不应合成）/ 解说段空文案；
    // 三重守卫之后 p 收窄为 NarrationParagraph，下游 p.text 为必填 string 可安全读取
    if (!p) { AppNotifier.warning(`第 ${idx + 1} 段不存在`); return; }
    if (p.type === 'original_audio') { AppNotifier.info(`第 ${idx + 1} 段为原声保留段，无需配音`); return; }
    if (!p.text) { AppNotifier.warning(`第 ${idx + 1} 段没有文案`); return; }
    // 🛑 错就错：单段配音必须要有项目 ID，缺失时明确报错，不做兜底
    if (!projectState.projectId) { AppNotifier.warning('系统异常：未找到当前工程 ID'); return; }
    if (singleSynthIdx !== null) return; // 已有单段合成进行中
    setSingleSynthIdx(idx);
    stopAudio();
    // ✅ 身份键统一：段落主键 id 出生处即全局唯一，单段试听产物亦以 id 记
    const shotId = p.id;
    try {
      const result = await API.ai.runSingleTTS(projectState.projectId, {
        id: shotId,
        text: p.text,
        voiceId: step4State.ttsVoiceId || undefined,
        speechRate: step4State.speechRate ?? 1.0,
        pauseMs: step4State.pauseMs,
        provider: step4State.ttsEngine || 'edge',
        // 🎭 情绪语气 / 🔊 响度统一：单段重合成与批量同口径
        emotion: p.emotion,
        emotionProsody: step4State.emotionProsody,
        emotionStrength: step4State.emotionStrength,
        loudnessNorm: step4State.loudnessNorm,
      });
      const audioPath = result?.audioPath || '';
      // 本地绝对路径 → magic://local/ URL 供 Audio 标签播放
      let audioUrl = audioPath;
      if (audioUrl && !audioUrl.startsWith('http') && !audioUrl.startsWith('magic://')) {
        audioUrl = `magic://local/${audioUrl.replace(/\\/g, '/')}`;
      }
      const entry = {
        id: shotId,
        shotId,
        audioUrl,
        duration: p.duration || 0,
        _failed: !audioPath,
        _error: !audioPath ? (result?.error || '合成失败') : '',
      };
      const cur = useStep4Store.getState().ttsResults || [];
      const idxIn = cur.findIndex((r: any) => r.id === shotId);
      const next = idxIn >= 0 ? cur.map((r: any, i: number) => (i === idxIn ? entry : r)) : [...cur, entry];
      useStep4Store.getState().setTtsResults(next);
      if (!audioPath) AppNotifier.error(`第 ${idx + 1} 段合成失败: ${result?.error || ''}`);
      if (audioPath) {
        // 🎫 阶段4：单段配音成功 = 产物4 被人工修订（rev4+1，步骤5 自动过期）
        void touchArtifact('4');
      } else {
        // 合成失败：不能认证为有效产物，只把步骤4/5 标为过期等待重跑
        void markArtifactsStale(['4', '5']);
      }
    } catch (err: any) {
      // 错就错：失败必须标记进结果列表，不让用户误以为成功
      const cur = useStep4Store.getState().ttsResults || [];
      const entry = { id: shotId, shotId, audioUrl: '', duration: p.duration || 0, _failed: true, _error: err?.message || '合成失败' };
      const idxIn = cur.findIndex((r: any) => r.id === shotId);
      const next = idxIn >= 0 ? cur.map((r: any, i: number) => (i === idxIn ? entry : r)) : [...cur, entry];
      useStep4Store.getState().setTtsResults(next);
      AppNotifier.error(`第 ${idx + 1} 段合成失败: ${err?.message || ''}`);
      void markArtifactsStale(['4', '5']);
    } finally {
      setSingleSynthIdx(null);
    }
  }, [speechRate, stopAudio, singleSynthIdx]);

  // isProcessing 只依赖步骤4自身的合成状态，不耦合全局 pipelineRunning
  // 避免其他步骤(如 step3 等 LLM 响应)running 时卡死步骤4的引擎/音色选择
  const isProcessing = isSynthesizing;
  const successCount = ttsResults.filter((r: any) => r.audioUrl && !r._failed).length;
  const failedCount = ttsResults.filter((r: any) => r._failed || !r.audioUrl).length;

  return (
    <StepTTSSynthesisView
      ttsEngine={ttsEngine} ttsVoiceId={ttsVoiceId} ttsResults={ttsResults}
      scriptParagraphs={scriptParagraphs} isProcessing={isProcessing}
      voices={VOICE_OPTIONS[ttsEngine] || []}
      speechRate={speechRate} pauseMs={pauseMs} voiceManual={voiceManual}
      pauseManual={pauseManual} pauseDefaultMs={pauseDefaultMs}
      emotionProsody={emotionProsody} emotionStrength={emotionStrength} loudnessNorm={loudnessNorm}
      personaName={STYLE_PERSONAS[stylePack.persona].name}
      previewingVoiceId={previewingVoiceId} playingIdx={playingIdx}
      successCount={successCount} failedCount={failedCount}
      singleSynthIdx={singleSynthIdx}
      isSequentialPlaying={isSequentialPlaying} sequentialIdx={sequentialIdx} isPaused={isPaused}
      onSetTtsEngine={handleSetEngine} onSetTtsVoiceId={handleSelectVoice}
      onSetSpeechRate={handleSetSpeechRate} onSelectPauseMs={handleSelectPause}
      onSetEmotionProsody={handleSetEmotionProsody} onSetEmotionStrength={handleSetEmotionStrength}
      onSetLoudnessNorm={handleSetLoudnessNorm}
      onResetVoiceFollow={handleResetVoiceFollow} onResetPauseFollow={handleResetPauseFollow}
      onPreview={handlePreview} onVoicePreview={handleVoicePreview} onSynthesize={handleSynthesize}
      onSingleSynthesize={handleSingleSynthesize}
      onOriginalAudioPreview={handleOriginalAudioPreview}
      onSequentialPlay={handleSequentialPlay} onSequentialStop={handleSequentialStop}
    />
  );
};
