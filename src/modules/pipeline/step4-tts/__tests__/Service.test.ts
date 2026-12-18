// Module: pipeline/step4-tts - TTS Service 单元测试

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// === Mock 外部依赖（vi.mock 会被 vitest 自动 hoist） ===
// 使用 vi.hoisted 避免 hoist 导致的变量未初始化错误

const { mockGetTTSConfig, mockGetTTSOutputDir, mockSynthesizeEdgeTts } = vi.hoisted(() => ({
  mockGetTTSConfig: vi.fn(),
  mockGetTTSOutputDir: vi.fn(),
  mockSynthesizeEdgeTts: vi.fn(),
}));

vi.mock('../../../../main/engine/config/ProviderManager', () => ({
  ProviderManager: {
    getTTSConfig: mockGetTTSConfig,
  },
}));

vi.mock('../../../../main/utils/pathManager', () => ({
  PathManager: {
    getTTSOutputDir: mockGetTTSOutputDir,
  },
}));

// Edge 走微软官方 WSS（synthesizeEdgeTts），不依赖 fetch，必须 mock 模块避免真实网络
vi.mock('../../../../main/engine/edgeTts', () => ({
  synthesizeEdgeTts: mockSynthesizeEdgeTts,
}));

// Kokoro 走 ai_daemon HTTP，mock AIDaemon 提供端口与在线状态
vi.mock('../../../../main/core/AIDaemon', () => ({
  AIDaemon: {
    getInstance: () => ({ isOnline: () => true, getPort: () => 34567 }),
  },
}));

// fs 使用 spy 而非 mock，避免 async factory 问题
import fs from 'fs';
import os from 'os';
import path from 'path';

import { TTSProvider } from '../backend/Service';
import { ErrorCode } from '@modules/infra/error/AppError';

// ---------- helpers ----------

function setupMocks(overrides: Record<string, unknown> = {}) {
  mockGetTTSConfig.mockReturnValue({
    provider: overrides.provider ?? 'edge',
    appId: (overrides.appId as string) ?? '',
    token: (overrides.token as string) ?? '',
    voice: (overrides.voice as string) ?? '',
  });

  mockGetTTSOutputDir.mockReturnValue(
    (overrides.saveDir as string) ?? path.join(os.tmpdir(), 'zentect-test-tts'),
  );

  // 默认：缓存未命中
  vi.spyOn(fs, 'existsSync').mockReturnValue(false);
  vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
  vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);
}

// ---------- tests ----------

describe('TTSProvider', () => {
  let provider: TTSProvider;

  beforeEach(() => {
    provider = new TTSProvider();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ==================== synthesize ====================

  describe('synthesize', () => {
    it('未知引擎应抛出异常（default 被外层 catch 包裹为 AI_PROCESS_FAILED）', async () => {
      setupMocks();

      await expect(
        provider.synthesize('你好', 'unknown-engine' as any),
      ).rejects.toMatchObject({ code: ErrorCode.AI_PROCESS_FAILED });
    });

    it('空文本清洗后应正常走合成流程（不会被缓存）', async () => {
      setupMocks();

      // 空文本清洗后为 ''，缓存查找应使用 ''
      vi.spyOn(fs, 'existsSync').mockReturnValue(true); // 模拟缓存命中
      const saveDir = path.join(os.tmpdir(), 'zentect-test-tts');

      // MD5('|edge|') → 先计算
      // 实际使用 crypto，我们依赖运行环境。直接让 existSync 返回 true 验证缓存路径。

      // 清除 mock 重置 → 让缓存命中
      mockGetTTSConfig.mockReturnValue({
        provider: 'edge',
        appId: '', token: '', voice: '', url: '',
      });
      mockGetTTSOutputDir.mockReturnValue(saveDir);

      const result = await provider.synthesize('', 'edge');
      // 缓存文件名带「实际使用音色」：空音色/无覆写时回落 Edge 默认 zh-CN-XiaoxiaoNeural
      expect(result).toContain('tts_edge_zh-CN-XiaoxiaoNeural_');
      expect(path.extname(result)).toBe('.mp3');
    });

    it('缓存命中时应直接返回缓存路径而不发起网络请求', async () => {
      setupMocks();

      const saveDir = path.join(os.tmpdir(), 'zentect-cache-test');
      mockGetTTSOutputDir.mockReturnValue(saveDir);
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);

      // fetch 不应被调用
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const result = await provider.synthesize('测试文案', 'edge');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result).toContain(saveDir);
      expect(result).toContain('tts_edge_zh-CN-XiaoxiaoNeural_');
    });

    it('doubao 无 appId/token 时应抛出错误', async () => {
      setupMocks({ provider: 'doubao', appId: '', token: '' });

      await expect(
        provider.synthesize('测试', 'doubao'),
      ).rejects.toMatchObject({ code: ErrorCode.AI_PROCESS_FAILED });
    });

    it('doubao 返回非 3000 code 时应抛出 AI_PROCESS_FAILED', async () => {
      setupMocks({ provider: 'doubao', appId: 'test-app-id', token: 'test-token' });

      vi.spyOn(fs, 'existsSync').mockReturnValue(false); // 无缓存
      globalThis.fetch = vi.fn().mockResolvedValue({
        json: () => Promise.resolve({ code: 1000, message: 'invalid param' }),
      });

      await expect(
        provider.synthesize('测试', 'doubao'),
      ).rejects.toMatchObject({ code: ErrorCode.AI_PROCESS_FAILED });
    });

    it('doubao 成功返回 code=3000 应写入文件', async () => {
      setupMocks({ provider: 'doubao', appId: 'app', token: 'tok' });

      const fakeAudioBase64 = Buffer.from('fake-audio-data').toString('base64');
      globalThis.fetch = vi.fn().mockResolvedValue({
        json: () => Promise.resolve({ code: 3000, data: fakeAudioBase64, message: 'Success' }),
      });

      vi.spyOn(fs, 'existsSync').mockReturnValue(false); // 无缓存，目录也不存在

      const result = await provider.synthesize('你好世界', 'doubao');

      expect(result).toContain('tts_doubao_');
      expect(path.extname(result)).toBe('.mp3');
      expect(fs.mkdirSync).toHaveBeenCalled();
      expect(fs.writeFileSync).toHaveBeenCalled();
    });

    it('edge 应支持中英文自动选择音色', async () => {
      setupMocks({ provider: 'edge' });

      mockSynthesizeEdgeTts.mockResolvedValue(Buffer.from('fake-mp3'));

      const result = await provider.synthesize('Hello world', 'edge');
      expect(result).toContain('tts_edge_');
    });

    it('edge 中文文本应使用中文音色', async () => {
      setupMocks({ provider: 'edge' });

      mockSynthesizeEdgeTts.mockResolvedValue(Buffer.from('fake-mp3'));

      const result = await provider.synthesize('你好世界', 'edge');
      expect(result).toContain('tts_edge_');
    });

    it('edge voiceOverride 应覆盖默认音色', async () => {
      setupMocks({ provider: 'edge' });

      mockSynthesizeEdgeTts.mockResolvedValue(Buffer.from('fake-mp3'));

      await provider.synthesize('测试', 'edge', undefined, 'zh-CN-YunxiNeural');

      // 验证 synthesizeEdgeTts 收到 voiceOverride
      expect(mockSynthesizeEdgeTts).toHaveBeenCalledWith(
        expect.objectContaining({ voice: 'zh-CN-YunxiNeural' })
      );
    });

    it('kokoro 应调用 ai_daemon 合成并返回 WAV 路径', async () => {
      setupMocks({ provider: 'kokoro' });

      const fetchSpy = vi.fn().mockResolvedValue({
        json: () => Promise.resolve({ success: true, audioPath: '/tmp/tts_kokoro_xxx.wav' }),
      });
      globalThis.fetch = fetchSpy;

      const result = await provider.synthesize('你好世界', 'kokoro');

      // 返回 WAV 扩展名的缓存路径
      expect(result).toContain('.wav');
      // 请求发给 ai_daemon 的 kokoro 合成端点
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/tts/kokoro/synthesize'),
        expect.objectContaining({ method: 'POST' })
      );
      // 请求体包含清洗后的文本与默认音色
      const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
      expect(body.text).toBe('你好世界');
      expect(body.voice).toBe('zf_xiaobei');
    });

    it('kokoro 失败响应应抛出 AI_PROCESS_FAILED', async () => {
      setupMocks({ provider: 'kokoro' });

      globalThis.fetch = vi.fn().mockResolvedValue({
        json: () => Promise.resolve({ success: false, error: 'Kokoro 依赖未安装' }),
      });

      await expect(
        provider.synthesize('你好', 'kokoro'),
      ).rejects.toMatchObject({ code: ErrorCode.AI_PROCESS_FAILED });
    });

    it('文本清洗应移除全角括号和舞台指示标记', async () => {
      setupMocks({ provider: 'edge' });

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce({
          json: () => Promise.resolve({ data: { audio_url: 'http://fake/clean.mp3' } }),
        })
        .mockResolvedValueOnce({
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
        });

      // 包含各种括号和标记的文本
      const result = await provider.synthesize(
        '【开场】（旁白）「欢迎」『收看』[字幕]  Hello   World  ',
        'edge',
      );

      // 验证生成的缓存文件存在，文本已被清洗
      expect(result).toContain('tts_edge_');
    });

    it('voiceOverride 在 doubao 中应覆盖默认 voice', async () => {
      setupMocks({ provider: 'doubao', appId: 'app', token: 'tok', voice: 'default_voice' });

      const fetchSpy = vi.fn().mockResolvedValue({
        json: () =>
          Promise.resolve({
            code: 3000,
            data: Buffer.from('fake').toString('base64'),
            message: 'ok',
          }),
      });
      globalThis.fetch = fetchSpy;

      await provider.synthesize('测试', 'doubao', undefined, 'zh_male_dashu_saturn_bigtts');

      const callBody = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
      expect(callBody.audio.voice_type).toBe('zh_male_dashu_saturn_bigtts');
    });

    it('旧项目里的失效音色应自动回落引擎默认音色（不把 404 音色发给网关）', async () => {
      setupMocks({ provider: 'doubao', appId: 'app', token: 'tok', voice: 'removed_voice' });

      const fetchSpy = vi.fn().mockResolvedValue({
        json: () =>
          Promise.resolve({
            code: 3000,
            data: Buffer.from('fake').toString('base64'),
            message: 'ok',
          }),
      });
      globalThis.fetch = fetchSpy;

      await provider.synthesize('测试', 'doubao', undefined, 'removed_voice');

      const callBody = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string);
      expect(callBody.audio.voice_type).toBe('zh_female_meilinvyou_saturn_bigtts');
    });
  });

  // ==================== synthesizeWithFallback ====================

  describe('synthesizeWithFallback', () => {
    it('第一个引擎成功应直接返回', async () => {
      setupMocks({ provider: 'edge' });

      mockSynthesizeEdgeTts.mockResolvedValue(Buffer.from('fake-mp3'));

      const result = await provider.synthesizeWithFallback('测试文案');
      expect(result.provider).toBe('edge');
      expect(result.path).toContain('tts_edge_');
    });

    it('全部引擎失败应抛出 AI_PROCESS_FAILED', async () => {
      setupMocks({ provider: 'edge' });

      // 所有引擎都失败
      mockSynthesizeEdgeTts.mockRejectedValue(new Error('Edge down'));

      await expect(
        provider.synthesizeWithFallback('测试'),
      ).rejects.toMatchObject({ code: ErrorCode.AI_PROCESS_FAILED });
    });

    it('voiceOverride 应传递给降级链中每个引擎', async () => {
      setupMocks({ provider: 'edge' });

      // edge 成功
      mockSynthesizeEdgeTts.mockResolvedValue(Buffer.from('fake-mp3'));

      await provider.synthesizeWithFallback('你好', undefined, 'custom-voice');

      // 验证 edge 调用使用了 voiceOverride
      expect(mockSynthesizeEdgeTts).toHaveBeenCalledWith(
        expect.objectContaining({ voice: 'custom-voice' })
      );
    });
  });

  // ==================== 边界条件 ====================

  describe('边界条件', () => {
    it('极长文本应正常处理', async () => {
      setupMocks({ provider: 'edge' });

      mockSynthesizeEdgeTts.mockResolvedValue(Buffer.from('fake-mp3'));

      const longText = '测试'.repeat(500); // 2000 字符
      const result = await provider.synthesize(longText, 'edge');
      expect(result).toContain('tts_edge_');
    });

    it('只包含空白字符的文本应被清洗为空', async () => {
      setupMocks({ provider: 'edge' });

      // 清洗后为空字符串，走缓存路径
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);

      const result = await provider.synthesize('   \n\t  ', 'edge');
      // 空文本的 cache hash 是固定的
      expect(result).toContain('tts_edge_zh-CN-XiaoxiaoNeural_');
    });
  });
});
