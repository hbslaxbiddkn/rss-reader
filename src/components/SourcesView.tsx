import React, { useMemo, useState } from 'react';
import { FolderPlus, Globe, Menu, RefreshCw, Search } from 'lucide-react';
import type { MediaSource } from '../types';
import { resolveDisplayImage } from '../api/client';

interface SourcesViewProps {
  sources: MediaSource[];
  loading: boolean;
  onRefresh: () => void;
  onOpenSourceFeed: (source: MediaSource) => void;
  onCreateGroupWithSources: (sourceIds: string[]) => void;
  onOpenDrawer: () => void;
}

export const SourcesView: React.FC<SourcesViewProps> = ({
  sources,
  loading,
  onRefresh,
  onOpenSourceFeed,
  onCreateGroupWithSources,
  onOpenDrawer,
}) => {
  const [query, setQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sources;
    return sources.filter(
      (s) => s.name.toLowerCase().includes(q) || s.url.toLowerCase().includes(q)
    );
  }, [sources, query]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <section className="list-pane" style={{ borderRight: 'none' }} aria-label="媒体源目录">
      <div className="pane-header">
        <div className="pane-header-top">
          <div className="pane-title-wrap">
            <button
              type="button"
              className="btn btn-ghost btn-icon mobile-only"
              onClick={onOpenDrawer}
              aria-label="打开菜单"
            >
              <Menu size={18} />
            </button>
            <h2 className="pane-title">媒体源目录 ({sources.length})</h2>
          </div>
          <div className="pane-actions">
            {selectedIds.size > 0 && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  onCreateGroupWithSources(Array.from(selectedIds));
                  setSelectedIds(new Set());
                }}
              >
                <FolderPlus size={14} />
                用已选 {selectedIds.size} 个建分组
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary btn-icon"
              onClick={onRefresh}
              disabled={loading}
              title="刷新媒体源列表"
            >
              <RefreshCw size={15} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div className="search-box">
          <Search size={14} color="var(--text-muted)" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 41 个接入媒体源名称或 RSS 地址…"
          />
        </div>
      </div>

      <div className="list-scroll" style={{ padding: 0 }}>
        <div className="sources-grid">
          {filtered.map((src) => {
            const checked = selectedIds.has(src.id);
            return (
              <div
                key={src.id}
                className="source-card"
                style={checked ? { borderColor: 'var(--accent)', background: 'var(--bg-active)' } : undefined}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleSelect(src.id)}
                  aria-label={`选择 ${src.name}`}
                  style={{ width: 16, height: 16, cursor: 'pointer' }}
                />
                {src.logo ? (
                  <img
                    className="source-avatar"
                    src={resolveDisplayImage(src.logo)}
                    alt=""
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = 'none';
                    }}
                  />
                ) : (
                  <span
                    className="source-avatar"
                    style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <Globe size={18} color="var(--text-muted)" />
                  </span>
                )}
                <button
                  type="button"
                  style={{ flex: 1, minWidth: 0, textAlign: 'left' }}
                  onClick={() => onOpenSourceFeed(src)}
                >
                  <div style={{ fontWeight: 600, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {src.name}
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                    ID #{src.id} · {src.full === 1 ? '全文源' : '摘要抓取'}
                  </div>
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
};
