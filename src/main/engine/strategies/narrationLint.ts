/**
 * 🧹 解说文案通用体检 + 确定性修复（纯函数）
 *
 * 只做两类事：
 * 1. 确定性修复（不调 LLM）：段末悬空分隔标点、角色本名漏字/错字；
 * 2. 指标与违规清单：名字密度、句长单调、超长、语义重复、结尾偏弱、倒叙缺锚点。
 *
 * 边界：原声段（type=original_audio / keepOriginalAudio）是 ASR 逐字稿，一律跳过，绝不改写。
 */
import type { NarrationProfile } from './narrationProfile';

export interface LintShot {
  id?: string;
  shotId?: string;
  text?: string;
  cleanText?: string;
  type?: string;
  keepOriginalAudio?: boolean;
  startMs?: number;
  durationMs?: number;
}

export type LintCode =
  | 'NAME_REPEAT'
  | 'NAME_DENSITY'
  | 'LEN_MONOTONY'
  | 'LEN_OVERFLOW'
  | 'DUP_NGRAM'
  | 'TAIL_SEPARATOR'
  | 'NAME_TYPO'
  | 'BRIDGE_MISSING'
  | 'ENDING_WEAK';

export interface LintViolation {
  code: LintCode;
  segmentId: string;
  message: string;
}

export interface LintMetrics {
  segments: number;
  narration: number;
  chars: number;
  nameMentions: number;
  nameDensity: number;
  pronounRatio: number;
  p50Len: number;
  maxLen: number;
  shortRatio: number;
  maxShortRun: number;
  dupPairs: number;
  tailSeparators: number;
}

export interface LintReport {
  metrics: LintMetrics;
  violations: LintViolation[];
}

export interface DeterministicFix {
  id: string;
  reason: 'TAIL_SEPARATOR' | 'NAME_TYPO';
  before: string;
  after: string;
}

export interface FixResult {
  fixes: DeterministicFix[];
  nameTypos: number;
  tailSeparators: number;
}

const PARTICLE_BLOCKLIST = new Set('的了着过和与及或在是从向对把被将给跟同也都还就才又却已正刚很更最不没别'.split(''));
const ANCHOR_RE = /(而这一切|早在|原来|时间|回到|五年前|十年前|此前|当初|那天|那一年|故事要|要从|倒回|追溯到)/;
// 「待续」口径：除显式预告词外，也认「未解状态」的陈述式钩子（还没露面/尚未交代/究竟…），
// 否则「可那支口红的主人还没露面。」这种合格钩子会被判成 ENDING_WEAK（实测误报）。
const NEXT_EPISODE_RE = /(下一集|下集|预告|还没|尚未|没露面|没出现|没现身|未现身|等着|好戏|接下来|未完待续|究竟|到底|真相)/;
const TAKEAWAY_RE = /(所以|因此|结论|记住|说到底|意味着|真正的|下次)/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNarration(s: LintShot): boolean {
  if (s?.keepOriginalAudio === true || s?.type === 'original_audio') return false;
  return String(s?.text || '').trim().length > 0;
}

function segId(s: LintShot, idx: number): string {
  return String(s?.id || s?.shotId || `idx_${idx}`);
}

/** 角色本名清洗：去空、去占位编号、至少 2 字 */
export function resolveRoleNames(roleNames?: string[]): string[] {
  if (!Array.isArray(roleNames)) return [];
  return Array.from(new Set(
    roleNames
      .map((n) => String(n || '').trim())
      .filter((n) => n.length >= 2 && !/^角色[_\-]?\d+$/.test(n)),
  ));
}

function countOccurrences(text: string, sub: string): number {
  if (!sub) return 0;
  return text.split(sub).length - 1;
}

function visibleChars(text: string): number {
  return String(text || '').replace(/\s+/g, '').length;
}

function normalizeForDup(text: string): string {
  return String(text || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
}

function bigrams(text: string): Set<string> {
  const s = normalizeForDup(text);
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 确定性修复：悬空分隔标点 + 本名漏字/错字。
 * 只在「可判定」时改写：名字长度 ≥3、被替换字不是常见虚词、且该前缀不是另一合法本名的前缀。
 */
export function applyDeterministicFixes(
  shots: LintShot[],
  roleNames?: string[],
): FixResult {
  const names = resolveRoleNames(roleNames);
  const result: FixResult = { fixes: [], nameTypos: 0, tailSeparators: 0 };

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    if (!isNarration(shot)) continue;
    const before = String(shot.text || '');
    let text = before;

    for (const name of names) {
      if (name.length < 3) continue;
      const last = name.slice(-1);
      const prefix = name.slice(0, -1);
      // 前缀若是另一合法本名的开头，跳过（避免把短名扩成长名）
      if (names.some((other) => other !== name && other.startsWith(prefix))) continue;
      const re = new RegExp(`${escapeRegExp(prefix)}(?!${escapeRegExp(last)})([\\u4e00-\\u9fa5])`, 'g');
      text = text.replace(re, (whole, ch: string) => {
        if (PARTICLE_BLOCKLIST.has(ch)) return whole;
        result.nameTypos++;
        return name;
      });
    }
    const stripped = text.replace(/[，、；：,;:\s]+$/u, '');
    const tailFixed = stripped !== text && stripped.length > 0;
    if (tailFixed) {
      result.tailSeparators++;
      text = stripped;
    }

    if (text !== before) {
      shot.text = text;
      if (typeof shot.cleanText === 'string' && shot.cleanText) {
        // cleanText 与 text 同源，按同样规则同步，避免 TTS 仍读到旧标点/错字
        let cleaned = shot.cleanText;
        for (const name of names) {
          if (name.length < 3) continue;
          const last = name.slice(-1);
          const prefix = name.slice(0, -1);
          if (names.some((other) => other !== name && other.startsWith(prefix))) continue;
          cleaned = cleaned.replace(
            new RegExp(`${escapeRegExp(prefix)}(?!${escapeRegExp(last)})([\\u4e00-\\u9fa5])`, 'g'),
            (whole, ch: string) => (PARTICLE_BLOCKLIST.has(ch) ? whole : name),
          );
        }
        const cleanedStripped = cleaned.replace(/[，、；：,;:\s]+$/u, '');
        shot.cleanText = cleanedStripped || cleaned;
      }
      result.fixes.push({
        id: segId(shot, i),
        reason: tailFixed ? 'TAIL_SEPARATOR' : 'NAME_TYPO',
        before,
        after: text,
      });
    }
  }

  return result;
}

/**
 * 体检：只读，不改文案。
 * @param shots 段落数组
 * @param profile 体裁档案
 * @param roleNames 角色本名清单（用于名字密度统计）
 */
export function lintNarration(
  shots: LintShot[],
  profile: NarrationProfile,
  roleNames?: string[],
): LintReport {
  const names = resolveRoleNames(roleNames);
  const violations: LintViolation[] = [];
  const narration = shots.map((s, i) => ({ s, i })).filter(({ s }) => isNarration(s));
  const texts = narration.map(({ s }) => String(s.text || ''));
  const chars = texts.reduce((sum, t) => sum + visibleChars(t), 0);

  let nameMentions = 0;
  let pronounCount = 0;
  let tailSeparators = 0;
  const lens: number[] = [];
  for (let k = 0; k < narration.length; k++) {
    const { s, i } = narration[k];
    const text = texts[k];
    const id = segId(s, i);
    lens.push(visibleChars(text));
    pronounCount += (text.match(/[她他它]/g) || []).length;
    if (/[，、；：,;:]\s*$/u.test(text)) tailSeparators++;

    for (const name of names) {
      const n = countOccurrences(text, name);
      nameMentions += n;
      if (n > 1) {
        violations.push({ code: 'NAME_REPEAT', segmentId: id, message: `本名「${name}」同段出现 ${n} 次` });
      }
    }
    if (visibleChars(text) > profile.maxSentenceChars + 4) {
      violations.push({
        code: 'LEN_OVERFLOW',
        segmentId: id,
        message: `单段 ${visibleChars(text)} 字 > 上限 ${profile.maxSentenceChars} 字（+4 容差）`,
      });
    }
  }

  const nameDensity = chars > 0 ? Number(((nameMentions / chars) * 100).toFixed(2)) : 0;
  if (nameDensity > profile.nameBudgetPer100) {
    violations.push({
      code: 'NAME_DENSITY',
      segmentId: '*',
      message: `本名密度 ${nameDensity}/100 字 > 预算 ${profile.nameBudgetPer100}`,
    });
  }

  const sorted = [...lens].sort((a, b) => a - b);
  const p50Len = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
  const maxLen = sorted.length ? sorted[sorted.length - 1] : 0;
  const shortThreshold = Math.max(12, Math.round(profile.maxSentenceChars * 0.55));
  const shortRatio = lens.length ? Number((lens.filter((n) => n <= shortThreshold).length / lens.length).toFixed(2)) : 0;

  let maxShortRun = 0;
  let run = 0;
  for (const n of lens) {
    if (n <= shortThreshold) {
      run++;
      maxShortRun = Math.max(maxShortRun, run);
    } else {
      run = 0;
    }
  }
  if (profile.longSentenceMin > 0 && maxShortRun >= 3) {
    violations.push({
      code: 'LEN_MONOTONY',
      segmentId: '*',
      message: `连续 ${maxShortRun} 段都在 ${shortThreshold} 字以内；要求每 4 段至少 1 段 ${profile.longSentenceMin}~${profile.maxSentenceChars} 字`,
    });
  }

  // 语义重复：8 段窗口内字 bigram Jaccard ≥ 0.55。
  // 与 narrationRepair 的去重守卫（0.60）形成「体检阈值 < 守卫阈值」的一致边界：
  // 守卫只放行 <0.60 的候选，体检报 <0.55 的，二者对齐后「守卫放行的 = 体检不报的」。
  // 0.45 会误报：短句共用主语/介词时 bigram 天然重叠，实测 47%~50% 多为共享短语而非复述。
  let dupPairs = 0;
  for (let a = 0; a < texts.length; a++) {
    if (normalizeForDup(texts[a]).length < 8) continue;
    const ga = bigrams(texts[a]);
    for (let b = a + 1; b < Math.min(texts.length, a + 8); b++) {
      if (normalizeForDup(texts[b]).length < 8) continue;
      const sim = jaccard(ga, bigrams(texts[b]));
      if (sim < 0.55) continue;
      dupPairs++;
      if (dupPairs <= 5) {
        violations.push({
          code: 'DUP_NGRAM',
          segmentId: segId(narration[b].s, narration[b].i),
          message: `与 ${segId(narration[a].s, narration[a].i)} 语义重合度 ${(sim * 100).toFixed(0)}%`,
        });
      }
    }
  }

  // 结尾：按体裁策略判断是否有具体落点
  if (narration.length > 0) {
    const tail = narration.slice(-2);
    const joined = tail.map(({ s }) => String(s.text || '')).join(' ');
    const hasQuestion = /[？?]/.test(joined);
    const ok = profile.endingStrategy === 'next_episode'
      ? (NEXT_EPISODE_RE.test(joined) || hasQuestion)
      : profile.endingStrategy === 'takeaway'
        ? (TAKEAWAY_RE.test(joined) || hasQuestion)
        : true;
    if (!ok) {
      const { s, i } = tail[tail.length - 1];
      violations.push({
        code: 'ENDING_WEAK',
        segmentId: segId(s, i),
        message: `结尾未落到「${profile.endingStrategy}」要求的具体钩子/结论`,
      });
    }
  }

  // 倒叙：源时间回跳 > 30s 且回跳后的段落没有时间锚点
  for (let k = 1; k < narration.length; k++) {
    const prev = narration[k - 1].s;
    const cur = narration[k].s;
    const prevMs = Number(prev?.startMs);
    const curMs = Number(cur?.startMs);
    if (!Number.isFinite(prevMs) || !Number.isFinite(curMs)) continue;
    if (prevMs - curMs <= 30000) continue;
    const text = String(cur?.text || '');
    if (!ANCHOR_RE.test(text)) {
      violations.push({
        code: 'BRIDGE_MISSING',
        segmentId: segId(cur, narration[k].i),
        message: `源时间从 ${Math.round(prevMs / 1000)}s 回跳到 ${Math.round(curMs / 1000)}s，但本段没有时间锚点`,
      });
    }
  }

  return {
    metrics: {
      segments: shots.length,
      narration: narration.length,
      chars,
      nameMentions,
      nameDensity,
      pronounRatio: chars > 0 ? Number((pronounCount / chars).toFixed(3)) : 0,
      p50Len,
      maxLen,
      shortRatio,
      maxShortRun,
      dupPairs,
      tailSeparators,
    },
    violations,
  };
}
