// 📁 路径：src/shared/utils/ttsDurationEstimate.ts
// ⏱️ TTS 配音时长估算（纯函数，无 IO）：步骤3 落库的唯一"配音预估"来源。
//
// 背景：scriptParagraphs.durationMs 是**画面时间槽**（步骤2 微切分 chunk 的真实时长，
// 一段 10~17s），与配音朗读时长（1~5s）不是同一个量。历史实现把二者混为一谈，
// 步骤4 日志按"真实配音 vs 画面槽"算偏差，实测 −150%~−700%，既掩盖真实 TTS 问题，
// 又让步骤5 在配音缺失时拿画面槽当目标时长（声画错位）。
// 故此处按「可读字数 ÷ 有效语速」单独估算配音时长，与画面槽并存、互不替代。
//
// 有效语速 = 语速(字/秒) × 停顿折扣 0.85：
// 语速是步骤3「写稿预算」口径（含标点停顿的期望值），实测 Edge 成品稳态约 4.3 字/秒；
// 以验收项目 31 段回归，0.85 折扣后估算偏差中位数 −3%、平均绝对偏差 8%，远优于不折扣的 −17%。

/** 缺省语速（字/秒）：与 ScriptGenStrategy 的历史默认值一致 */
export const DEFAULT_CHARS_PER_SEC = 4.5;

/** 标点停顿折扣：把"写稿预算语速"换算为"实际朗读语速" */
export const PAUSE_DISCOUNT = 0.85;

/**
 * 统计"会被读出来"的字数：剔除空白、标点、符号（它们只制造停顿，不占朗读时长）。
 * 保留数字/字母/汉字/日韩假名等一切文字字符。
 */
export function countSpeakableChars(text: string): number {
  if (!text) return 0;
  return (text.match(/[^\s\p{P}\p{S}]/gu) || []).length;
}

/**
 * 估算一段文案的配音时长（毫秒）。
 * @param text        文案（可含标点）
 * @param charsPerSec 写稿语速（字/秒）；非正/非法时回退 DEFAULT_CHARS_PER_SEC
 * @returns 估算毫秒；无可读字数返回 0（由调用方决定是否落字段，不伪造）
 */
export function estimateTtsDurationMs(text: string, charsPerSec: number): number {
  const chars = countSpeakableChars(text);
  if (chars === 0) return 0;
  const budgetRate = Number.isFinite(charsPerSec) && charsPerSec > 0 ? charsPerSec : DEFAULT_CHARS_PER_SEC;
  const effectiveRate = budgetRate * PAUSE_DISCOUNT;
  // 下限 300ms：单字/短促应答（"嗯。"）在 TTS 里仍有起音与收尾，避免估算为 0 导致下游丢弃
  return Math.max(300, Math.round((chars / effectiveRate) * 1000));
}
