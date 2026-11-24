// Module: utils - 缓存指纹版本常量（集中管理，改动算法/参数口径时必须升级）
//
// 背景：L2 缓存目录形如 projects/{projectId}/nodes/{nodeId}/{assetType}/{stateHash}，
// stateHash = generateStateHash(版本, 媒体, 参数...)。旧实现把 'ffmpeg_v1' / 'audio_v1'
// 硬编码在调用点，改抽帧/分离算法时没人记得升级 → 旧缓存继续命中，改了代码却看不出效果。
// 这里统一收口：算法口径一变就升级常量，旧缓存自动失效（不需要手动删目录）。

/** 抽帧链路版本：ffmpeg 抽帧策略 / 缩放 / 时间对齐口径变化时升级 */
export const FRAMES_CACHE_VERSION = 'ffmpeg_v2';

/** 音轨分离链路版本：isolate 模型 / 计算模式 / 输出编码变化时升级 */
export const AUDIO_ISOLATE_CACHE_VERSION = 'audio_v2';
