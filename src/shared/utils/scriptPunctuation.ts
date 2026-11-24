/**
 * 旁白标点归一（字幕卡 / 步骤4 TTS 共用口径）。
 *
 * 模型在旁白里会产出两类读起来"莫名其妙"的标点：
 * - 破折号「——」「—」：字幕卡上只剩一个悬空横线，TTS 也会读出异常长停顿；
 * - 冒号「：」「:」：旁白不是对话引导（如「翁月一梦炸了：咋不送警察局？」），TTS 会在这里硬停顿。
 * 这里统一归一为逗号停顿，并折叠重复标点、收敛片段首尾的悬空分隔标点。
 *
 * ⚠️ 只用于旁白（narration）文本；原声段是 ASR 台词，字幕必须与台词逐字一致，不得走此函数。
 *
 * @param input 旁白原文
 * @returns 归一后的旁白文本（空串原样返回）
 */
export function normalizeNarrationPunctuation(input: string): string {
  let t = String(input ?? '');
  if (!t) return t;

  // 保护数字里的冒号（如 12:30），避免被当成引导冒号误伤
  const timeTokens: string[] = [];
  t = t.replace(/\d+:\d+/g, (m) => {
    timeTokens.push(m);
    return `\u0001T${timeTokens.length - 1}\u0001`;
  });

  t = t.replace(/[—–]+/g, '，');
  t = t.replace(/[：:]/g, '，');
  // 折叠重复标点：连续逗号只留一个；句末标点前后的逗号直接删除
  t = t.replace(/[，,]{2,}/g, '，');
  t = t.replace(/([。！？!?])[，,]+/g, '$1');
  t = t.replace(/[，,]+([。！？!?])/g, '$1');
  // 片段首尾的悬空分隔标点：开头去掉，结尾收敛为一个合法停顿逗号
  t = t.replace(/^[，,、；;：:\s]+/, '');
  t = t.replace(/[，,、；;：:]+$/, '，');

  // 还原受保护的时间
  t = t.replace(/\u0001T(\d+)\u0001/g, (_m: string, i: string) => timeTokens[Number(i)] ?? '');
  return t;
}
