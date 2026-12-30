import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { MediaSource, NewsGroup } from '../types';
import { MediaLogo } from './MediaLogo';
import { ConfirmModal } from './ConfirmModal';

interface CustomGroupsViewProps {
  editing: NewsGroup | null;
  sources: MediaSource[];
  sourcesLoading?: boolean;
  sourcesError?: string | null;
  onRetrySources?: () => void;
  onBack: () => void;
  onSaveGroup: (payload: {
    id?: string;
    kind: 'custom' | 'official';
    name: string;
    mediaIds: string[];
    keywords: string[];
  }) => Promise<void>;
  onDeleteCustomGroup: (group: NewsGroup) => Promise<void>;
  onResetOfficialGroup: (group: NewsGroup) => Promise<void>;
}

const MAX_NAME_LEN = 20;
const MAX_KEYWORDS = 100;

export const CustomGroupsView: React.FC<CustomGroupsViewProps> = ({
  editing,
  sources,
  sourcesLoading = false,
  sourcesError = null,
  onRetrySources,
  onBack,
  onSaveGroup,
  onDeleteCustomGroup,
  onResetOfficialGroup,
}) => {
  const isOfficial = editing?.kind === 'official';
  const isEditingExisting = Boolean(editing);

  const [name, setName] = useState(editing?.name || '');
  const [selectedMedia, setSelectedMedia] = useState<Set<string>>(() => new Set(editing?.mediaIds || []));
  const [keywords, setKeywords] = useState<string[]>(editing?.keywords || []);
  const [kwInput, setKwInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [confirmMode, setConfirmMode] = useState<null | 'delete' | 'reset'>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    setName(editing?.name || '');
    setSelectedMedia(new Set(editing?.mediaIds || []));
    setKeywords(editing?.keywords || []);
    setKwInput('');
    setError('');
    setSaving(false);
    setConfirmMode(null);
  }, [editing]);

  const toggleMedia = (id: string) => {
    setSelectedMedia((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (error) setError('');
  };

  const handleSelectAllMedia = () => {
    if (selectedMedia.size === sources.length) {
      setSelectedMedia(new Set());
    } else {
      setSelectedMedia(new Set(sources.map((s) => s.id)));
    }
    if (error) setError('');
  };

  const addKeyword = () => {
    const parts = kwInput
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setKeywords((prev) => Array.from(new Set([...prev, ...parts])).slice(0, MAX_KEYWORDS));
    setKwInput('');
    if (error) setError('');
  };

  const handleSave = async () => {
    setError('');
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请输入分组名称');
      return;
    }
    if (selectedMedia.size === 0 && keywords.length === 0) {
      setError('请至少选择 1 个媒体源或添加 1 个关键词');
      return;
    }
    setSaving(true);
    try {
      await onSaveGroup({
        id: editing?.id,
        kind: isOfficial ? 'official' : 'custom',
        name: trimmed,
        mediaIds: Array.from(selectedMedia),
        keywords,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmAction = async () => {
    if (!editing || !confirmMode) return;
    setConfirmBusy(true);
    try {
      if (confirmMode === 'delete') {
        await onDeleteCustomGroup(editing);
      } else {
        await onResetOfficialGroup(editing);
      }
      setConfirmMode(null);
    } finally {
      setConfirmBusy(false);
    }
  };

  const pageTitle = !isEditingExisting
    ? '添加分组'
    : isOfficial
      ? '编辑默认分组'
      : '编辑分组';
  const allSelected = sources.length > 0 && selectedMedia.size === sources.length;

  return (
    <section className="list-pane custom-groups-page" aria-label={pageTitle}>
      <div className="pane-header">
        <div className="pane-header-top">
          <div className="pane-title-wrap">
            <button
              type="button"
              className="topbar-action"
              onClick={onBack}
              aria-label="返回"
            >
              <ArrowLeft size={18} />
            </button>
            <h2 className="pane-title">{pageTitle}</h2>
          </div>

          <div className="pane-actions">
            <button
              type="button"
              className="topbar-action active"
              onClick={() => void handleSave()}
              disabled={saving}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>

      <div className="list-scroll">
        <div className="group-editor-container">
          {isOfficial && (
            <div className="group-editor-hint">
              修改仅保存在本地，可随时在底部一键恢复默认配置。
            </div>
          )}

          {/* Section 1: 分组名称 */}
          <div className="group-editor-section">
            <div className="group-editor-heading">分组名称</div>
            <div className="group-name-field">
              <input
                type="text"
                value={name}
                maxLength={MAX_NAME_LEN}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError('');
                }}
                placeholder="输入分组名称（如：AI资讯、财经）"
                autoFocus={!isEditingExisting && typeof window !== 'undefined' && window.innerWidth >= 1100}
              />
              <span className="group-name-counter">
                {name.length}/{MAX_NAME_LEN}
              </span>
            </div>
          </div>

          {/* Section 2: 关键词 */}
          <div className="group-editor-section">
            <div className="group-editor-heading-row">
              <span className="group-editor-heading">
                关键词 <span className="group-editor-count">{keywords.length}/{MAX_KEYWORDS}</span>
              </span>
              {keywords.length > 0 && (
                <button
                  type="button"
                  className="flat-text-action"
                  onClick={() => setKeywords([])}
                >
                  清空关键词
                </button>
              )}
            </div>
            <div className="group-kw-input-row">
              <input
                type="text"
                value={kwInput}
                onChange={(e) => setKwInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addKeyword();
                  }
                }}
                placeholder="输入订阅关键词，按回车添加（可选）"
              />
              <button
                type="button"
                className="topbar-action"
                onClick={addKeyword}
                disabled={!kwInput.trim()}
              >
                <Plus size={15} />
                <span>添加</span>
              </button>
            </div>
            {keywords.length === 0 ? (
              <div className="group-editor-hint">还没有添加关键词，可与下方所选媒体取并集聚合资讯</div>
            ) : (
              <div className="media-chip-cloud">
                {keywords.map((kw) => (
                  <span key={kw} className="media-chip selected">
                    <span>{kw}</span>
                    <button
                      type="button"
                      className="media-chip-remove"
                      onClick={() => setKeywords((prev) => prev.filter((k) => k !== kw))}
                      aria-label={`移除关键词 ${kw}`}
                    >
                      <X size={13} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Section 3: 媒体（流式图文标签网格） */}
          <div className="group-editor-section">
            <div className="group-editor-heading-row">
              <span className="group-editor-heading">
                媒体 <span className="group-editor-count">{selectedMedia.size}/{sources.length}</span>
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                {selectedMedia.size > 0 && !allSelected && (
                  <button
                    type="button"
                    className="flat-text-action"
                    onClick={() => setSelectedMedia(new Set())}
                  >
                    清空
                  </button>
                )}
                <button
                  type="button"
                  className="flat-text-action"
                  onClick={handleSelectAllMedia}
                >
                  {allSelected ? '取消全选' : '全选'}
                </button>
              </div>
            </div>

            {sources.length === 0 ? (
              <div className="group-editor-empty-sources">
                <span>
                  {sourcesLoading
                    ? '正在加载媒体列表…'
                    : sourcesError
                      ? `媒体加载失败：${sourcesError}`
                      : '暂未加载到媒体列表'}
                </span>
                {onRetrySources && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={onRetrySources}
                    disabled={sourcesLoading}
                  >
                    {sourcesLoading ? '加载中…' : '重新加载'}
                  </button>
                )}
              </div>
            ) : (
              <div className="media-chip-cloud">
                {sources.map((src) => {
                  const picked = selectedMedia.has(src.id);
                  return (
                    <button
                      key={src.id}
                      type="button"
                      className={`media-chip ${picked ? 'selected' : ''}`}
                      onClick={() => toggleMedia(src.id)}
                      aria-pressed={picked}
                    >
                      <MediaLogo source={src} size={20} />
                      <span>{src.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {error && <div className="group-editor-error">{error}</div>}

          {/* Footer management action: Delete custom group OR Reset official override */}
          {isEditingExisting && !isOfficial && (
            <div className="group-editor-footer-actions">
              <button
                type="button"
                className="flat-text-action danger"
                onClick={() => setConfirmMode('delete')}
              >
                <Trash2 size={14} />
                <span>删除该自定义分组</span>
              </button>
            </div>
          )}

          {isOfficial && editing?.isOverridden && (
            <div className="group-editor-footer-actions">
              <button
                type="button"
                className="flat-text-action"
                onClick={() => setConfirmMode('reset')}
              >
                <RotateCcw size={14} />
                <span>恢复默认配置</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {confirmMode === 'delete' && editing && (
        <ConfirmModal
          title="确认删除自定义分组"
          message={`确定删除自定义分组「${editing.name}」吗？此操作不可撤销。`}
          confirmText="确认删除"
          busy={confirmBusy}
          onConfirm={() => void handleConfirmAction()}
          onCancel={() => setConfirmMode(null)}
        />
      )}

      {confirmMode === 'reset' && editing && (
        <ConfirmModal
          title="恢复默认配置"
          message={`确定放弃对默认分组「${editing.name}」的本地修改，恢复为默认媒体与关键词配置吗？`}
          confirmText="恢复默认"
          danger={false}
          busy={confirmBusy}
          onConfirm={() => void handleConfirmAction()}
          onCancel={() => setConfirmMode(null)}
        />
      )}
    </section>
  );
};
