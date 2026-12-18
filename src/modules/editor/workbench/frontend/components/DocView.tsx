// Module: editor/workbench/frontend/components/DocView
// 工作台四页共用的 Word 式文稿渲染：
//   · 连续段落、平铺白底、无卡片/边框/固定行高；
//   · 段落内的每一行是行内可编辑 span（保持行级数据映射，不破坏时间码）；
//   · 支持首段内联缩略图、行高亮与行右键菜单。
// 编辑采用非受控 contentEditable + 失焦提交，避免 React 重渲染导致光标跳动。

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getSafeMediaUrl } from '@renderer/utils/formatUrl';
import { useI18n } from '@renderer/store/useI18n';

export interface DocAnchorMark {
  id: string;
  /** 行内字符下标 */
  charIndex: number;
  /** 缩略图路径 */
  thumb?: string;
  label?: string;
  onClick?: () => void;
}

/** 段首 / 行内状态徽标（经典步骤3 的「原声保留」/ 情绪标签 / 已校对 对齐） */
export interface DocBadge {
  text: string;
  tone?: 'accent' | 'amber' | 'muted';
  title?: string;
}

const BADGE_TONE_CLASS: Record<NonNullable<DocBadge['tone']>, string> = {
  accent: 'bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] text-accent border-[color-mix(in_srgb,var(--accent)_35%,transparent)]',
  amber: 'bg-amber-500/10 text-amber-400 border-amber-500/30',
  muted: 'bg-white/[0.05] text-fg-tertiary border-white/[0.10]',
};

/** 行尾悬浮快捷操作（经典步骤1 ASR 行「跳转/还原/编辑/删除」对齐） */
export interface DocLineAction {
  icon: React.ReactNode;
  title: string;
  onClick: () => void;
  danger?: boolean;
}

export interface DocLine {
  id: string;
  text: string;
  editable?: boolean;
  className?: string;
  /** 段落时间码（悬浮在段左侧，原型 .dp-time） */
  timeLabel?: string;
  /** 行内插入的视频锚点 */
  anchors?: DocAnchorMark[];
  /** 该行允许删除（原声台词纠错） */
  deletable?: boolean;
  /** 行首非编辑标记（如歌词 ♪），不计入行文本 */
  leadingBadge?: string;
  /** 行首常显徽标（情绪标签 / 已校对等），不参与编辑与提交 */
  badges?: DocBadge[];
  /** 行上方提示文案（如原声保留段说明），不参与编辑与提交 */
  note?: string;
  /** 行尾悬浮快捷操作按钮（不参与编辑与提交） */
  actions?: DocLineAction[];
}

export interface DocBlock {
  id: string;
  lines: DocLine[];
  /** 内联在首段开头的缩略图（34×19） */
  thumb?: string;
  /** 段首标记，例如 S01 / P01；不传则不显示 */
  prefix?: string;
  /** 段首常显徽标（如原声保留），不参与编辑与提交 */
  tag?: DocBadge;
  /** 该段允许在末尾新增一行（原声台词补录） */
  addable?: boolean;
}

export interface DocHeader {
  /** 首帧 / 封面缩略图（56×32） */
  thumb?: string;
  title: string;
  meta?: string;
  badge?: string;
}

export interface DocViewProps {
  blocks: DocBlock[];
  emptyText: string;
  header?: DocHeader;
  onCommit?: (lineId: string, text: string) => void;
  onLineContextMenu?: (lineId: string, event: React.MouseEvent) => void;
  onLineClick?: (lineId: string) => void;
  /** 删除某一行（原声台词纠错） */
  onLineDelete?: (lineId: string) => void;
  /** 在段落末尾新增一行（原声台词补录） */
  onLineAdd?: (blockId: string) => void;
  /** 清空整行文本后失焦：视为取消该行（新增未填内容 / 删光文字） */
  onLineDiscard?: (lineId: string) => void;
  /** 逐字高亮：当前朗读到的字符区间（只作用于 highlightId 行） */
  activeRange?: { start: number; end: number } | null;
  highlightId?: string | null;
  /** 值变化时把文稿滚回顶部（从头播放时用） */
  scrollResetKey?: number;
  /** 用户开始与文稿交互（聚焦 / 选择文字）：调用方用于暂停播放，避免出现两处选中 */
  onInteract?: () => void;
  className?: string;
}

const LINE_CLASS = 'outline-none caret-[var(--accent)]';

/** 把一行文本按锚点字符位切开，在中间插入 34×19 缩略图；有逐字高亮时按区间着色 */
function renderLineText(
  line: DocLine,
  labels: { videoTitle: string; video: string },
  activeRange?: { start: number; end: number } | null,
): React.ReactNode {
  if (!line.anchors || line.anchors.length === 0) {
    if (!activeRange) return line.text;
    const start = Math.max(0, Math.min(line.text.length, activeRange.start));
    const end = Math.max(start, Math.min(line.text.length, activeRange.end));
    if (end <= start) return line.text;
    return (
      <>
        {line.text.slice(0, start)}
        <span className="rounded-[2px] bg-[color-mix(in_srgb,var(--accent)_40%,transparent)]">
          {line.text.slice(start, end)}
        </span>
        {line.text.slice(end)}
      </>
    );
  }

  const nodes: React.ReactNode[] = [];
  const sorted = [...line.anchors].sort((a, b) => a.charIndex - b.charIndex);
  let cursor = 0;

  sorted.forEach((anchor) => {
    const index = Math.max(0, Math.min(line.text.length, anchor.charIndex));
    if (index > cursor) nodes.push(line.text.slice(cursor, index));
    const src = anchor.thumb ? getSafeMediaUrl(anchor.thumb) : '';
    nodes.push(
      <span
        key={anchor.id}
        contentEditable={false}
        className="inline-block align-middle mx-[3px] cursor-pointer select-none"
        title={anchor.label || labels.videoTitle}
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          anchor.onClick?.();
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {src ? (
          <img
            src={src}
            alt=""
            draggable={false}
            className="inline-block w-[34px] h-[19px] object-cover rounded-[3px] align-middle"
          />
        ) : (
          <span className="inline-flex items-center justify-center w-[34px] h-[19px] rounded-[3px] bg-white/10 text-[9px] text-foreground/85">
            {labels.video}
          </span>
        )}
      </span>,
    );
    cursor = index;
  });

  if (cursor < line.text.length) nodes.push(line.text.slice(cursor));
  return nodes;
}

export const DocView: React.FC<DocViewProps> = ({
  blocks,
  emptyText,
  header,
  onCommit,
  onLineContextMenu,
  onLineClick,
  onLineDelete,
  onLineAdd,
  onLineDiscard,
  activeRange,
  highlightId,
  scrollResetKey,
  onInteract,
  className = '',
}) => {
  const { t } = useI18n();
  const docLabels = useMemo(
    () => ({
      videoTitle: t['workbench.doc.videoTitle'],
      video: t['workbench.doc.video'],
    }),
    [t],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  /**
   * 整篇文稿共用一个 contentEditable：
   * 之前每行一个 editing host，鼠标拖选长文会在行尾被截断（Chromium 的编辑域限制），
   * 改成单一编辑域后可以跨段连续选中/复制。
   */
  const docEditable = useMemo(() => blocks.some((b) => b.lines.some((l) => l.editable)), [blocks]);
  /** 行 id → 行数据：对比 DOM 文本时使用最新数据 */
  const lineById = useMemo(() => {
    const map = new Map<string, DocLine>();
    blocks.forEach((b) => b.lines.forEach((l) => map.set(l.id, l)));
    return map;
  }, [blocks]);
  /** 计时器/回调保存最新引用，防抖触发时取到的是提交那一刻的数据 */
  const lineByIdRef = useRef(lineById);
  lineByIdRef.current = lineById;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onLineDiscardRef = useRef(onLineDiscard);
  onLineDiscardRef.current = onLineDiscard;
  /**
   * 编辑期间冻结渲染数据：
   * 输入防抖提交会更新 store，但正在编辑的 DOM 不能被 React 重写（会吞掉刚输入的字），
   * 所以编辑会话内始终渲染聚焦那一刻的快照，失焦后再切回最新数据。
   */
  const frozenBlocksRef = useRef<DocBlock[] | null>(null);
  const inputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 编辑态：暂停逐字高亮与联动滚动，保持 DOM 结构不变，避免打断输入 */
  const [editing, setEditing] = useState(false);
  const frozenHighlightRef = useRef<string | null>(null);
  const frozenRangeRef = useRef<{ start: number; end: number } | null>(null);
  const totalLines = blocks.reduce((n, b) => n + b.lines.length, 0);
  const headerThumb = header?.thumb ? getSafeMediaUrl(header.thumb) : '';

  /** 卸载时清掉未触发的防抖计时器 */
  useEffect(() => () => {
    if (inputTimerRef.current) clearTimeout(inputTimerRef.current);
  }, []);

  /**
   * 已经跟随滚动过的高亮行：只对「新的一句」滚动。
   * 编辑结束（失焦）会重跑下面的 effect，若不做判定，会把文档拽回当前播放句
   * （播放头停在开头时表现为「标记歌词后文档跳回顶部」）。
   */
  const followedHighlightRef = useRef<string | null>(null);
  /** 已经消费过的 scrollResetKey：避免失焦等无关重渲染重复执行「滚回顶部」 */
  const appliedResetKeyRef = useRef<number>(scrollResetKey ?? 0);

  /** 高亮行滚动入视口（时间线联动时跟随）；正在编辑时不抢滚动位置 */
  useEffect(() => {
    if (!highlightId || !rootRef.current || editing) return;
    // 同一句不重复定位：失焦回到文档时保持用户当前位置
    if (followedHighlightRef.current === highlightId) return;
    const root = rootRef.current;
    const target = root.querySelector<HTMLElement>(`[data-line-id="${highlightId}"]`);
    if (!target) return;
    followedHighlightRef.current = highlightId;
    const host = root.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    // 舒适区：行已经在视口中部就不动，避免每句都抖一下
    const topBand = host.top + host.height * 0.24;
    const bottomBand = host.top + host.height * 0.7;
    if (rect.top >= topBand && rect.bottom <= bottomBand) return;
    // 把当前句放到视口 ~42% 处，底部始终留出后续几句，而不是贴着底边
    const delta = rect.top - (host.top + host.height * 0.42);
    root.scrollTo({ top: Math.max(0, root.scrollTop + delta), behavior: 'smooth' });
  }, [highlightId, editing]);

  /** 从头播放：把文稿滚回开头（编辑中不打扰） */
  useEffect(() => {
    if (!scrollResetKey || editing) return;
    // 只在「从头播放」真正触发新 key 时滚回顶部；失焦等重渲染不重复滚动
    if (appliedResetKeyRef.current === scrollResetKey) return;
    appliedResetKeyRef.current = scrollResetKey;
    rootRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [scrollResetKey, editing]);

  /**
   * 收集 DOM 与数据差异并提交。
   * @param discardEmpty 是否清掉空行：仅失焦时为 true；输入中清空可能是正在重写，不删行
   */
  const flushDirtyLines = (discardEmpty: boolean) => {
    const root = rootRef.current;
    if (!root) return;
    const commits: Array<[string, string]> = [];
    const discards: string[] = [];
    root.querySelectorAll<HTMLElement>('[data-line-id]').forEach((el) => {
      const id = el.dataset.lineId;
      if (!id) return;
      const line = lineByIdRef.current.get(id);
      if (!line || !line.editable) return;
      const next = (el.textContent || '').trim();
      if (!next) {
        if (discardEmpty) discards.push(id);
        return;
      }
      if (next !== line.text) commits.push([id, next]);
    });
    discards.forEach((id) => onLineDiscardRef.current?.(id));
    commits.forEach(([id, text]) => onCommitRef.current?.(id, text));
  };

  /**
   * 把 DOM 里已输入、尚未提交的文本同步进「冻结快照」。
   * 编辑中切换高亮行会触发 React 重渲染，若快照还是旧文本，就会把刚输入的字重写掉；
   * 切换前先同步快照，保证 VDOM 与真实 DOM 一致。
   */
  const syncFrozenFromDom = () => {
    const root = rootRef.current;
    const prev = frozenBlocksRef.current;
    if (!root || !prev) return;
    const texts = new Map<string, string>();
    root.querySelectorAll<HTMLElement>('[data-line-id]').forEach((el) => {
      const id = el.dataset.lineId;
      if (id) texts.set(id, el.textContent || '');
    });
    frozenBlocksRef.current = prev.map((block) => ({
      ...block,
      lines: block.lines.map((line) =>
        texts.has(line.id) && line.editable ? { ...line, text: texts.get(line.id) || '' } : line,
      ),
    }));
  };

  /** 编辑结束：立即提交未落库的改动，并退出冻结渲染 */
  const handlePageBlur = () => {
    if (inputTimerRef.current) {
      clearTimeout(inputTimerRef.current);
      inputTimerRef.current = null;
    }
    flushDirtyLines(true);
    frozenBlocksRef.current = null;
    setEditing(false);
  };

  /** 输入防抖提交：停顿 800ms 把改动写回 store/落库，不打断继续输入 */
  const handlePageInput = () => {
    if (!docEditable) return;
    if (inputTimerRef.current) clearTimeout(inputTimerRef.current);
    inputTimerRef.current = setTimeout(() => {
      inputTimerRef.current = null;
      flushDirtyLines(false);
    }, 800);
  };

  /**
   * 行高亮始终跟随播放头：只切换 className，不改文本子节点，不会打断输入；
   * 逐字高亮在编辑期间冻结在「开始编辑的那一行」，避免播放推进重写 contentEditable。
   */
  const renderBlocks = editing && frozenBlocksRef.current ? frozenBlocksRef.current : blocks;

  return (
    <div ref={rootRef} className={`visible-scrollbar h-full min-h-0 overflow-y-auto ${className}`}>
      <div className="w-full max-w-[50em] pr-[26px] pt-[18px] pb-[42vh] pl-[26px] text-[16px] leading-[1.95] tracking-[0.015em] text-foreground/90">
        {header && (
          <div className="flex items-center gap-[10px] mb-6 pb-3.5 border-b border-white/[0.065]">
            {headerThumb && (
              <div className="w-14 h-8 shrink-0 rounded overflow-hidden bg-white/[0.08]">
                <img src={headerThumb} alt="" draggable={false} className="w-full h-full object-cover" />
              </div>
            )}
            <div className="min-w-0 flex flex-col gap-[1px]">
              <b className="text-[11px] font-medium text-foreground truncate">{header.title}</b>
              {header.meta && (
                <em className="not-italic font-mono text-[9px] text-muted-foreground truncate">{header.meta}</em>
              )}
            </div>
            {header.badge && (
              <span className="ml-auto shrink-0 text-[9px] text-muted-foreground whitespace-nowrap">
                {header.badge}
              </span>
            )}
          </div>
        )}

        {totalLines === 0 && (
          <div className="h-full min-h-[160px] flex items-center justify-center text-[13px] text-muted-foreground">
            {emptyText}
          </div>
        )}

        {/* 整篇一个 editing host：支持跨段拖选长文；失焦时逐行对比提交 */}
        <div
          contentEditable={docEditable}
          suppressContentEditableWarning
          spellCheck={false}
          className="outline-none focus:outline-none focus-visible:outline-none caret-[var(--accent)] selection:bg-[color-mix(in_srgb,var(--accent)_22%,transparent)]"
          onFocus={() => {
            // 选择/编辑文稿时先暂停播放：否则播放高亮会继续推进，出现「两处选中」
            onInteract?.();
            if (frozenBlocksRef.current) return;
            frozenBlocksRef.current = blocks;
            frozenHighlightRef.current = highlightId ?? null;
            frozenRangeRef.current = activeRange ?? null;
            setEditing(true);
          }}
          onBlur={handlePageBlur}
          onInput={handlePageInput}
          onPaste={(e) => {
            if (!docEditable) return;
            e.preventDefault();
            const text = e.clipboardData.getData('text/plain');
            document.execCommand('insertText', false, text);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              (e.currentTarget as HTMLElement).blur();
            } else if (e.key === 'Escape') {
              (e.currentTarget as HTMLElement).blur();
            }
          }}
        >
          {renderBlocks.map((block) => {
            return (
              <p key={block.id} className="group relative mb-[18px] break-words last:mb-0">
                {block.lines[0]?.timeLabel && (
                  <span className="pointer-events-none absolute -left-[26px] top-1 font-mono text-[9px] text-muted-foreground opacity-0 group-hover:opacity-75 transition-opacity whitespace-nowrap">
                    {block.lines[0].timeLabel}
                  </span>
                )}
                {block.prefix && (
                  <span
                    contentEditable={false}
                    className="mr-[7px] font-mono text-[10px] tracking-[0.02em] text-fg-tertiary select-none"
                  >
                    {block.prefix}
                  </span>
                )}
                {block.tag && (
                  <span
                    contentEditable={false}
                    title={block.tag.title}
                    className={`inline-block align-middle mr-[6px] px-1.5 py-[1px] rounded border text-[10px] leading-[15px] font-medium select-none ${
                      BADGE_TONE_CLASS[block.tag.tone || 'accent']
                    }`}
                  >
                    {block.tag.text}
                  </span>
                )}
                {block.thumb && (() => {
                  const src = getSafeMediaUrl(block.thumb);
                  if (!src) return null;
                  return (
                    <span contentEditable={false} className="inline-block align-middle mr-[3px]">
                      <img
                        src={src}
                        alt=""
                        draggable={false}
                        className="inline-block w-[34px] h-[19px] object-cover rounded-[3px] align-middle select-none"
                      />
                    </span>
                  );
                })()}

                {block.lines.map((line) => {
                  const highlighted = highlightId === line.id;
                  // 编辑期间只有「开始编辑的行」保留冻结的逐字高亮，其余行不插入字符 span
                  const isEditingLine = editing && frozenHighlightRef.current === line.id;
                  const range = isEditingLine
                    ? frozenRangeRef.current
                    : !editing && highlighted
                      ? activeRange
                      : null;
                  return (
                    <span key={line.id} className="inline">
                      {line.note && (
                        <span
                          contentEditable={false}
                          className="block mb-[1px] text-[11px] leading-[1.5] text-fg-tertiary select-none"
                        >
                          {line.note}
                        </span>
                      )}
                      {line.leadingBadge && (
                        <span
                          contentEditable={false}
                          className="mr-[3px] font-mono text-[11px] text-fg-tertiary select-none"
                        >
                          {line.leadingBadge}
                        </span>
                      )}
                      {line.badges && line.badges.length > 0 && (
                        <span contentEditable={false} className="inline-flex items-center gap-[3px] mr-[5px] align-middle select-none">
                          {line.badges.map((b, bi) => (
                            <span
                              key={`${b.text}_${bi}`}
                              title={b.title}
                              className={`inline-block px-1.5 py-[1px] rounded border text-[10px] leading-[15px] font-medium ${
                                BADGE_TONE_CLASS[b.tone || 'accent']
                              }`}
                            >
                              {b.text}
                            </span>
                          ))}
                        </span>
                      )}
                      <span
                        data-line-id={line.id}
                        contentEditable={line.editable ? undefined : false}
                        suppressContentEditableWarning
                        spellCheck={false}
                        onContextMenu={(e) => {
                          if (onLineContextMenu) onLineContextMenu(line.id, e);
                        }}
                        onClick={() => {
                          if (!onLineClick) return;
                          // 拖选文字时不跳播放头：否则播放联动高亮会打断选区
                          const sel = window.getSelection();
                          if (sel && !sel.isCollapsed) return;
                          if (editing && frozenHighlightRef.current !== line.id) {
                            // 编辑中切换行：先落盘并同步冻结快照，避免高亮切换重写 DOM 丢掉刚输入的字
                            flushDirtyLines(false);
                            syncFrozenFromDom();
                            frozenHighlightRef.current = line.id;
                            frozenRangeRef.current = null;
                          }
                          onLineClick(line.id);
                        }}
                        className={`${LINE_CLASS} ${line.editable ? 'cursor-text' : ''} ${
                          highlighted
                            ? 'bg-[color-mix(in_srgb,var(--accent)_20%,transparent)] rounded-[2px]'
                            : ''
                        } ${line.className || ''}`}
                      >
                        {renderLineText(line, docLabels, range)}
                      </span>
                      {line.actions && line.actions.length > 0 && (
                        <span
                          contentEditable={false}
                          className="inline-flex items-center gap-1 ml-[5px] align-middle select-none opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          {line.actions.map((action, ai) => (
                            <button
                              key={ai}
                              contentEditable={false}
                              title={action.title}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={(e) => {
                                e.stopPropagation();
                                action.onClick();
                              }}
                              className={`inline-grid place-items-center w-[16px] h-[16px] rounded-[3px] leading-none cursor-pointer outline-none hover:bg-white/10 ${
                                action.danger
                                  ? 'text-muted-foreground hover:text-accent-rose'
                                  : 'text-muted-foreground hover:text-foreground'
                              }`}
                            >
                              {action.icon}
                            </button>
                          ))}
                        </span>
                      )}
                      {onLineDelete && line.deletable && (
                        <button
                          contentEditable={false}
                          onClick={(e) => {
                            e.stopPropagation();
                            onLineDelete(line.id);
                          }}
                          className="inline-grid place-items-center w-[14px] h-[14px] ml-[2px] rounded-[3px] align-middle text-[11px] leading-none text-muted-foreground opacity-0 hover:text-foreground hover:bg-white/10 group-hover:opacity-100 transition-opacity cursor-pointer"
                          title={t['workbench.doc.deleteLineTitle']}
                        >
                          ×
                        </button>
                      )}
                    </span>
                  );
                })}
                {onLineAdd && block.addable && (
                  <button
                    contentEditable={false}
                    onClick={(e) => {
                      e.stopPropagation();
                      onLineAdd(block.id);
                    }}
                    className="inline-grid place-items-center h-[18px] px-1 ml-1 rounded-[3px] align-middle text-[11px] leading-none text-muted-foreground opacity-0 hover:text-foreground hover:bg-white/10 group-hover:opacity-100 transition-opacity cursor-pointer"
                    title={t['workbench.doc.addLineTitle']}
                  >
                    ＋
                  </button>
                )}
              </p>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default DocView;
