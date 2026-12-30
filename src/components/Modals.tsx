import React, { useState } from 'react';
import {
  CloudDownload,
  FolderPlus,
  Loader2,
  Plus,
  Rss,
  X,
} from 'lucide-react';
import type {
  ArticleDetail,
  FavoriteFolder,
  NewsGroup,
} from '../types';

/* =========================================================
 * 1. Favorite-to-Group Modal
 * ========================================================= */
interface FavoriteModalProps {
  article: ArticleDetail;
  currentGroupName: string;
  folders: FavoriteFolder[];
  currentFolderIds: string[];
  onClose: () => void;
  onSaveToFolder: (opts: { folderId?: string; folderName?: string; note: string }) => Promise<void>;
  onRemoveFromFolder: (folderId: string) => Promise<void>;
}

export const FavoriteModal: React.FC<FavoriteModalProps> = ({
  article,
  currentGroupName,
  folders,
  currentFolderIds,
  onClose,
  onSaveToFolder,
  onRemoveFromFolder,
}) => {
  const matchingExisting = folders.find((f) => f.name === currentGroupName);
  const [selectedFolderId, setSelectedFolderId] = useState<string>(
    currentFolderIds[0] ||
      matchingExisting?.id ||
      (currentGroupName && currentGroupName !== '全部' ? '__create_current__' : 'default')
  );
  const [customName, setCustomName] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      if (selectedFolderId === '__create_current__') {
        await onSaveToFolder({ folderName: currentGroupName, note });
      } else if (selectedFolderId === '__create_custom__') {
        if (!customName.trim()) {
          setSaving(false);
          return;
        }
        await onSaveToFolder({ folderName: customName.trim(), note });
      } else {
        await onSaveToFolder({ folderId: selectedFolderId, note });
      }
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal-card" onClick={(e) => e.stopPropagation()} onSubmit={handleSave}>
        <div className="modal-header">
          <h3>分组收藏文章</h3>
          <button type="button" className="mini-icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <div style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.45 }}>{article.title}</div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            收藏后将自动下载正文与全部配图到本地，断网可看并支持导出 ZIP。
          </div>

          {currentFolderIds.length > 0 && (
            <div>
              <div className="field-label">当前已加入的收藏分组（点击 × 移除）</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {currentFolderIds.map((fid) => {
                  const f = folders.find((x) => x.id === fid);
                  if (!f) return null;
                  return (
                    <span key={fid} className="tag-chip">
                      {f.name}
                      <button
                        type="button"
                        onClick={() => void onRemoveFromFolder(fid)}
                        style={{ display: 'inline-flex' }}
                        title="从此收藏组移除"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <label className="field-label">选择目标收藏分组</label>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {currentGroupName && currentGroupName !== '全部' && !matchingExisting && (
                <button
                  type="button"
                  className={`media-pick-item ${selectedFolderId === '__create_current__' ? 'picked' : ''}`}
                  style={{ padding: '9px 12px', border: '1px solid var(--border-subtle)' }}
                  onClick={() => setSelectedFolderId('__create_current__')}
                >
                  <FolderPlus size={14} />
                  <span>按当前新闻分组新建并归入「{currentGroupName}」</span>
                </button>
              )}

              {folders.map((f) => {
                const isSelected = selectedFolderId === f.id;
                const alreadyIn = currentFolderIds.includes(f.id);
                return (
                  <button
                    key={f.id}
                    type="button"
                    className={`media-pick-item ${isSelected ? 'picked' : ''}`}
                    style={{ padding: '9px 12px', border: '1px solid var(--border-subtle)' }}
                    onClick={() => setSelectedFolderId(f.id)}
                  >
                    <span style={{ flex: 1 }}>{f.name}</span>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {alreadyIn ? '已收藏' : `${f.count} 篇`}
                    </span>
                  </button>
                );
              })}

              <button
                type="button"
                className={`media-pick-item ${selectedFolderId === '__create_custom__' ? 'picked' : ''}`}
                style={{ padding: '9px 12px', border: '1px solid var(--border-subtle)' }}
                onClick={() => setSelectedFolderId('__create_custom__')}
              >
                <Plus size={14} />
                <span>新建其他收藏分组…</span>
              </button>

              {selectedFolderId === '__create_custom__' && (
                <input
                  className="text-input"
                  value={customName}
                  onChange={(e) => setCustomName(e.target.value)}
                  placeholder="输入新收藏分组名称"
                  autoFocus={typeof window !== 'undefined' && window.innerWidth >= 1100}
                />
              )}
            </div>
          </div>

          <div>
            <label className="field-label">阅读备注（可选）</label>
            <textarea
              className="textarea-input"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="记录一句摘录或标注，导出合集时一并保留…"
            />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            关闭
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving && <Loader2 size={14} className="spin" />}
            {saving ? '收藏下载中…' : '收藏并下载'}
          </button>
        </div>
      </form>
    </div>
  );
};

/* =========================================================
 * 2. Batch Group Offline Cache Modal
 * ========================================================= */
interface DownloadModalProps {
  group: NewsGroup;
  onClose: () => void;
  onStart: (opts: { groupId: string; count: number; includeImages: boolean; forceRefresh: boolean }) => Promise<void>;
}

export const DownloadModal: React.FC<DownloadModalProps> = ({ group, onClose, onStart }) => {
  const [count, setCount] = useState(20);
  const [includeImages, setIncludeImages] = useState(true);
  const [forceRefresh, setForceRefresh] = useState(false);
  const [starting, setStarting] = useState(false);

  const handleStart = async () => {
    setStarting(true);
    try {
      await onStart({ groupId: group.id, count, includeImages, forceRefresh });
      onClose();
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>分组离线缓存</h3>
          <button type="button" className="mini-icon-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">
          <div style={{ fontSize: 13.5, color: 'var(--text-secondary)' }}>
            缓存分组：<strong style={{ color: 'var(--text-primary)' }}>{group.name}</strong>
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            离线缓存用于无网时在「新闻」页流畅阅读本分组最新资讯（与「收藏」中自动下载的文章相互独立，可在设置中随时清理）。
          </div>

          <div>
            <label className="field-label">缓存最新文章数量</label>
            <div className="option-grid">
              {[10, 20, 50, 100].map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`option-tile ${count === n ? 'selected' : ''}`}
                  onClick={() => setCount(n)}
                >
                  {n} 篇
                </button>
              ))}
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeImages}
              onChange={(e) => setIncludeImages(e.target.checked)}
            />
            <span>同步缓存文章配图到本地（断网看图不裂图）</span>
          </label>

          <label style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={forceRefresh}
              onChange={(e) => setForceRefresh(e.target.checked)}
            />
            <span>重新抓取已缓存的文章（默认跳过已缓存条目以节省流量）</span>
          </label>
        </div>
        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={handleStart} disabled={starting}>
            <CloudDownload size={14} />
            {starting ? '启动中…' : `开始缓存 ${count} 篇`}
          </button>
        </div>
      </div>
    </div>
  );
};

/* =========================================================
 * 3. Add Custom RSS / Atom Source Modal
 * ========================================================= */
interface AddRssSourceModalProps {
  onClose: () => void;
  onAdd: (payload: { url: string; name?: string }) => Promise<void>;
}

export const AddRssSourceModal: React.FC<AddRssSourceModalProps> = ({ onClose, onAdd }) => {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setError('请输入 RSS 或 Atom 订阅地址');
      return;
    }
    if (!/^https?:\/\//i.test(cleanUrl)) {
      setError('地址需以 http:// 或 https:// 开头');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onAdd({ url: cleanUrl, name: name.trim() || undefined });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !submitting && onClose()}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>添加 RSS 订阅源</h3>
          <button type="button" className="mini-icon-btn" onClick={onClose} disabled={submitting}>
            <X size={18} />
          </button>
        </div>
        <form onSubmit={handleSubmit}>
          <div className="modal-body">
            <div>
              <label className="field-label">RSS / Atom 订阅地址</label>
              <input
                type="url"
                className="text-input"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com/feed.xml"
                autoFocus={typeof window !== 'undefined' && window.innerWidth >= 1100}
                disabled={submitting}
              />
            </div>

            <div>
              <label className="field-label">自定义名称（可选，留空自动获取）</label>
              <input
                type="text"
                className="text-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：阮一峰的网络日志"
                maxLength={40}
                disabled={submitting}
              />
            </div>

            <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              支持标准 RSS 2.0、Atom 1.0 与 RSSHub 订阅地址。添加后可直接在侧栏阅读，也可加入自定义分组混排或离线收藏。
            </div>

            {error && <div className="group-editor-error">{error}</div>}
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={submitting}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? <Loader2 size={14} className="spin" /> : <Rss size={14} />}
              <span>{submitting ? '正在验证并解析…' : '验证并添加'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
