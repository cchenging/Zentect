// 首页模型胶囊：6 类管线节点 → 模型列表，选择即写 profileBindings（对齐原型二层弹层）
import React, { useState } from 'react';
import { Bot, Check, ChevronLeft, Cpu, Eye, Languages, MessageSquare, PenLine, Smile } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover';

export interface ModelOption {
  modelName: string;
  profileId: string;
  profileName: string;
}

/** 6 个云模型管线节点（与设置页 ALL_PIPELINE_NODES 的云节点一致；本地引擎不在此处选） */
const PIPELINE_NODES = [
  { taskType: 'visual', label: '视觉理解', icon: Eye },
  { taskType: 'script', label: '脚本生成', icon: PenLine },
  { taskType: 'translate', label: '翻译', icon: Languages },
  { taskType: 'helper', label: '对话Agent', icon: Bot },
  { taskType: 'chat', label: '聊天对话', icon: MessageSquare },
  { taskType: 'sentiment', label: '情绪识别', icon: Smile },
];

const CARD_BASE =
  'flex flex-col items-center justify-center gap-[7px] w-[62px] px-1 pt-[9px] pb-[7px] rounded-[9px] text-[11px] leading-tight text-center text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer outline-none';

interface ModelMenuProps {
  options: ModelOption[];
  /** taskType → modelName（无值 = 跟随设置） */
  bindings: Record<string, string>;
  onChange: (taskType: string, modelName: string, profileId: string | null) => void;
  onManage: () => void;
}

const ModelRow: React.FC<{ label: string; active: boolean; onClick: () => void }> = ({ label, active, onClick }) => (
  <button
    type="button"
    title={label}
    onClick={onClick}
    className={`flex items-center justify-between gap-3 h-[30px] px-2 rounded-md text-[11px] text-left transition-colors cursor-pointer outline-none ${
      active ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
    }`}
  >
    <span className="truncate">{label}</span>
    {active && <Check size={12} className="shrink-0" />}
  </button>
);

export const ModelMenu: React.FC<ModelMenuProps> = ({ options, bindings, onChange, onManage }) => {
  const [open, setOpen] = useState(false);
  const [nodeKey, setNodeKey] = useState<string | null>(null);
  const node = PIPELINE_NODES.find((n) => n.taskType === nodeKey) || null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setNodeKey(null);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          title={PIPELINE_NODES.map((n) => `${n.label}：${bindings[n.taskType] || '跟随设置'}`).join('\n')}
          className="inline-flex items-center gap-[5px] h-7 px-[7px] rounded-[7px] text-[11px] leading-none text-muted-foreground hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground transition-colors cursor-pointer outline-none"
        >
          <Cpu size={13} className="shrink-0 opacity-85" />
          <span>模型</span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-auto p-2.5 rounded-[14px] border-border bg-popover/95 backdrop-blur-xl shadow-2xl"
      >
        {node ? (
          <>
            <button
              type="button"
              onClick={() => setNodeKey(null)}
              className="inline-flex items-center h-[22px] -ml-0.5 mb-1.5 px-1.5 rounded-md text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer outline-none"
            >
              <ChevronLeft size={13} />模型
            </button>
            <div className="px-1 pb-2 text-[11px] text-muted-foreground">{node.label} · 选择模型</div>
            <div className="flex flex-col gap-0.5 min-w-[224px]">
              <ModelRow
                label="跟随设置"
                active={!bindings[node.taskType]}
                onClick={() => onChange(node.taskType, '', null)}
              />
              {options.map((o) => (
                <ModelRow
                  key={`${o.profileId}:${o.modelName}`}
                  label={`${o.modelName}（${o.profileName}）`}
                  active={bindings[node.taskType] === o.modelName}
                  onClick={() => onChange(node.taskType, o.modelName, o.profileId)}
                />
              ))}
              {options.length === 0 && (
                <div className="px-2 py-1.5 text-[11px] leading-relaxed text-muted-foreground">
                  还没有可用的云模型，请先在设置里配置。
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="px-1 pb-2 text-[11px] text-muted-foreground">模型 · 按节点选择</div>
            <div className="grid grid-cols-3 gap-0.5">
              {PIPELINE_NODES.map((n) => {
                const Icon = n.icon;
                const isSet = !!bindings[n.taskType];
                return (
                  <button
                    key={n.taskType}
                    type="button"
                    title={`${n.label}：${bindings[n.taskType] || '跟随设置'}`}
                    onClick={() => setNodeKey(n.taskType)}
                    className={`${CARD_BASE} ${isSet ? 'bg-muted text-foreground' : ''}`}
                  >
                    <span className="grid place-items-center h-6">
                      <Icon size={17} />
                    </span>
                    <span>{n.label}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onManage();
              }}
              className="mt-2 -mx-2.5 -mb-2.5 block w-[calc(100%+20px)] px-3.5 py-2.5 border-t border-border text-left text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer outline-none"
            >
              管理模型 · 打开设置 →
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
};
