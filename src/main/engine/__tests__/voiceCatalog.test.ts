// 📁 路径：src/main/engine/__tests__/voiceCatalog.test.ts
// 🛡 音色清单与旧项目失效音色回落（D 防御项回归护栏）
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_VOICE,
  EDGE_VOICES,
  isKnownVoice,
  resolveVoiceWithFallback,
} from '../voiceCatalog';

describe('Edge 音色校验', () => {
  it('清单内中文音色原样通过', () => {
    expect(isKnownVoice('edge', 'zh-CN-XiaoxiaoNeural')).toBe(true);
    expect(resolveVoiceWithFallback('edge', 'zh-CN-YunxiNeural')).toEqual({ voice: 'zh-CN-YunxiNeural' });
    expect(resolveVoiceWithFallback('edge', 'zh-HK-WanLungNeural')).toEqual({ voice: 'zh-HK-WanLungNeural' });
  });

  it('已下线音色（晓辰）回落默认并携带原值', () => {
    expect(isKnownVoice('edge', 'zh-CN-XiaochenNeural')).toBe(false);
    expect(resolveVoiceWithFallback('edge', 'zh-CN-XiaochenNeural')).toEqual({
      voice: DEFAULT_VOICE.edge,
      fallbackFrom: 'zh-CN-XiaochenNeural',
    });
  });

  it('非中文音色不做白名单校验（无法穷举，且用户可自配）', () => {
    expect(isKnownVoice('edge', 'en-US-AriaNeural')).toBe(true);
    expect(resolveVoiceWithFallback('edge', 'en-US-AriaNeural')).toEqual({ voice: 'en-US-AriaNeural' });
    // 内部英文兜底音色必须视为合法，避免英文文案被切回中文音色
    expect(isKnownVoice('edge', 'en-US-JennyNeural')).toBe(true);
  });

  it('音色缺失 → 直接默认，不产生回落告警', () => {
    expect(resolveVoiceWithFallback('edge', undefined)).toEqual({ voice: DEFAULT_VOICE.edge });
    expect(resolveVoiceWithFallback('edge', '   ')).toEqual({ voice: DEFAULT_VOICE.edge });
  });
});

describe('火山 / Kokoro 音色校验', () => {
  it('清单内通过、清单外回落默认', () => {
    expect(resolveVoiceWithFallback('doubao', 'zh_male_dashu_saturn_bigtts')).toEqual({ voice: 'zh_male_dashu_saturn_bigtts' });
    expect(resolveVoiceWithFallback('doubao', 'zh_male_removed_bigtts').fallbackFrom).toBe('zh_male_removed_bigtts');
    expect(resolveVoiceWithFallback('kokoro', 'zf_xiaoxiao')).toEqual({ voice: 'zf_xiaoxiao' });
    expect(resolveVoiceWithFallback('kokoro', 'zf_removed')).toEqual({
      voice: DEFAULT_VOICE.kokoro,
      fallbackFrom: 'zf_removed',
    });
  });

  it('默认音色必须在各自清单内（防止回落目标本身不可用）', () => {
    for (const engine of ['edge', 'doubao', 'kokoro'] as const) {
      expect(isKnownVoice(engine, DEFAULT_VOICE[engine])).toBe(true);
    }
    // 方言音色已接入清单，不可误删
    expect(EDGE_VOICES.some((v) => v.id === 'zh-CN-shaanxi-XiaoniNeural')).toBe(true);
  });
});
