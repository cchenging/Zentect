// 📁 路径：src/main/engine/voiceCatalog.ts
// 🎙️ 各 TTS 引擎的可用音色清单（主进程唯一来源）+ 旧项目失效音色回落。
//
// 背景：音色清单会随网关/模型变化（如微软已下线 zh-CN-XiaochenNeural）。
// 旧工程的段落/设置里仍存着已失效音色，重跑时网关要么 404、要么返回空音频，
// 整段配音直接失败。故合成前统一校验，不在清单内则回落该引擎默认音色并告警，
// 保证旧项目「重跑能出声」，而不是整段报错。

export interface VoiceOption {
  id: string;
  name: string;
  gender?: 'female' | 'male';
  locale?: string;
}

export type VoiceEngine = 'edge' | 'doubao' | 'kokoro';

/**
 * Edge 免费朗读网关音色（中文区，已实测可用）。
 * ⚠️ 勿加山东/四川/河南——那几个仅 Azure 付费语音服务提供，此网关会 404。
 */
export const EDGE_VOICES: ReadonlyArray<VoiceOption> = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zh-CN-YunxiNeural', name: '云希 (男)', gender: 'male', locale: 'zh-CN' },
  { id: 'zh-CN-YunyangNeural', name: '云扬 (男·新闻)', gender: 'male', locale: 'zh-CN' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zh-CN-YunjianNeural', name: '云健 (男·体育)', gender: 'male', locale: 'zh-CN' },
  // 🎭 风格包「东北大姐」推荐音色：微软官方东北官话女声
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '辽宁小北 (女·东北)', gender: 'female', locale: 'zh-CN-liaoning' },
  // 🗣 其他方言 / 地区口音
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '陕西小妮 (女·陕西)', gender: 'female', locale: 'zh-CN-shaanxi' },
  { id: 'zh-HK-HiuMaanNeural', name: '粤语晓曼 (女·粤语)', gender: 'female', locale: 'zh-HK' },
  { id: 'zh-HK-HiuGaaiNeural', name: '粤语晓佳 (女·粤语)', gender: 'female', locale: 'zh-HK' },
  { id: 'zh-HK-WanLungNeural', name: '粤语云龙 (男·粤语)', gender: 'male', locale: 'zh-HK' },
  { id: 'zh-TW-HsiaoChenNeural', name: '台湾晓臻 (女·台湾)', gender: 'female', locale: 'zh-TW' },
  { id: 'zh-TW-HsiaoYuNeural', name: '台湾晓雨 (女·台湾)', gender: 'female', locale: 'zh-TW' },
  { id: 'zh-TW-YunJheNeural', name: '台湾云哲 (男·台湾)', gender: 'male', locale: 'zh-TW' },
];

/** Edge 内部会用到的非中文音色（纯英文文案自动切换），必须视为合法 */
const EDGE_EXTRA_VALID_IDS = ['en-US-JennyNeural'];

/** 火山引擎大模型 TTS 音色 */
export const DOUBAO_VOICES: ReadonlyArray<VoiceOption> = [
  { id: 'zh_female_meilinvyou_saturn_bigtts', name: '美女主播 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zh_male_shaunglangxueke_moon_bigtts', name: '爽朗学科 (男)', gender: 'male', locale: 'zh-CN' },
  { id: 'zh_female_vv_uranus_bigtts', name: 'vv 女声', gender: 'female', locale: 'zh-CN' },
  { id: 'zh_male_dashu_saturn_bigtts', name: '大叔 (男)', gender: 'male', locale: 'zh-CN' },
];

/** Kokoro-82M 本地中文音色（官方 v1.0-zh 共 8 个，与 HF voices/*.pt 一一对应） */
export const KOKORO_VOICES: ReadonlyArray<VoiceOption> = [
  { id: 'zf_xiaobei', name: '小北 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zf_xiaoni', name: '小妮 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zf_xiaoxiao', name: '小小 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zf_xiaoyi', name: '小一 (女)', gender: 'female', locale: 'zh-CN' },
  { id: 'zm_yunjian', name: '云健 (男)', gender: 'male', locale: 'zh-CN' },
  { id: 'zm_yunxi', name: '云希 (男)', gender: 'male', locale: 'zh-CN' },
  { id: 'zm_yunxia', name: '云霞 (男)', gender: 'male', locale: 'zh-CN' },
  { id: 'zm_yunyang', name: '云扬 (男)', gender: 'male', locale: 'zh-CN' },
];

/** 各引擎默认音色（回落目标） */
export const DEFAULT_VOICE: Record<VoiceEngine, string> = {
  edge: 'zh-CN-XiaoxiaoNeural',
  doubao: 'zh_female_meilinvyou_saturn_bigtts',
  kokoro: 'zf_xiaobei',
};

/** 引擎对应的可选清单（供控制器/前端展示） */
export const VOICES_BY_ENGINE: Record<VoiceEngine, ReadonlyArray<VoiceOption>> = {
  edge: EDGE_VOICES,
  doubao: DOUBAO_VOICES,
  kokoro: KOKORO_VOICES,
};

/** 是否在清单内（Edge 的中文音色按白名单校验，非中文音色不做白名单——无法穷举且用户可自配） */
export function isKnownVoice(engine: VoiceEngine, voiceId: string | undefined): boolean {
  if (!voiceId) return false;
  const id = voiceId.trim();
  if (!id) return false;
  if (engine === 'edge') {
    if (EDGE_EXTRA_VALID_IDS.includes(id)) return true;
    if (EDGE_VOICES.some((v) => v.id === id)) return true;
    // zh-* 为已实测枚举的中文音色域：不在清单即视为失效（如已下线的 zh-CN-XiaochenNeural）
    return !/^zh-/i.test(id);
  }
  return VOICES_BY_ENGINE[engine].some((v) => v.id === id);
}

/**
 * 校验并回落：音色缺失或不在清单内 → 返回该引擎默认音色，并带上原请求值供调用方告警。
 * @returns voice 实际使用音色；fallbackFrom 仅在发生回落时存在
 */
export function resolveVoiceWithFallback(
  engine: VoiceEngine,
  voiceId?: string
): { voice: string; fallbackFrom?: string } {
  const requested = typeof voiceId === 'string' ? voiceId.trim() : '';
  if (!requested) return { voice: DEFAULT_VOICE[engine] };
  if (isKnownVoice(engine, requested)) return { voice: requested };
  return { voice: DEFAULT_VOICE[engine], fallbackFrom: requested };
}
