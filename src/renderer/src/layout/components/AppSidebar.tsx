// 📁 路径: src/renderer/src/layout/components/AppSidebar.tsx
// 全局侧边栏 - V3 深空紫蓝设计，支持展开/收起
import React, { useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { Home, Crown, LogOut, LogIn, ChevronLeft, ChevronRight, Users, Film, Settings } from 'lucide-react';
import { AppIcon } from '../../components/app-icon';
import { BrandMark } from '../../components/brand-mark';
import { BrandWordmark } from '../../components/brand-wordmark';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../components/ui/dropdown-menu';
import { useI18n } from '../../store/useI18n';
import { useUserStore } from '../../store/useUserStore';
import { useEditorStore } from '../../store/useStore';
import { UI_CONFIG } from '../../constants/ui';

interface AppSidebarProps {
  className?: string;
}

/**
 * 全局侧边栏组件
 * V3 设计：深空紫蓝背景、渐变品牌区、用户认证集成
 * 支持收起为 64px 图标模式
 */
export const AppSidebar: React.FC<AppSidebarProps> = ({ className = "" }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useI18n();
  const { isLoggedIn, userInfo, openAuthModal, logout } = useUserStore();
  const isSidebarExpanded = useEditorStore((s) => s.isSidebarExpanded);
  const toggleSidebar = useEditorStore((s) => s.toggleSidebar);
  /** 已登录时点击用户卡展开账户菜单（原型同款浮层） */
  const [acctOpen, setAcctOpen] = useState(false);
  /** 首页无边框：品牌区下划线也一并去掉，避免残留半截线 */
  const isHome = location.pathname === '/';

  /** 导航项 */
  const navItems = [
    { key: '/', icon: <Home size={18} />, label: t.nav?.home || '首页' },
    { key: '/characters', icon: <Users size={18} />, label: '全局人物' },
    { key: '/shows', icon: <Film size={18} />, label: '剧集管理' },
  ];

  /** VIP 等级显示文本 */
  const vipLabel = userInfo?.vipLevel === 'ultra' ? '至尊版' : userInfo?.vipLevel === 'pro' ? '专业版' : '免费版';

  return (
    <aside className={`${className} flex flex-col bg-card select-none z-20`}>
      {/* 品牌区：与标题栏齐平 */}
      <div className={`${UI_CONFIG.TOPBAR_HEIGHT_CLASS} flex items-center px-4 shrink-0 gap-3 bg-transparent [-webkit-app-region:drag] ${isHome ? '' : 'border-b border-[var(--border-default)]'}`}>
        {!isSidebarExpanded ? (
          /* W1「首字母即图标」：图标 Z 直接当首字母，后接 ENTECT，界面上 18px 高 */
          <BrandWordmark className="h-[14px] w-auto shrink-0 origin-left [transform:skewX(-8deg)] text-foreground [-webkit-app-region:no-drag]" />
        ) : (
          <BrandMark className="w-6 h-6 shrink-0 text-accent [-webkit-app-region:no-drag]" />
        )}
        {/* 收起/展开按钮 */}
        <button
          onClick={toggleSidebar}
          className="ml-auto w-7 h-7 flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-bg-hover transition-colors cursor-pointer outline-none [-webkit-app-region:no-drag] shrink-0"
          title={isSidebarExpanded ? '展开侧边栏' : '收起侧边栏'}
        >
          {isSidebarExpanded ? <ChevronRight size={15} /> : <ChevronLeft size={15} />}
        </button>
      </div>

      {/* 主导航区 */}
      <nav className="flex-1 flex flex-col gap-1 px-3 mt-2.5 [-webkit-app-region:no-drag]">
        {navItems.map((item) => {
          const isActive = location.pathname === item.key;
          return (
            <button
              key={item.key}
              onClick={() => navigate(item.key)}
              title={isSidebarExpanded ? item.label : undefined}
              className={`w-full h-8 flex items-center rounded-md transition-colors cursor-pointer outline-none
                ${isSidebarExpanded ? 'justify-center px-0 gap-0' : 'px-2.5 gap-2.5'}
                ${isActive
                  ? 'bg-[color-mix(in_srgb,var(--foreground)_9%,transparent)] text-foreground font-semibold'
                  : 'bg-transparent text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_5%,transparent)] font-medium'}`}
            >
              {item.icon}
              {!isSidebarExpanded && (
                <span className="text-[13px] tracking-wide">{item.label}</span>
              )}
            </button>
          );
        })}
      </nav>

      {/* 底部用户区：已登录点击弹出账户菜单，未登录点击打开登录弹窗 */}
      <div className="p-3 mb-2 [-webkit-app-region:no-drag]">
        <DropdownMenu
          open={acctOpen}
          onOpenChange={(v) => {
            if (!isLoggedIn) { openAuthModal('login'); return; }
            setAcctOpen(v);
          }}
        >
          <DropdownMenuTrigger asChild>
            <div className={`rounded-[12px] bg-bg-tertiary p-3 flex flex-col gap-3 cursor-pointer group relative overflow-hidden transition-colors hover:bg-bg-hover ${acctOpen ? 'bg-bg-hover' : ''}`}>
              {/* 用户信息行 */}
              <div className={`flex items-center gap-3 relative z-10 ${isSidebarExpanded ? 'justify-center' : ''}`}>
                <div className="w-9 h-9 rounded-full bg-bg-secondary flex items-center justify-center text-foreground overflow-hidden shrink-0">
                  {userInfo?.avatar ? (
                    <img src={userInfo.avatar} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <AppIcon name="User" size={18} />
                  )}
                </div>
                {!isSidebarExpanded && (
                  <div className="flex flex-col flex-1 overflow-hidden text-left">
                    <span className="text-[13px] font-semibold text-foreground truncate">
                      {isLoggedIn ? userInfo?.username : (t.user?.unlogged_title || '未登录')}
                    </span>
                    <span className="text-[12px] text-muted-foreground truncate">
                      {isLoggedIn ? vipLabel : (t.user?.unlogged_desc || '点击登录账号')}
                    </span>
                  </div>
                )}
              </div>

              {/* 操作行：登录按钮 / 已登录仅作状态提示，功能收进菜单 */}
              {!isSidebarExpanded && (
                <div className="flex items-center gap-2 relative z-10">
                  {isLoggedIn ? (
                    <div className="flex-1 flex items-center justify-center gap-1 px-2.5 py-1 rounded-[4px] text-[11px] font-normal bg-[color-mix(in_srgb,var(--foreground)_5%,transparent)] text-muted-foreground">
                      <Crown size={10} />
                      {userInfo?.vipLevel === 'free' ? (t.user?.pro_activate || '升级专业版') : vipLabel}
                    </div>
                  ) : (
                    <button
                      onClick={(e) => { e.stopPropagation(); openAuthModal('login'); }}
                      className="flex-1 h-8 rounded-lg bg-primary text-primary-foreground text-[12px] font-semibold shadow-md shadow-black/25 hover:brightness-110 transition-all cursor-pointer outline-none flex items-center justify-center gap-1.5"
                    >
                      <LogIn size={13} /> 登录
                    </button>
                  )}
                </div>
              )}
            </div>
          </DropdownMenuTrigger>

          {isLoggedIn && (
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-44 rounded-xl border-[var(--border-default)] bg-popover/95 backdrop-blur-xl shadow-xl">
              <DropdownMenuItem
                onClick={() => navigate('/settings')}
                className="text-xs gap-2.5 py-2 cursor-pointer rounded-md focus:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] focus:text-foreground"
              >
                <Crown size={13} className="text-muted-foreground" />
                {vipLabel}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => navigate('/settings?tab=account')}
                className="text-xs gap-2.5 py-2 cursor-pointer rounded-md focus:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] focus:text-foreground"
              >
                <Settings size={13} className="text-muted-foreground" />
                账户设置
              </DropdownMenuItem>
              <DropdownMenuSeparator className="bg-[var(--border-default)]" />
              <DropdownMenuItem
                onClick={() => logout()}
                className="text-xs text-destructive focus:text-destructive focus:bg-destructive/10 gap-2.5 py-2 cursor-pointer rounded-md"
              >
                <LogOut size={13} />
                退出登录
              </DropdownMenuItem>
            </DropdownMenuContent>
          )}
        </DropdownMenu>
      </div>
    </aside>
  );
};
