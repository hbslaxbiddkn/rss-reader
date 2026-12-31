import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRightLeft,
  Bookmark,
  CheckSquare,
  FileArchive,
  FolderPlus,
  Image as ImageIcon,
  Menu,
  PanelLeftOpen,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { FavoriteArticle, FavoriteFolder } from '../types';
import { api, formatBytes, formatCjkSpacing, formatRelativeTime, resolveDisplayImage } from '../api/client';
import { ConfirmModal } from './ConfirmModal';
import { SwipeSelectableItem, useSlideMultiSelect } from './SwipeSelectableList';
import { useScrollHideSearch } from '../hooks/useScrollHideSearch';

interface FavoritesViewProps {
  folders: FavoriteFolder[];
  selectedFolderId: string;
  onSelectFolder: (folderId: string) => void;
  articles: FavoriteArticle[];
  selectedArticleId: string | null;
  onSelectArticle: (fav: FavoriteArticle) => void;
  onCreateFolder: (name: string, color: string) => Promise<void>;
  onDeleteFolder: (folder: FavoriteFolder) => Promise<void>;
  onBatchMoveArticles: (items: Array<{ articleId: string; folderId: string }>, toFolderId: string) => Promise<void>;
  onBatchRemoveArticles: (items: Array<{ articleId: string; folderId: string }>) => Promise<void>;
  onOpenDrawer: () => void;
  registerExitSelection?: (fn: (() => boolean) | null) => void;
}

export const FavoritesView: React.FC<FavoritesViewProps> = ({
  folders,
  selectedFolderId,
  onSelectFolder,
  articles,
  selectedArticleId,
  onSelectArticle,
  onCreateFolder,
  onDeleteFolder,
  onBatchMoveArticles,
  onBatchRemoveArticles,
  onOpenDrawer,
  registerExitSelection,
}) => {
  const [searchText, setSearchText] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [openSwipeKey, setOpenSwipeKey] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmText: string;
    action: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [moveTargets, setMoveTargets] = useState<Array<{ articleId: string; folderId: string }> | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const {
    searchHidden,
    handleListScroll,
    showSearch,
    onSearchFocus,
    onSearchBlur,
  } = useScrollHideSearch({
    keepVisible: Boolean(searchText.trim()),
    resetKey: selectedFolderId,
  });

  const totalCount = useMemo(() => folders.reduce((s, f) => s + f.count, 0), [folders]);
  const totalBytes = useMemo(() => folders.reduce((s, f) => s + (f.totalBytes || 0), 0), [folders]);

  const filteredArticles = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return articles;
    return articles.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.source.toLowerCase().includes(q) ||
        a.note.toLowerCase().includes(q) ||
        a.folderName.toLowerCase().includes(q)
    );
  }, [articles, searchText]);

  const itemKeys = useMemo(
    () => filteredArticles.map((a) => `${a.folderId}::${a.articleId}`),
    [filteredArticles]
  );

  const {
    selectionMode,
    setSelectionMode,
    selectedKeys,
    toggleKey,
    toggleSelectAll,
    startDragSelect,
  } = useSlideMultiSelect({
    itemKeys,
    scrollContainerRef: scrollRef,
  });

  useEffect(() => {
    if (!registerExitSelection) return;
    registerExitSelection(() => {
      if (selectionMode) {
        setSelectionMode(false);
        return true;
      }
      return false;
    });
    return () => registerExitSelection(null);
  }, [selectionMode, setSelectionMode, registerExitSelection]);

  const activeFolder = folders.find((f) => f.id === selectedFolderId) || null;

  const selectedItems = useMemo(() => {
    const out: Array<{ articleId: string; folderId: string }> = [];
    for (const a of filteredArticles) {
      if (selectedKeys.has(`${a.folderId}::${a.articleId}`)) {
        out.push({ articleId: a.articleId, folderId: a.folderId });
      }
    }
    return out;
  }, [filteredArticles, selectedKeys]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    await onCreateFolder(newName.trim(), '#18181b');
    setNewName('');
    setCreating(false);
  };

  const handleHeaderTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input, select, form, .search-box')) return;
    showSearch();
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const runConfirmed = async () => {
    if (!confirmState) return;
    setConfirmBusy(true);
    try {
      await confirmState.action();
      setConfirmState(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <section className="list-pane" aria-label="分组收藏">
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
              收藏
            </h2>
            <span className="pane-subtitle">
              {totalCount} 篇{totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ''}
            </span>
          </div>

          <div className="pane-actions">
            {filteredArticles.length > 0 && (
              <button
                type="button"
                className={`topbar-action ${selectionMode ? 'active' : ''}`}
                onClick={() => {
                  setOpenSwipeKey(null);
                  setSelectionMode(!selectionMode);
                }}
                title="批量选择"
              >
                <CheckSquare size={16} />
                <span>{selectionMode ? '完成' : '批量'}</span>
              </button>
            )}
            <button
              type="button"
              className={`topbar-action ${creating ? 'active' : ''}`}
              onClick={() => setCreating((v) => !v)}
              title="新建收藏分组"
            >
              <FolderPlus size={16} />
              <span>新建</span>
            </button>
          </div>
        </div>

        {creating && (
          <form
            onSubmit={handleCreate}
            style={{
              display: 'flex',
              gap: 6,
              padding: '8px 0',
              borderTop: '1px solid var(--border-subtle)',
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            <input
              className="text-input"
              style={{ padding: '6px 10px' }}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="输入新收藏分组名称（如：AI深度、待精读）"
              autoFocus={typeof window !== 'undefined' && window.innerWidth >= 1100}
            />
            <button type="submit" className="btn btn-primary btn-sm">
              创建
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setCreating(false)}
              aria-label="取消新建"
            >
              <X size={14} />
            </button>
          </form>
        )}

        {/* Flat Underline Folder Tabs */}
        <div className="folder-tabs">
          <button
            type="button"
            className={`folder-tab ${selectedFolderId === 'all' ? 'active' : ''}`}
            onClick={() => {
              setOpenSwipeKey(null);
              onSelectFolder('all');
            }}
          >
            <span>全部</span>
            <span>({totalCount})</span>
          </button>
          {folders.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`folder-tab ${selectedFolderId === f.id ? 'active' : ''}`}
              onClick={() => {
                setOpenSwipeKey(null);
                onSelectFolder(f.id);
              }}
            >
              <span>{f.name}</span>
              <span>({f.count})</span>
            </button>
          ))}
        </div>

        {activeFolder && (activeFolder.count > 0 || activeFolder.id !== 'default') && (
          <div className="folder-actions-row">
            {activeFolder.count > 0 && (
              <>
                <button
                  type="button"
                  className="flat-text-action"
                  onClick={() => void api.exportFavoriteZip(activeFolder.id, 'markdown')}
                >
                  <FileArchive size={13} />
                  <span>导出 Markdown</span>
                </button>
                <button
                  type="button"
                  className="flat-text-action"
                  onClick={() => void api.exportFavoriteZip(activeFolder.id, 'html')}
                >
                  <FileArchive size={13} />
                  <span>导出 HTML</span>
                </button>
              </>
            )}
            {activeFolder.id !== 'default' && (
              <button
                type="button"
                className="flat-text-action danger"
                style={{ marginLeft: 'auto' }}
                onClick={() =>
                  setConfirmState({
                    title: '确认删除收藏分组',
                    message: `确定删除收藏分组「${activeFolder.name}」及其内的 ${activeFolder.count} 篇收藏和本地离线图片吗？此操作不可撤销。`,
                    confirmText: '确认删除',
                    action: () => onDeleteFolder(activeFolder),
                  })
                }
              >
                <Trash2 size={13} />
                <span>删除分组</span>
              </button>
            )}
          </div>
        )}

        <div className={`search-collapsible ${searchHidden ? 'collapsed' : ''}`}>
          <div className="search-box">
            <Search size={14} color="var(--text-muted)" />
            <input
              type="search"
              enterKeyHint="search"
              value={searchText}
              onFocus={onSearchFocus}
              onBlur={onSearchBlur}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="搜索"
            />
            {searchText && (
              <button
                type="button"
                className="mini-icon-btn"
                onClick={() => setSearchText('')}
                aria-label="清空输入"
              >
                <X size={15} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Batch Multi-Select Toolbar */}
      {selectionMode && (
        <div className="batch-bar">
          <strong>已选 {selectedKeys.size} 项</strong>
          <button type="button" className="btn btn-secondary btn-sm" onClick={toggleSelectAll}>
            {selectedKeys.size === filteredArticles.length && filteredArticles.length > 0 ? '取消全选' : '全选'}
          </button>
          {folders.length > 1 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={selectedItems.length === 0}
              onClick={() => setMoveTargets(selectedItems)}
            >
              <ArrowRightLeft size={13} />
              移动 ({selectedItems.length})
            </button>
          )}
          <button
            type="button"
            className="btn btn-danger-solid btn-sm"
            disabled={selectedItems.length === 0}
            onClick={() =>
              setConfirmState({
                title: '确认批量移除收藏',
                message: `确定移除选中的 ${selectedItems.length} 篇收藏及未被引用的本地离线图片吗？此操作不可撤销。`,
                confirmText: `确认移除 (${selectedItems.length})`,
                action: async () => {
                  await onBatchRemoveArticles(selectedItems);
                  setSelectionMode(false);
                },
              })
            }
          >
            <Trash2 size={13} />
            移除 ({selectedItems.length})
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: 'auto' }}
            onClick={() => setSelectionMode(false)}
          >
            取消
          </button>
          <div className="batch-bar-hint">按住左侧圆圈或长按条目上下滑动可连续多选</div>
        </div>
      )}

      <div
        className="list-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          handleListScroll(e.currentTarget.scrollTop);
          if (openSwipeKey) setOpenSwipeKey(null);
        }}
      >
        {filteredArticles.length === 0 ? (
          <div className="reader-empty" style={{ minHeight: 240 }}>
            <Bookmark size={30} strokeWidth={1.5} />
            <div>该收藏分组下暂无文章</div>
            <div style={{ fontSize: 12.5, maxWidth: 280 }}>
              阅读新闻时点击「收藏」即可归类并自动下载正文与配图；左滑条目可移除，长按可批量多选。
            </div>
          </div>
        ) : (
          filteredArticles.map((fav, idx) => {
            const key = `${fav.folderId}::${fav.articleId}`;
            return (
              <SwipeSelectableItem
                key={key}
                itemKey={key}
                index={idx}
                selected={selectedKeys.has(key)}
                selectionMode={selectionMode}
                isActiveCard={selectedArticleId === fav.articleId}
                isOpenSwipe={openSwipeKey === key}
                showMoveAction={folders.length > 1}
                deleteLabel="移除"
                onOpenSwipeChange={setOpenSwipeKey}
                onClickCard={() => onSelectArticle(fav)}
                onToggleSelect={() => toggleKey(key)}
                onStartDragSelect={startDragSelect}
                onRequestMove={() => setMoveTargets([{ articleId: fav.articleId, folderId: fav.folderId }])}
                onRequestDelete={() =>
                  setConfirmState({
                    title: '确认移除收藏',
                    message: `确定从「${fav.folderName}」移除《${fav.title}》及本地离线图片吗？`,
                    confirmText: '确认移除',
                    action: () => onBatchRemoveArticles([{ articleId: fav.articleId, folderId: fav.folderId }]),
                  })
                }
              >
                <div className="feed-card-body">
                  <div className="feed-card-title">{formatCjkSpacing(fav.title)}</div>
                  <div className="feed-card-meta">
                    <span>{fav.folderName}</span>
                    <span>·</span>
                    <span>{formatCjkSpacing(fav.source || '未知来源')}</span>
                    <span>·</span>
                    <span>{formatRelativeTime(fav.date || fav.createdAt)}</span>
                    {fav.totalBytes > 0 && (
                      <>
                        <span>·</span>
                        <span>{formatBytes(fav.totalBytes)}</span>
                      </>
                    )}
                    {fav.assetCount > 0 && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                        <ImageIcon size={11} />
                        {fav.assetCount}
                      </span>
                    )}
                  </div>
                  {fav.note && (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                      备注：{fav.note}
                    </div>
                  )}
                </div>
                {(fav.localCover || fav.img) && (
                  <img
                    className="feed-card-thumb"
                    src={resolveDisplayImage(fav.localCover || fav.img)}
                    alt=""
                    width={84}
                    height={62}
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    onError={(e) => {
                      (e.currentTarget as HTMLImageElement).style.display = 'none';
                    }}
                  />
                )}
              </SwipeSelectableItem>
            );
          })
        )}
      </div>

      {/* Move Folder Modal */}
      {moveTargets && (
        <div className="modal-backdrop" onClick={() => setMoveTargets(null)}>
          <div className="modal-card" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>移动 {moveTargets.length} 篇收藏至分组</h3>
              <button type="button" className="mini-icon-btn" onClick={() => setMoveTargets(null)}>
                <X size={18} />
              </button>
            </div>
            <div className="modal-body" style={{ padding: 0, gap: 0 }}>
              {folders.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="settings-row"
                  onClick={async () => {
                    const targets = moveTargets;
                    setMoveTargets(null);
                    await onBatchMoveArticles(targets, f.id);
                    if (selectionMode) setSelectionMode(false);
                  }}
                >
                  <span className="settings-row-title">{f.name}</span>
                  <span className="settings-row-right">{f.count} 篇</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Explicit Delete Confirmation Modal */}
      {confirmState && (
        <ConfirmModal
          title={confirmState.title}
          message={confirmState.message}
          confirmText={confirmState.confirmText}
          busy={confirmBusy}
          onConfirm={() => void runConfirmed()}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </section>
  );
};
