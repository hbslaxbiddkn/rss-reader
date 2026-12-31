import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  BarChart3,
  Clock,
  FileText,
  Menu,
  PanelLeftOpen,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { ColdStagingStats, HistoryFilter, NewsGroup, ReadHistoryItem } from '../types';
import { api, formatBytes, formatCjkSpacing } from '../api/client';
import {
  formatDateGroupHeader,
  formatHistoryClock,
  getIsoWeekKey,
  getLocalDateKey,
  getLocalMonthKey,
} from '../utils/historyText';
import { ConfirmModal } from './ConfirmModal';
import { SwipeSelectableItem } from './SwipeSelectableList';
import { useScrollHideSearch } from '../hooks/useScrollHideSearch';

interface HistoryViewProps {
  items: ReadHistoryItem[];
  groups: NewsGroup[];
  filter: HistoryFilter;
  onChangeFilter: (next: HistoryFilter) => void;
  selectedArticleId: string | null;
  onSelectItem: (item: ReadHistoryItem) => void;
  onDeleteItem: (articleId: string) => Promise<void>;
  onClearAll: () => Promise<void>;
  onOpenSyncModal: () => void;
  onOpenDrawer: () => void;
  scrollTopTrigger?: number;
}

type StatsPeriod = 'week' | 'month' | 'year' | 'all';

function formatCharCount(chars: number): string {
  if (!chars || chars <= 0) return '0 字';
  if (chars >= 10000) return `${(chars / 10000).toFixed(1)} 万字`;
  return `${chars.toLocaleString()} 字`;
}

export const HistoryView: React.FC<HistoryViewProps> = ({
  items,
  groups,
  filter,
  onChangeFilter,
  selectedArticleId,
  onSelectItem,
  onDeleteItem,
  onClearAll,
  onOpenSyncModal,
  onOpenDrawer,
  scrollTopTrigger = 0,
}) => {
  const [searchText, setSearchText] = useState('');
  const [fulltextMode, setFulltextMode] = useState(false);
  const [fulltextHits, setFulltextHits] = useState<ReadHistoryItem[] | null>(null);
  const [fulltextLoading, setFulltextLoading] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const [statsPeriod, setStatsPeriod] = useState<StatsPeriod>('month');
  const [stagingStats, setStagingStats] = useState<ColdStagingStats | null>(null);
  const [openSwipeKey, setOpenSwipeKey] = useState<string | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(80);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { searchHidden, handleListScroll, showSearch, onSearchFocus, onSearchBlur } = useScrollHideSearch({
    keepVisible: Boolean(searchText.trim()),
    resetKey: `${filter.kind}:${'label' in filter ? filter.label : 'all'}`,
  });

  useEffect(() => {
    if (scrollTopTrigger > 0) {
      showSearch();
      scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, [scrollTopTrigger, showSearch]);

  // Reset pagination when filter/search changes
  useEffect(() => {
    setVisibleLimit(80);
  }, [filter, searchText, fulltextMode]);

  // Fetch cold staging footprint when stats panel expands
  useEffect(() => {
    if (!statsOpen) return;
    void api
      .getColdStagingStats()
      .then((res) => setStagingStats(res.stats))
      .catch(() => undefined);
  }, [statsOpen, items.length]);

  // Debounced full-text search against Scheme B `read_history_content`
  useEffect(() => {
    const q = searchText.trim();
    if (!fulltextMode || !q) {
      setFulltextHits(null);
      setFulltextLoading(false);
      return;
    }
    let cancelled = false;
    setFulltextLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .getReadHistory({
          full: true,
          q,
          fulltext: true,
          sourceId: filter.kind === 'source' ? filter.sourceId : undefined,
          weekKey: filter.kind === 'week' ? filter.weekKey : undefined,
          monthKey: filter.kind === 'month' ? filter.monthKey : undefined,
        })
        .then((res) => {
          if (!cancelled) {
            setFulltextHits(res.items || []);
          }
        })
        .catch(() => {
          if (!cancelled) setFulltextHits([]);
        })
        .finally(() => {
          if (!cancelled) setFulltextLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchText, fulltextMode, filter]);

  const activeGroupMediaSet = useMemo(() => {
    if (filter.kind !== 'group') return null;
    const g = groups.find((x) => x.id === filter.groupId);
    if (!g) return null;
    return new Set(g.mediaIds);
  }, [filter, groups]);

  const scopedItems = useMemo(() => {
    const base = fulltextMode && searchText.trim() && fulltextHits !== null ? fulltextHits : items;
    const filteredByScope = base.filter((it) => {
      if (filter.kind === 'source') return it.sourceId === filter.sourceId;
      if (filter.kind === 'week') return (it.weekKey || getIsoWeekKey(it.lastReadAt)) === filter.weekKey;
      if (filter.kind === 'month') return getLocalMonthKey(it.lastReadAt) === filter.monthKey;
      if (filter.kind === 'group') {
        const g = groups.find((x) => x.id === filter.groupId);
        if (!g) return true;
        if (activeGroupMediaSet && activeGroupMediaSet.size > 0 && it.sourceId && activeGroupMediaSet.has(it.sourceId)) {
          return true;
        }
        if (g.keywords.length > 0) {
          const titleLower = it.title.toLowerCase();
          if (g.keywords.some((kw) => titleLower.includes(kw.toLowerCase()))) return true;
        }
        return activeGroupMediaSet ? activeGroupMediaSet.size === 0 && g.keywords.length === 0 : true;
      }
      return true;
    });

    const q = searchText.trim().toLowerCase();
    if (!q || fulltextMode) return filteredByScope;
    const terms = q.split(/[\s,，]+/).filter(Boolean);
    return filteredByScope.filter((it) => {
      const hay = `${it.title} ${it.source}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }, [items, fulltextMode, searchText, fulltextHits, filter, groups, activeGroupMediaSet]);

  // Compute lightweight stats for the expandable overview panel
  const statsData = useMemo(() => {
    if (!statsOpen) return null;
    const now = new Date();
    const curWeek = getIsoWeekKey(now);
    const curMonth = getLocalMonthKey(now.toISOString());
    const curYear = String(now.getFullYear());

    const inPeriod = items.filter((it) => {
      if (statsPeriod === 'week') return (it.weekKey || getIsoWeekKey(it.lastReadAt)) === curWeek;
      if (statsPeriod === 'month') return getLocalMonthKey(it.lastReadAt) === curMonth;
      if (statsPeriod === 'year') return (it.lastReadAt || '').startsWith(curYear);
      return true;
    });

    const days = new Set<string>();
    const sourceMap = new Map<string, { sourceId: string; source: string; count: number }>();
    const monthMap = new Map<string, number>();
    let totalChars = 0;

    for (const it of inPeriod) {
      const dk = getLocalDateKey(it.lastReadAt);
      if (dk) days.add(dk);
      totalChars += it.charCount || 0;
      const srcName = it.source || '未知媒体';
      const sk = it.sourceId || srcName;
      const cur = sourceMap.get(sk);
      if (cur) cur.count++;
      else sourceMap.set(sk, { sourceId: it.sourceId, source: srcName, count: 1 });
      const mk = getLocalMonthKey(it.lastReadAt);
      if (mk) monthMap.set(mk, (monthMap.get(mk) || 0) + 1);
    }

    const topSources = Array.from(sourceMap.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    const maxSourceCount = topSources[0]?.count || 1;

    const months = Array.from(monthMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-8);
    const maxMonthCount = months.reduce((m, [, c]) => Math.max(m, c), 1);

    const activeDays = days.size;
    const dailyAvg = activeDays > 0 ? (inPeriod.length / activeDays).toFixed(1) : '0';

    return {
      count: inPeriod.length,
      totalChars,
      activeDays,
      dailyAvg,
      topSources,
      maxSourceCount,
      months,
      maxMonthCount,
    };
  }, [statsOpen, items, statsPeriod]);

  // Group visible items by local date (今天 / 昨天 / YYYY-MM-DD)
  const visibleSlice = useMemo(() => scopedItems.slice(0, visibleLimit), [scopedItems, visibleLimit]);
  const dateGroups = useMemo(() => {
    const groupsOut: Array<{ dateKey: string; label: string; rows: ReadHistoryItem[] }> = [];
    let current: { dateKey: string; label: string; rows: ReadHistoryItem[] } | null = null;
    for (const it of visibleSlice) {
      const dk = getLocalDateKey(it.lastReadAt);
      if (!current || current.dateKey !== dk) {
        current = { dateKey: dk, label: formatDateGroupHeader(dk), rows: [] };
        groupsOut.push(current);
      }
      current.rows.push(it);
    }
    return groupsOut;
  }, [visibleSlice]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    handleListScroll(e.currentTarget.scrollTop);
    const el = e.currentTarget;
    if (visibleLimit < scopedItems.length && el.scrollHeight - el.scrollTop - el.clientHeight < 420) {
      setVisibleLimit((prev) => Math.min(scopedItems.length, prev + 80));
    }
  };

  const handleHeaderTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, .search-box')) return;
    showSearch();
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const titleLabel = filter.kind === 'all' ? '历史' : `历史 · ${filter.label}`;

  return (
    <section className="list-pane history-pane" aria-label="浏览历史">
      <div className="pane-header" onClick={handleHeaderTap}>
        <div className="pane-header-top">
          <div className="pane-title-wrap">
            <button
              type="button"
              className="topbar-action sidebar-expand-trigger"
              onClick={onOpenDrawer}
              title="按分组/媒体/时间筛选历史"
              aria-label="打开筛选侧栏"
            >
              <Menu size={19} className="tablet-mobile-icon" />
              <PanelLeftOpen size={18} className="desktop-expand-icon" />
            </button>
            <h2 className="pane-title" style={{ cursor: 'pointer' }} title={titleLabel}>
              {titleLabel}
            </h2>
            {filter.kind !== 'all' && (
              <button
                type="button"
                className="mini-icon-btn"
                onClick={() => onChangeFilter({ kind: 'all' })}
                title="清除筛选，查看全部历史"
                aria-label="清除筛选"
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div className="pane-actions">
            <button
              type="button"
              className={`topbar-action ${statsOpen ? 'active' : ''}`}
              onClick={() => setStatsOpen((v) => !v)}
              title="展开/收起阅读统计"
              aria-label="阅读统计"
            >
              <BarChart3 size={16} />
              <span className="btn-label">统计</span>
            </button>
            <button
              type="button"
              className="topbar-action"
              onClick={onOpenSyncModal}
              title="多端局域网同步与周度冷归档"
              aria-label="同步与归档"
            >
              <ArrowUpDown size={16} />
              <span className="btn-label">同步</span>
            </button>
            {items.length > 0 && (
              <button
                type="button"
                className="topbar-action"
                onClick={() => setConfirmClearOpen(true)}
                title="清空全部浏览历史"
                aria-label="清空历史"
              >
                <Trash2 size={15} />
              </button>
            )}
          </div>
        </div>

        <div className={`search-collapsible ${searchHidden ? 'collapsed' : ''}`}>
          <div className="search-box history-search-box">
            <Search size={15} color="var(--text-muted)" />
            <input
              type="text"
              placeholder="搜索"
              value={searchText}
              onFocus={onSearchFocus}
              onBlur={onSearchBlur}
              onChange={(e) => setSearchText(e.target.value)}
            />
            {searchText && (
              <button
                type="button"
                className="mini-icon-btn"
                onClick={() => setSearchText('')}
                aria-label="清除搜索"
              >
                <X size={14} />
              </button>
            )}
            <button
              type="button"
              className={`history-fulltext-toggle ${fulltextMode ? 'active' : ''}`}
              onClick={() => setFulltextMode((v) => !v)}
              title="切换是否检索本地纯文本全文（方案 B）"
            >
              <FileText size={12} />
              <span>搜全文</span>
            </button>
          </div>
        </div>
      </div>

      {/* Collapsible lightweight reading stats overview */}
      {statsOpen && statsData && (
        <div className="history-stats-panel">
          <div className="history-stats-top">
            <div className="history-period-tabs">
              {(
                [
                  ['week', '本周'],
                  ['month', '本月'],
                  ['year', '今年'],
                  ['all', '全部'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`history-period-btn ${statsPeriod === key ? 'active' : ''}`}
                  onClick={() => setStatsPeriod(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="mini-icon-btn"
              onClick={() => setStatsOpen(false)}
              aria-label="收起统计"
            >
              <X size={14} />
            </button>
          </div>

          <div className="history-kpi-grid">
            <div className="history-kpi-card">
              <span className="history-kpi-label">阅读篇数</span>
              <strong className="history-kpi-value">{statsData.count}</strong>
            </div>
            <div className="history-kpi-card">
              <span className="history-kpi-label">累计字数</span>
              <strong className="history-kpi-value">{formatCharCount(statsData.totalChars)}</strong>
            </div>
            <div className="history-kpi-card">
              <span className="history-kpi-label">活跃天数</span>
              <strong className="history-kpi-value">{statsData.activeDays} 天</strong>
            </div>
            <div className="history-kpi-card">
              <span className="history-kpi-label">日均阅读</span>
              <strong className="history-kpi-value">{statsData.dailyAvg} 篇</strong>
            </div>
          </div>

          {statsData.topSources.length > 0 && (
            <div className="history-stats-bars">
              <div className="history-stats-subtitle">常看媒体 Top {statsData.topSources.length}（点击筛选）</div>
              {statsData.topSources.map((s) => (
                <button
                  key={s.sourceId || s.source}
                  type="button"
                  className="history-bar-row"
                  onClick={() => {
                    if (s.sourceId) {
                      onChangeFilter({ kind: 'source', sourceId: s.sourceId, label: s.source });
                    }
                  }}
                >
                  <span className="history-bar-name">{s.source}</span>
                  <span className="history-bar-track">
                    <span
                      className="history-bar-fill"
                      style={{ width: `${Math.max(8, Math.round((s.count / statsData.maxSourceCount) * 100))}%` }}
                    />
                  </span>
                  <span className="history-bar-val">{s.count}</span>
                </button>
              ))}
            </div>
          )}

          {(statsPeriod === 'year' || statsPeriod === 'all') && statsData.months.length > 1 && (
            <div className="history-month-strip">
              {statsData.months.map(([mk, cnt]) => (
                <button
                  key={mk}
                  type="button"
                  className="history-month-col"
                  title={`${mk}：${cnt} 篇`}
                  onClick={() => onChangeFilter({ kind: 'month', monthKey: mk, label: mk })}
                >
                  <span className="history-month-bar-wrap">
                    <span
                      className="history-month-bar"
                      style={{ height: `${Math.max(12, Math.round((cnt / statsData.maxMonthCount) * 100))}%` }}
                    />
                  </span>
                  <span className="history-month-label">{mk.slice(5)}月</span>
                </button>
              ))}
            </div>
          )}

          {stagingStats && (
            <div className="history-stats-foot">
              <span>
                本地已存纯文本 {stagingStats.contentCount}/{stagingStats.articleCount} 篇
                {stagingStats.totalBytes > 0 ? ` · 暂存冷图文 ${formatBytes(stagingStats.totalBytes)}` : ''}
              </span>
              <button type="button" className="history-stats-link" onClick={onOpenSyncModal}>
                同步与归档 →
              </button>
            </div>
          )}
        </div>
      )}

      <div className="list-scroll" ref={scrollRef} onScroll={handleScroll}>
        {fulltextLoading ? (
          <div className="empty-state">
            <span>正在检索本地全文快照…</span>
          </div>
        ) : scopedItems.length === 0 ? (
          <div className="empty-state">
            <Clock size={34} strokeWidth={1.5} color="var(--text-muted)" />
            <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>
              {searchText.trim()
                ? '没有匹配的浏览历史'
                : filter.kind !== 'all'
                  ? `「${filter.label}」下暂无浏览历史`
                  : '暂无浏览历史'}
            </div>
            <div style={{ fontSize: 13 }}>
              {searchText.trim()
                ? fulltextMode
                  ? '可尝试换个关键词或关闭「搜全文」'
                  : '可点击右侧「搜全文」检索已保存的文章正文'
                : '阅读任意新闻后，将自动在本地保存记录与纯文本快照'}
            </div>
          </div>
        ) : (
          <>
            {dateGroups.map((grp) => (
              <div key={grp.dateKey || 'earlier'} className="history-date-group">
                <div className="history-date-header">
                  <span>{grp.label}</span>
                  <span className="history-date-count">{grp.rows.length} 篇</span>
                </div>
                {grp.rows.map((it, idx) => {
                  const isActive = selectedArticleId === it.articleId;
                  return (
                    <SwipeSelectableItem
                      key={it.articleId}
                      itemKey={it.articleId}
                      index={idx}
                      selected={false}
                      selectionMode={false}
                      isActiveCard={isActive}
                      isOpenSwipe={openSwipeKey === it.articleId}
                      showMoveAction={false}
                      deleteLabel="删除"
                      onOpenSwipeChange={setOpenSwipeKey}
                      onClickCard={() => onSelectItem(it)}
                      onToggleSelect={() => undefined}
                      onStartDragSelect={() => undefined}
                      onRequestDelete={() => {
                        setOpenSwipeKey(null);
                        void onDeleteItem(it.articleId);
                      }}
                    >
                      <div className={`feed-card history-card ${isActive ? 'active' : ''}`}>
                        <div className="feed-card-body">
                          <div className="feed-card-title">{formatCjkSpacing(it.title || '无标题')}</div>
                          <div className="feed-card-meta">
                            <span>{formatCjkSpacing(it.source || '未知来源')}</span>
                            <span>·</span>
                            <span>{formatHistoryClock(it.lastReadAt)}</span>
                            {it.charCount > 0 && (
                              <>
                                <span>·</span>
                                <span>{formatCharCount(it.charCount)}</span>
                              </>
                            )}
                            {it.readCount > 1 && (
                              <>
                                <span>·</span>
                                <span>读 {it.readCount} 次</span>
                              </>
                            )}
                            {it.hasContent && (
                              <span className="history-mini-tag" title="本地已存方案 B 纯文本快照">
                                文本
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="history-row-del-btn desktop-only-btn"
                          title="删除此条历史（同时恢复文章未读状态）"
                          aria-label="删除历史"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onDeleteItem(it.articleId);
                          }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </SwipeSelectableItem>
                  );
                })}
              </div>
            ))}
            {visibleLimit < scopedItems.length && (
              <div className="load-more-row">
                <button
                  type="button"
                  className="load-more-btn"
                  onClick={() => setVisibleLimit((prev) => Math.min(scopedItems.length, prev + 120))}
                >
                  继续加载（已显示 {visibleLimit} / {scopedItems.length} 条）
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {confirmClearOpen && (
        <ConfirmModal
          title="清空全部浏览历史"
          message={`确定清空全部 ${items.length} 条浏览历史及本地全文快照吗？列表中的文章将同步恢复为未读状态。`}
          confirmText="确认清空"
          danger
          busy={confirmBusy}
          onCancel={() => setConfirmClearOpen(false)}
          onConfirm={async () => {
            setConfirmBusy(true);
            try {
              await onClearAll();
              setConfirmClearOpen(false);
            } finally {
              setConfirmBusy(false);
            }
          }}
        />
      )}
    </section>
  );
};
