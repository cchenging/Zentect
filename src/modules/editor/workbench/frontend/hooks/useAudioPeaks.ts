// Module: editor/workbench/frontend/hooks/useAudioPeaks
// 真实音频峰值：WAV 走 Range 区间采样（长素材不整段解码），其它格式走 8kHz OfflineAudioContext。
// 结果按音频路径缓存，切页签 / 重渲染不重复解码。

import { useEffect, useState } from 'react';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';

const peaksCache = new Map<string, Float32Array>();
const pendingCache = new Map<string, Promise<Float32Array | null>>();

const WAV_HEADER_BYTES = 64 * 1024;
/** 长 WAV 分窗采样：64 个窗口 × 256KB ≈ 16MB 读取，足以画出整条波形 */
const WAV_WINDOWS = 64;
const WAV_WINDOW_BYTES = 256 * 1024;

async function fetchRange(url: string, start: number, end: number): Promise<ArrayBuffer | null> {
  const res = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    cache: 'no-store',
  });
  if (res.status !== 206) {
    try {
      await res.body?.cancel();
    } catch {
      /* noop */
    }
    return null;
  }
  return res.arrayBuffer();
}

function readChunkId(dv: DataView, offset: number): string {
  return String.fromCharCode(
    dv.getUint8(offset),
    dv.getUint8(offset + 1),
    dv.getUint8(offset + 2),
    dv.getUint8(offset + 3),
  );
}

/**
 * WAV 波形：只读 64KB 头 + 64 段 256KB 数据，避免把 47 分钟 WAV（约 500MB）
 * 整段解码成 GB 级 PCM。峰值按窗口固定槽位写入，失败窗口留空也不会错位。
 */
async function readWavRangePeaks(url: string, bins: number): Promise<Float32Array | null> {
  const headRes = await fetch(url, {
    headers: { Range: `bytes=0-${WAV_HEADER_BYTES - 1}` },
    cache: 'no-store',
  });
  if (headRes.status !== 206) {
    try {
      await headRes.body?.cancel();
    } catch {
      /* noop */
    }
    return null;
  }
  const totalSize = Number((headRes.headers.get('content-range') || '').split('/')[1] || 0);
  const head = await headRes.arrayBuffer();
  if (!totalSize || head.byteLength < 44) return null;
  // 小文件直接整段解码更准；区间采样只用于长素材
  if (totalSize < 64 * 1024 * 1024) return null;

  const dv = new DataView(head);
  if (readChunkId(dv, 0) !== 'RIFF' || readChunkId(dv, 8) !== 'WAVE') return null;

  let offset = 12;
  let format = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= head.byteLength) {
    const id = readChunkId(dv, offset);
    const size = dv.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      const f = offset + 8;
      if (f + 16 > head.byteLength) break;
      format = dv.getUint16(f, true);
      channels = dv.getUint16(f + 2, true);
      bitsPerSample = dv.getUint16(f + 14, true);
      if (format === 0xfffe && f + 26 <= head.byteLength) {
        // WAVE_FORMAT_EXTENSIBLE：真实格式在 SubFormat GUID 的前两字节
        format = dv.getUint16(f + 24, true);
      }
    } else if (id === 'data') {
      dataStart = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size & 1);
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * channels;
  if (!channels || !bytesPerSample || frameSize <= 0) return null;
  if (bitsPerSample !== 8 && bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 32) return null;
  if (format !== 1 && format !== 3) return null;
  if (format === 3 && bitsPerSample !== 32) return null;
  if (dataStart < 0) return null;
  if (dataSize <= 0 || dataStart + dataSize > totalSize) dataSize = totalSize - dataStart;
  const totalFrames = Math.floor(dataSize / frameSize);
  if (totalFrames <= 0) return null;

  const out = new Float32Array(bins);
  const segsPerWindow = Math.max(1, Math.floor(bins / WAV_WINDOWS));
  for (let wi = 0; wi < WAV_WINDOWS; wi += 1) {
    const baseIdx = wi * segsPerWindow;
    if (baseIdx >= bins) break;
    const startFrame = Math.floor((wi / WAV_WINDOWS) * totalFrames);
    const maxFrames = Math.floor(WAV_WINDOW_BYTES / frameSize);
    const frames = Math.min(maxFrames, totalFrames - startFrame);
    if (frames <= 0) break;
    const byteStart = dataStart + startFrame * frameSize;
    const buf = await fetchRange(url, byteStart, byteStart + frames * frameSize - 1);
    if (!buf) continue;
    const bdv = new DataView(buf);
    const segFrames = Math.max(1, Math.floor(frames / segsPerWindow));
    const segCount = Math.max(1, Math.floor(frames / segFrames));
    for (let s = 0; s < segCount && baseIdx + s < bins; s += 1) {
      let peak = 0;
      const from = s * segFrames;
      const to = Math.min(frames, (s + 1) * segFrames);
      for (let f = from; f < to; f += 1) {
        const p = f * frameSize;
        let v = 0;
        if (format === 3) {
          v = Math.abs(bdv.getFloat32(p, true));
          if (!Number.isFinite(v)) v = 0;
        } else if (bytesPerSample === 1) {
          v = Math.abs(bdv.getUint8(p) - 128) / 128;
        } else if (bytesPerSample === 2) {
          v = Math.abs(bdv.getInt16(p, true)) / 32768;
        } else if (bytesPerSample === 3) {
          let val = bdv.getUint8(p) | (bdv.getUint8(p + 1) << 8) | (bdv.getUint8(p + 2) << 16);
          if (val & 0x800000) val -= 0x1000000;
          v = Math.abs(val) / 8388608;
        } else {
          v = Math.abs(bdv.getInt32(p, true)) / 2147483648;
        }
        if (v > peak) peak = v;
      }
      out[baseIdx + s] = peak;
    }
  }

  let max = 0.0001;
  for (let i = 0; i < bins; i += 1) if (out[i] > max) max = out[i];
  for (let i = 0; i < bins; i += 1) out[i] /= max;
  return out;
}

async function decodePeaks(path: string, bins: number): Promise<Float32Array | null> {
  const url = getSafeMediaUrl(path);
  if (!url) return null;

  const lower = path.toLowerCase();
  if (lower.endsWith('.wav') || lower.includes('.wav?')) {
    try {
      const wavPeaks = await readWavRangePeaks(url, bins);
      if (wavPeaks) return wavPeaks;
    } catch {
      /* 解析失败时回退到整段解码 */
    }
  }

  const res = await fetch(url);
  if (!res.ok) return null;
  // 超长素材整段解码会展开成数 GB PCM；体积过大直接降级为基线。
  const size = Number(res.headers.get('content-length') || 0);
  if (size > 300 * 1024 * 1024) return null;
  const buffer = await res.arrayBuffer();
  // 用 8kHz 的 OfflineAudioContext 解码：decodeAudioData 会自动重采样，
  // 47 分钟素材的 PCM 从约 1GB 降到约 180MB，时间线才有真实波形。
  const OAC: typeof OfflineAudioContext =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (!OAC) return null;
  const ctx = new OAC(1, 1, 8000);
  const audio = await ctx.decodeAudioData(buffer);
  const data = audio.getChannelData(0);
  const effectiveBins = Math.max(1, Math.min(bins, data.length));
  const out = new Float32Array(effectiveBins);
  const block = Math.max(1, Math.floor(data.length / effectiveBins));
  let max = 0.0001;
  for (let i = 0; i < effectiveBins; i += 1) {
    const start = i * block;
    const end = Math.min(data.length, start + block);
    let peak = 0;
    for (let j = start; j < end; j += 1) {
      const v = Math.abs(data[j]);
      if (v > peak) peak = v;
    }
    out[i] = peak;
    if (peak > max) max = peak;
  }
  for (let i = 0; i < effectiveBins; i += 1) out[i] /= max;
  return out;
}

export function getCachedAudioPeaks(path?: string | null): Float32Array | null {
  return path ? peaksCache.get(path) ?? null : null;
}

/** 命令式加载入口：Canvas 时间线一次取多条音轨峰值，不依赖 Hook 数量 */
export function loadAudioPeaks(path: string, bins = 480): Promise<Float32Array | null> {
  const cached = peaksCache.get(path);
  if (cached) return Promise.resolve(cached);

  const key = `${path}|${bins}`;
  let task = pendingCache.get(key);
  if (!task) {
    task = decodePeaks(path, bins)
      .then((result) => {
        if (result) peaksCache.set(path, result);
        return result;
      })
      .catch(() => null)
      .finally(() => pendingCache.delete(key));
    pendingCache.set(key, task);
  }
  return task;
}

export function useAudioPeaks(path: string | null | undefined, bins = 480): Float32Array | null {
  const [peaks, setPeaks] = useState<Float32Array | null>(() => getCachedAudioPeaks(path));

  useEffect(() => {
    if (!path) {
      setPeaks(null);
      return;
    }
    const cached = getCachedAudioPeaks(path);
    if (cached) {
      setPeaks(cached);
      return;
    }

    let alive = true;
    loadAudioPeaks(path, bins).then((result) => {
      if (alive) setPeaks(result);
    });

    return () => {
      alive = false;
    };
  }, [path, bins]);

  return peaks;
}

export default useAudioPeaks;
