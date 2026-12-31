import React, { useRef, useState } from 'react';
import { ChevronRight, Menu, PanelLeftOpen } from 'lucide-react';
import type { ColdImageMode, FontScale, OfflineGroupSummary, ThemeMode } from '../types';
import { api, formatBytes, getNativePlatform } from '../api/client';
import { ConfirmModal } from './ConfirmModal';

interface SettingsViewProps {
  theme: ThemeMode;
  onChangeTheme: (t: ThemeMode) => void;
  fontScale: FontScale;
  onChangeFontScale: (f: FontScale) => void;
  coldImageMode: ColdImageMode;
  onChangeColdImageMode: (m: ColdImageMode) => void;
  offlineCacheGroups: OfflineGroupSummary[];
  onDeleteOfflineCacheGroup: (groupId: string, groupName: string) => Promise<void>;
  onClearAllOfflineCache: () => Promise<void>;
  onImportBackup: (data: unknown, mode: 'merge' | 'replace') => Promise<void>;
  onClearHistory: () => Promise<void>;
  onOpenDrawer: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  theme,
  onChangeTheme,
  fontScale,
  onChangeFontScale,
  coldImageMode,
  onChangeColdImageMode,
  offlineCacheGroups,
  onDeleteOfflineCacheGroup,
  onClearAllOfflineCache,
  onImportBackup,
  onClearHistory,
  onOpenDrawer,
}) => {
  const nativePlatform = getNativePlatform();
  const [pendingImportMode, setPendingImportMode] = useState<'merge' | 'replace'>('merge');
  const [importMsg, setImportMsg] = useState('');
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmText: string;
    action: () => Promise<void>;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const totalCacheArticles = offlineCacheGroups.reduce((s, g) => s + g.articleCount, 0);
  const totalCacheBytes = offlineCacheGroups.reduce((s, g) => s + g.totalBytes, 0);

  const triggerImport = (mode: 'merge' | 'replace') => {
    setPendingImportMode(mode);
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await onImportBackup(parsed, pendingImportMode);
      setImportMsg(`已导入（${pendingImportMode === 'merge' ? '合并' : '覆盖'}模式）`);
    } catch (err) {
      setImportMsg(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleHeaderTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input')) return;
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const runConfirm = async () => {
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
    <section className="list-pane settings-page" aria-label="设置">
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
              设置
            </h2>
          </div>
        </div>
      </div>

      <div className="list-scroll settings-scroll" ref={scrollRef}>
        <div className="settings-container">
          {/* 外观与阅读 */}
          <div className="settings-section-label">外观与阅读</div>
          <div className="settings-group">
            <div className="settings-row-stack">
              <div className="settings-row-title">界面主题</div>
              <div className="settings-segment" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                {(
                  [
                    ['light', '浅色'],
                    ['paper', '暖纸'],
                    ['dark', '深色'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`settings-segment-btn ${theme === val ? 'active' : ''}`}
                    onClick={() => onChangeTheme(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-row-stack">
              <div className="settings-row-title">正文字号</div>
              <div className="settings-segment" style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
                {(
                  [
                    ['sm', '小'],
                    ['md', '标准'],
                    ['lg', '大'],
                    ['xl', '特大'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`settings-segment-btn ${fontScale === val ? 'active' : ''}`}
                    onClick={() => onChangeFontScale(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 离线缓存 */}
          <div className="settings-section-label">新闻离线缓存</div>
          <div className="settings-group">
            <div className="settings-row">
              <div className="settings-row-main">
                <span className="settings-row-title">缓存占用</span>
                <span className="settings-row-sub">仅清理临时缓存，不影响「收藏」中自动下载的文章</span>
              </div>
              <span className="settings-row-right">
                {totalCacheArticles} 篇 · {formatBytes(totalCacheBytes)}
              </span>
            </div>

            {offlineCacheGroups.map((og) => (
              <button
                key={og.groupId}
                type="button"
                className="settings-row"
                onClick={() =>
                  setConfirmState({
                    title: '清理分组离线缓存',
                    message: `确定清理「${og.groupName}」的 ${og.articleCount} 篇离线缓存吗？（不会影响「收藏」中自动下载的文章）`,
                    confirmText: '确认清理',
                    action: () => onDeleteOfflineCacheGroup(og.groupId, og.groupName),
                  })
                }
              >
                <div className="settings-row-main">
                  <span className="settings-row-title">{og.groupName}</span>
                  <span className="settings-row-sub">
                    {og.articleCount} 篇 · {formatBytes(og.totalBytes)}
                  </span>
                </div>
                <span className="settings-row-right">
                  <span>清理</span>
                  <ChevronRight size={15} />
                </span>
              </button>
            ))}

            {offlineCacheGroups.length > 0 && (
              <button
                type="button"
                className="settings-row"
                onClick={() =>
                  setConfirmState({
                    title: '清空全部离线缓存',
                    message: `确定清空全部 ${totalCacheArticles} 篇离线缓存（${formatBytes(totalCacheBytes)}）吗？（不会影响「收藏」中自动下载的文章）`,
                    confirmText: '确认清空',
                    action: onClearAllOfflineCache,
                  })
                }
              >
                <span className="settings-row-title danger">清空全部离线缓存</span>
                <ChevronRight size={15} color="var(--text-muted)" />
              </button>
            )}
          </div>

          {/* 浏览历史与冷图文 */}
          <div className="settings-section-label">浏览历史与冷图文</div>
          <div className="settings-group">
            <div className="settings-row-stack">
              <div className="settings-row-title">历史图文自动保存</div>
              <div className="settings-segment" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                {(
                  [
                    ['wifi', '仅 Wi-Fi'],
                    ['always', '始终保存'],
                    ['off', '仅存纯文本'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`settings-segment-btn ${coldImageMode === val ? 'active' : ''}`}
                    onClick={() => onChangeColdImageMode(val)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="settings-row-sub" style={{ marginTop: 4 }}>
                {nativePlatform === 'ios'
                  ? '每篇阅读都会自动保存纯文本（方案 B）；iOS 外出使用蜂窝流量时可切至「仅存纯文本」，回电脑端可一键补抓缺失图片。'
                  : '每篇阅读都会自动保存纯文本（方案 B）；移动流量下仅存纯文本，回电脑端可一键补抓缺失图片并按周压缩归档。'}
              </div>
            </div>
          </div>

          {/* 数据备份与阅读记录 */}
          <div className="settings-section-label">备份与记录</div>
          <div className="settings-group">
            <button type="button" className="settings-row" onClick={() => void api.exportBackup()}>
              <div className="settings-row-main">
                <span className="settings-row-title">导出 JSON 备份</span>
                <span className="settings-row-sub">自定义 RSS 源、分组、收藏夹与阅读记录</span>
              </div>
              <ChevronRight size={15} color="var(--text-muted)" />
            </button>

            <button type="button" className="settings-row" onClick={() => triggerImport('merge')}>
              <div className="settings-row-main">
                <span className="settings-row-title">导入 JSON 备份（合并）</span>
                <span className="settings-row-sub">保留现有数据，合入备份内容</span>
              </div>
              <ChevronRight size={15} color="var(--text-muted)" />
            </button>

            <button type="button" className="settings-row" onClick={() => triggerImport('replace')}>
              <div className="settings-row-main">
                <span className="settings-row-title">导入 JSON 备份（覆盖）</span>
                <span className="settings-row-sub">以备份文件完整替换当前配置</span>
              </div>
              <ChevronRight size={15} color="var(--text-muted)" />
            </button>

            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />

            {importMsg && (
              <div className="settings-row">
                <span className="settings-row-sub" style={{ color: 'var(--text-primary)' }}>
                  {importMsg}
                </span>
              </div>
            )}

            <button
              type="button"
              className="settings-row"
              onClick={() =>
                setConfirmState({
                  title: '清空浏览历史与阅读记录',
                  message: '确定清空全部浏览历史及已读标记吗？列表中的文章将同步恢复为未读状态。',
                  confirmText: '确认清空',
                  action: onClearHistory,
                })
              }
            >
              <div className="settings-row-main">
                <span className="settings-row-title danger">清空阅读记录</span>
                <span className="settings-row-sub">清除文章已读状态</span>
              </div>
              <ChevronRight size={15} color="var(--text-muted)" />
            </button>
          </div>

          {/* 关于 */}
          <div className="settings-section-label">关于</div>
          <div className="settings-group">
            <div className="settings-row">
              <span className="settings-row-title">运行模式</span>
              <span className="settings-row-right">
                {nativePlatform === 'ios'
                  ? 'iOS 独立客户端'
                  : nativePlatform === 'android'
                    ? 'Android 独立客户端'
                    : '桌面客户端'}
              </span>
            </div>
            <div className="settings-row">
              <span className="settings-row-title">版本</span>
              <span className="settings-row-right">v1.0.0</span>
            </div>
          </div>
        </div>
      </div>

      {confirmState && (
        <ConfirmModal
          title={confirmState.title}
          message={confirmState.message}
          confirmText={confirmState.confirmText}
          busy={confirmBusy}
          onConfirm={() => void runConfirm()}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </section>
  );
};
