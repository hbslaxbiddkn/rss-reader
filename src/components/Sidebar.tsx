import React, { useState } from 'react';
import {
  Bookmark,
  ChevronRight,
  Compass,
  Folder,
  FolderPlus,
  LayoutGrid,
  Newspaper,
  PanelLeftClose,
  Plus,
  Rss,
  Settings,
  Trash2,
} from 'lucide-react';
import type { ActiveTab, MediaSource, NewsGroup } from '../types';
import { MediaLogo } from './MediaLogo';

const DEFAULT_GROUPS_EXPANDED_KEY = 'rss_sidebar_default_groups_expanded';
const MEDIA_EXPANDED_KEY = 'rss_sidebar_media_expanded';

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  onCollapseDesktop: () => void;
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  onNewsTabClick: () => void;
  groups: NewsGroup[];
  sources: MediaSource[];
  selectedGroupId: string;
  adHocSourceId: string | null;
  onSelectGroup: (groupId: string) => void;
  onSelectSource: (source: MediaSource) => void;
  onOpenAddRssSource: () => void;
  onDeleteCustomSource: (source: MediaSource) => void;
  onCreateGroup: () => void;
  onEditGroup: (group: NewsGroup) => void;
  onOpenSettings: () => void;
  favoriteCount: number;
  metadataLoading?: boolean;
  metadataError?: string | null;
  onRetryMetadata?: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  open,
  onClose,
  onCollapseDesktop,
  activeTab,
  onSelectTab,
  onNewsTabClick,
  groups,
  sources,
  selectedGroupId,
  adHocSourceId,
  onSelectGroup,
  onSelectSource,
  onOpenAddRssSource,
  onDeleteCustomSource,
  onCreateGroup,
  onEditGroup,
  onOpenSettings,
  favoriteCount,
  metadataLoading = false,
  metadataError = null,
  onRetryMetadata,
}) => {
  const [defaultGroupsExpanded, setDefaultGroupsExpanded] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DEFAULT_GROUPS_EXPANDED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [mediaExpanded, setMediaExpanded] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MEDIA_EXPANDED_KEY) !== '0';
    } catch {
      return true;
    }
  });

  const toggleDefaultGroups = () => {
    setDefaultGroupsExpanded((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(DEFAULT_GROUPS_EXPANDED_KEY, next ? '1' : '0');
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  };

  const toggleMedia = () => {
    setMediaExpanded((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(MEDIA_EXPANDED_KEY, next ? '1' : '0');
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  };

  const customGroups = groups.filter((g) => g.kind === 'custom');
  const allGroup =
    groups.find((g) => g.id === 'official:1') ||
    groups.find((g) => g.kind === 'official' && g.mediaIds.length === 0 && g.keywords.length === 0) ||
    null;
  const officialGroups = groups.filter(
    (g) => g.kind === 'official' && g.id !== allGroup?.id
  );

  const isAllActive =
    Boolean(allGroup) && activeTab === 'feed' && !adHocSourceId && selectedGroupId === allGroup?.id;

  return (
    <>
      <div className={`drawer-overlay ${open ? 'open' : ''}`} onClick={onClose} />
      <aside className={`sidebar ${open ? 'drawer-open' : ''}`}>
        <div className="sidebar-brand">
          <div className="brand-title">
            <img
              src="/icon-192.png"
              alt=""
              className="brand-logo"
              width={26}
              height={26}
            />
            <span>RSS阅读器</span>
          </div>
          <div className="sidebar-brand-actions">
            <button
              type="button"
              className="sidebar-header-action"
              onClick={() => {
                onOpenAddRssSource();
                onClose();
              }}
              title="手动添加 RSS / Atom 订阅源"
            >
              <Plus size={14} />
              <span>添加 RSS</span>
            </button>
            <button
              type="button"
              className="mini-icon-btn desktop-only-btn"
              onClick={onCollapseDesktop}
              title="折叠侧栏 (Ctrl+B)"
              aria-label="折叠侧栏"
            >
              <PanelLeftClose size={17} />
            </button>
          </div>
        </div>

        {/* Desktop-only top navigation (mobile uses the fixed bottom tab bar) */}
        <nav className="sidebar-nav desktop-only-nav" aria-label="桌面主导航">
          <button
            type="button"
            className={`nav-pill ${activeTab === 'feed' ? 'active' : ''}`}
            title="单击回到顶部，双击刷新"
            onClick={() => {
              onNewsTabClick();
              onClose();
            }}
          >
            <Newspaper size={15} />
            <span>新闻</span>
          </button>
          <button
            type="button"
            className={`nav-pill ${activeTab === 'favorites' ? 'active' : ''}`}
            onClick={() => {
              onSelectTab('favorites');
              onClose();
            }}
          >
            <Bookmark size={15} />
            <span>收藏</span>
            {favoriteCount > 0 && <span className="badge-count">{favoriteCount}</span>}
          </button>
          <button
            type="button"
            className={`nav-pill ${activeTab === 'settings' ? 'active' : ''}`}
            onClick={() => {
              onOpenSettings();
              onClose();
            }}
          >
            <Settings size={15} />
            <span>设置</span>
          </button>
        </nav>

        <div className="sidebar-scroll">
          {/* 全部内容 + 自定义分组（右侧显示订阅数 + 箭头直达编辑）+ 添加分组 */}
          <div className="sidebar-section">
            {allGroup && (
              <button
                type="button"
                className={`group-row ${isAllActive ? 'active' : ''}`}
                onClick={() => {
                  onSelectTab('feed');
                  onSelectGroup(allGroup.id);
                  onClose();
                }}
              >
                <LayoutGrid size={16} color={isAllActive ? 'var(--text-primary)' : 'var(--text-secondary)'} />
                <span className="group-row-name">全部内容</span>
              </button>
            )}

            {customGroups.map((g) => {
              const isActive = activeTab === 'feed' && !adHocSourceId && selectedGroupId === g.id;
              const subCount = g.mediaIds.length + g.keywords.length;
              return (
                <div key={g.id} className={`group-row group-row-split ${isActive ? 'active' : ''}`}>
                  <button
                    type="button"
                    className="group-row-main"
                    onClick={() => {
                      onSelectTab('feed');
                      onSelectGroup(g.id);
                      onClose();
                    }}
                  >
                    <Folder size={16} color={isActive ? 'var(--text-primary)' : 'var(--text-secondary)'} />
                    <span className="group-row-name">{g.name}</span>
                  </button>
                  <button
                    type="button"
                    className="group-row-meta-btn"
                    title={`编辑分组「${g.name}」（共 ${subCount} 项订阅）`}
                    aria-label={`编辑分组 ${g.name}`}
                    onClick={() => {
                      onEditGroup(g);
                      onClose();
                    }}
                  >
                    <span>{subCount}</span>
                    <ChevronRight size={15} />
                  </button>
                </div>
              );
            })}

            <button
              type="button"
              className="group-row"
              style={{ color: 'var(--text-secondary)' }}
              onClick={() => {
                onCreateGroup();
                onClose();
              }}
            >
              <FolderPlus size={16} />
              <span className="group-row-name">添加分组</span>
            </button>
          </div>

          {/* 默认分组：可直接向下展开并记忆展开状态 */}
          <div className="sidebar-section">
            <button
              type="button"
              className={`sidebar-entry-btn ${defaultGroupsExpanded ? 'expanded' : ''}`}
              aria-expanded={defaultGroupsExpanded}
              data-section="default-groups"
              onClick={toggleDefaultGroups}
            >
              <Compass size={16} color="var(--text-secondary)" />
              <span style={{ flex: 1, textAlign: 'left' }}>默认分组</span>
              {officialGroups.length > 0 && (
                <span className="sidebar-entry-count">{officialGroups.length}</span>
              )}
              <ChevronRight
                size={15}
                color="var(--text-muted)"
                className={`sidebar-chevron ${defaultGroupsExpanded ? 'expanded' : ''}`}
              />
            </button>

            {defaultGroupsExpanded && (
              <div className="sidebar-collapsible-list" data-list="default-groups">
                {officialGroups.length === 0 && (
                  <button
                    type="button"
                    className="sidebar-empty-retry"
                    onClick={() => onRetryMetadata?.()}
                    disabled={metadataLoading}
                  >
                    {metadataLoading ? '正在加载分组…' : metadataError ? '加载失败，点击重试' : '暂无分组，点击刷新'}
                  </button>
                )}
                {officialGroups.map((g) => {
                  const isActive =
                    activeTab === 'feed' && !adHocSourceId && selectedGroupId === g.id;
                  const subCount = g.mediaIds.length + g.keywords.length;
                  return (
                    <div
                      key={g.id}
                      className={`group-row group-row-split sidebar-nested-row ${isActive ? 'active' : ''}`}
                    >
                      <button
                        type="button"
                        className="group-row-main"
                        onClick={() => {
                          onSelectTab('feed');
                          onSelectGroup(g.id);
                          onClose();
                        }}
                      >
                        <Folder
                          size={15}
                          color={isActive ? 'var(--text-primary)' : 'var(--text-secondary)'}
                        />
                        <span className="group-row-name">{g.name}</span>
                      </button>
                      <button
                        type="button"
                        className="group-row-meta-btn"
                        title={`编辑默认分组「${g.name}」（共 ${subCount} 项订阅）`}
                        aria-label={`编辑默认分组 ${g.name}`}
                        onClick={() => {
                          onEditGroup(g);
                          onClose();
                        }}
                      >
                        <span>{subCount}</span>
                        <ChevronRight size={15} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 媒体：可直接向下展开并记忆展开状态，格式与默认分组一致 */}
          <div className="sidebar-section">
            <button
              type="button"
              className={`sidebar-entry-btn ${mediaExpanded ? 'expanded' : ''}`}
              aria-expanded={mediaExpanded}
              data-section="media"
              onClick={toggleMedia}
            >
              <Rss size={16} color="var(--text-secondary)" />
              <span style={{ flex: 1, textAlign: 'left' }}>媒体</span>
              {sources.length > 0 && (
                <span className="sidebar-entry-count">{sources.length}</span>
              )}
              <ChevronRight
                size={15}
                color="var(--text-muted)"
                className={`sidebar-chevron ${mediaExpanded ? 'expanded' : ''}`}
              />
            </button>
            {mediaExpanded && (
              <div className="sidebar-collapsible-list" data-list="media">
                {sources.length === 0 && (
                  <button
                    type="button"
                    className="sidebar-empty-retry"
                    onClick={() => onRetryMetadata?.()}
                    disabled={metadataLoading}
                  >
                    {metadataLoading ? '正在加载媒体…' : metadataError ? '加载失败，点击重试' : '暂无媒体，点击刷新'}
                  </button>
                )}
                {sources.map((src) => {
                  const isActive = activeTab === 'feed' && adHocSourceId === src.id;
                  const isCustom = Boolean(src.custom || src.id.startsWith('rss:'));
                  if (isCustom) {
                    return (
                      <div
                        key={src.id}
                        className={`group-row group-row-split sidebar-nested-row ${isActive ? 'active' : ''}`}
                      >
                        <button
                          type="button"
                          className="group-row-main"
                          onClick={() => {
                            onSelectSource(src);
                            onClose();
                          }}
                        >
                          <MediaLogo source={src} />
                          <span className="group-row-name">{src.name}</span>
                        </button>
                        <button
                          type="button"
                          className="group-row-meta-btn"
                          title={`删除自定义源「${src.name}」`}
                          aria-label={`删除 ${src.name}`}
                          onClick={() => onDeleteCustomSource(src)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    );
                  }
                  return (
                    <button
                      key={src.id}
                      type="button"
                      className={`group-row sidebar-nested-row ${isActive ? 'active' : ''}`}
                      onClick={() => {
                        onSelectSource(src);
                        onClose();
                      }}
                    >
                      <MediaLogo source={src} />
                      <span className="group-row-name">{src.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </aside>
    </>
  );
};
