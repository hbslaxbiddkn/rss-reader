import React, { useMemo, useRef, useState } from 'react';
import { ChevronRight, Menu, PanelLeftOpen, RefreshCw, Search } from 'lucide-react';
import type { NewsGroup } from '../types';
import { useScrollHideSearch } from '../hooks/useScrollHideSearch';

interface OfficialGroupsViewProps {
  groups: NewsGroup[];
  selectedGroupId: string;
  loading: boolean;
  onRefresh: () => void;
  onOpenGroup: (groupId: string) => void;
  onEditGroup: (group: NewsGroup) => void;
  onOpenDrawer: () => void;
}

export const OfficialGroupsView: React.FC<OfficialGroupsViewProps> = ({
  groups,
  selectedGroupId,
  loading,
  onRefresh,
  onOpenGroup,
  onEditGroup,
  onOpenDrawer,
}) => {
  const [query, setQuery] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const {
    searchHidden,
    handleListScroll,
    showSearch,
    onSearchFocus,
    onSearchBlur,
  } = useScrollHideSearch({
    keepVisible: Boolean(query.trim()),
  });

  const officialGroups = useMemo(
    () =>
      groups.filter(
        (g) =>
          g.kind === 'official' &&
          g.id !== 'official:1' &&
          !(g.mediaIds.length === 0 && g.keywords.length === 0)
      ),
    [groups]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return officialGroups;
    return officialGroups.filter(
      (g) =>
        g.name.toLowerCase().includes(q) ||
        g.keywords.some((k) => k.toLowerCase().includes(q))
    );
  }, [officialGroups, query]);

  const handleHeaderTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, .search-box')) return;
    showSearch();
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  return (
    <section className="list-pane" style={{ borderRight: 'none' }} aria-label="官方分组">
      <div className="pane-header" onClick={handleHeaderTap}>
        <div className="pane-header-top">
          <div className="pane-title-wrap">
            <button
              type="button"
              className="topbar-action sidebar-expand-trigger"
              onClick={onOpenDrawer}
              title="展开侧栏 (Ctrl+B)"
              aria-label="打开菜单"
            >
              <Menu size={19} className="tablet-mobile-icon" />
              <PanelLeftOpen size={18} className="desktop-expand-icon" />
            </button>
            <h2 className="pane-title" style={{ cursor: 'pointer' }}>
              官方分组
            </h2>
            <span className="pane-subtitle">{officialGroups.length} 个</span>
          </div>
          <div className="pane-actions">
            <button
              type="button"
              className="topbar-action"
              onClick={onRefresh}
              disabled={loading}
              title="刷新官方分组"
              aria-label="刷新官方分组"
            >
              <RefreshCw size={16} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className={`search-collapsible ${searchHidden ? 'collapsed' : ''}`}>
          <div className="search-box">
            <Search size={14} color="var(--text-muted)" />
            <input
              type="search"
              value={query}
              onFocus={onSearchFocus}
              onBlur={onSearchBlur}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索官方分组名称或关键词…"
            />
          </div>
        </div>
      </div>

      <div
        className="list-scroll"
        ref={scrollRef}
        onScroll={(e) => handleListScroll(e.currentTarget.scrollTop)}
      >
        <div className="official-list">
          {filtered.map((g) => {
            const isActive = g.id === selectedGroupId;
            const subCount = g.mediaIds.length + g.keywords.length;
            const summary =
              [
                g.mediaIds.length > 0 ? `${g.mediaIds.length} 个指定媒体` : '',
                g.keywords.length > 0
                  ? `${g.keywords.length} 个关键词：${g.keywords.slice(0, 4).join(' / ')}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ') || '暂无订阅项';

            return (
              <div key={g.id} className={`official-row official-row-split ${isActive ? 'active' : ''}`}>
                <button
                  type="button"
                  className="official-row-main"
                  onClick={() => onOpenGroup(g.id)}
                >
                  <div className="official-row-title-line">
                    <span
                      style={{
                        fontSize: 'var(--text-md)',
                        fontWeight: isActive ? 600 : 400,
                        color: 'var(--text-primary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {g.name}
                    </span>
                    {g.isOverridden && <span className="group-overridden-badge">已自定义</span>}
                  </div>
                  <div
                    style={{
                      fontSize: 'var(--text-xs)',
                      color: 'var(--text-muted)',
                      marginTop: 3,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {summary}
                  </div>
                </button>
                <button
                  type="button"
                  className="official-row-meta-btn"
                  title={`管理「${g.name}」订阅配置（共 ${subCount} 项）`}
                  aria-label={`编辑官方分组 ${g.name}`}
                  onClick={() => onEditGroup(g)}
                >
                  <span>{subCount}</span>
                  <ChevronRight size={15} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
};
