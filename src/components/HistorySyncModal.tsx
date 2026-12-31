import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  Check,
  Copy,
  Download,
  FileText,
  FolderOpen,
  HardDrive,
  ImageDown,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import type { ColdStagingStats, ColdWeekSummary, LanSyncStatus, ReadHistoryItem } from '../types';
import { api, formatBytes, getNativePlatform, isNativeApp } from '../api/client';

const LAST_LAN_URL_KEY = 'rss_last_lan_sync_url';

interface HistorySyncModalProps {
  onClose: () => void;
  onHistoryChanged: () => Promise<void>;
  onToast: (msg: string) => void;
}

type SyncTab = 'lan' | 'weekly' | 'files';

export const HistorySyncModal: React.FC<HistorySyncModalProps> = ({
  onClose,
  onHistoryChanged,
  onToast,
}) => {
  const native = isNativeApp();
  const platform = getNativePlatform();
  const [tab, setTab] = useState<SyncTab>(native ? 'lan' : 'weekly');

  // PC LAN receiver state
  const [lanStatus, setLanStatus] = useState<LanSyncStatus | null>(null);
  const [lanBusy, setLanBusy] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState(false);
  const lanWasRunningRef = useRef(false);

  // Mobile LAN client state
  const [pcUrl, setPcUrl] = useState<string>(() => {
    try {
      return localStorage.getItem(LAST_LAN_URL_KEY) || 'http://192.168.1.100:13457';
    } catch {
      return 'http://192.168.1.100:13457';
    }
  });
  const [pcPin, setPcPin] = useState('');
  const [syncingMobile, setSyncingMobile] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{ msg: string; pct: number } | null>(null);
  const [mobileSyncResult, setMobileSyncResult] = useState<{
    uploadedArticles: number;
    uploadedImages: number;
    downloadedFromPc: number;
    syncedArticleIds: string[];
  } | null>(null);

  // Weekly archive state
  const [weeks, setWeeks] = useState<ColdWeekSummary[]>([]);
  const [archiveDir, setArchiveDir] = useState<string>('');
  const [stagingStats, setStagingStats] = useState<ColdStagingStats | null>(null);
  const [weeksLoading, setWeeksLoading] = useState(false);
  const [busyWeekKey, setBusyWeekKey] = useState<string | null>(null);

  // Review checklist for a selected week before archiving
  const [reviewWeekKey, setReviewWeekKey] = useState<string | null>(null);
  const [reviewArticles, setReviewArticles] = useState<ReadHistoryItem[]>([]);
  const [reviewExcluded, setReviewExcluded] = useState<Set<string>>(new Set());
  const [cleanAfterArchive, setCleanAfterArchive] = useState(true);

  // Offline file import inputs
  const [fileBusy, setFileBusy] = useState(false);
  const jsonlInputRef = useRef<HTMLInputElement>(null);
  const rsbakInputRef = useRef<HTMLInputElement>(null);

  const loadWeeksAndStats = useCallback(async () => {
    setWeeksLoading(true);
    try {
      const [wRes, sRes] = await Promise.all([api.listColdWeeks(), api.getColdStagingStats()]);
      setWeeks(wRes.items);
      if ('archiveDir' in wRes && typeof wRes.archiveDir === 'string' && wRes.archiveDir) {
        setArchiveDir(wRes.archiveDir);
      }
      setStagingStats(sRes.stats);
    } catch (err) {
      onToast(`加载归档列表失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setWeeksLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    void loadWeeksAndStats();
    if (!native) {
      void api
        .getLanSyncStatus()
        .then((res) => {
          setLanStatus(res.status);
          lanWasRunningRef.current = res.status.running;
        })
        .catch(() => undefined);
    }
  }, [loadWeeksAndStats, native]);

  // Poll PC LAN receiver status every 2s while running; auto-stop when closing modal (zero lingering port)
  useEffect(() => {
    if (native || !lanStatus?.running) return;
    lanWasRunningRef.current = true;
    let prevArticles = lanStatus.receivedArticles;
    const timer = window.setInterval(() => {
      void api
        .getLanSyncStatus()
        .then((res) => {
          setLanStatus(res.status);
          if (res.status.receivedArticles > prevArticles) {
            prevArticles = res.status.receivedArticles;
            void loadWeeksAndStats();
            void onHistoryChanged();
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [native, lanStatus?.running, lanStatus?.receivedArticles, loadWeeksAndStats, onHistoryChanged]);

  useEffect(() => {
    return () => {
      if (!native && lanWasRunningRef.current) {
        void api.stopLanSync().catch(() => undefined);
      }
    };
  }, [native]);

  const handleToggleLanServer = async () => {
    setLanBusy(true);
    try {
      if (lanStatus?.running) {
        const res = await api.stopLanSync();
        setLanStatus(res.status);
        lanWasRunningRef.current = false;
        onToast('已停止局域网临时接收服务');
      } else {
        const res = await api.startLanSync(13457);
        setLanStatus(res.status);
        lanWasRunningRef.current = true;
        onToast('已开启临时局域网接收服务');
      }
    } catch (err) {
      onToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLanBusy(false);
    }
  };

  const handleCopyAddress = async (addr: string) => {
    try {
      await navigator.clipboard?.writeText(addr);
      setCopiedAddr(true);
      setTimeout(() => setCopiedAddr(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleMobileLanSync = async () => {
    const cleanUrl = pcUrl.trim();
    const cleanPin = pcPin.trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      onToast('请输入完整的电脑同步地址（如 http://192.168.1.100:13457）');
      return;
    }
    if (cleanPin.length !== 6) {
      onToast('请输入电脑端显示的 6 位数字配对码');
      return;
    }
    try {
      localStorage.setItem(LAST_LAN_URL_KEY, cleanUrl);
    } catch {
      // ignore
    }
    setSyncingMobile(true);
    setMobileSyncResult(null);
    setSyncProgress({ msg: '正在连接电脑…', pct: 2 });
    try {
      const res = await api.syncToLanPc({
        baseUrl: cleanUrl,
        pin: cleanPin,
        onProgress: (msg, pct) => setSyncProgress({ msg, pct }),
      });
      setMobileSyncResult(res);
      await onHistoryChanged();
      await loadWeeksAndStats();
      onToast(
        `同步完成：上传 ${res.uploadedArticles} 篇 / ${res.uploadedImages} 图，合入电脑 ${res.downloadedFromPc} 条`
      );
    } catch (err) {
      onToast(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncingMobile(false);
    }
  };

  const handleCleanMobileColdStaging = async () => {
    try {
      const res = await api.clearColdStaging(mobileSyncResult?.syncedArticleIds);
      await loadWeeksAndStats();
      await onHistoryChanged();
      onToast(`已释放手机冷图片缓存 ${formatBytes(res.freedBytes)}（纯文本全文已永久保留）`);
    } catch (err) {
      onToast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleBackfillWeek = async (weekKey: string) => {
    setBusyWeekKey(weekKey);
    try {
      const res = await api.backfillWeekImages(weekKey);
      await loadWeeksAndStats();
      await onHistoryChanged();
      onToast(
        `${weekKey} 补抓完成：处理 ${res.processedArticles} 篇，新增 ${res.downloadedImages} 图${
          res.failedImages > 0 ? `，${res.failedImages} 图已失效` : ''
        }`
      );
    } catch (err) {
      onToast(`补抓失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyWeekKey(null);
    }
  };

  const handleOpenWeekReview = async (weekKey: string) => {
    if (reviewWeekKey === weekKey) {
      setReviewWeekKey(null);
      return;
    }
    setReviewWeekKey(weekKey);
    setReviewExcluded(new Set());
    try {
      const res = await api.getReadHistory({ full: true, weekKey });
      setReviewArticles(res.items || []);
    } catch {
      setReviewArticles([]);
    }
  };

  const handleConfirmArchiveWeek = async (weekKey: string) => {
    setBusyWeekKey(weekKey);
    try {
      const res = await api.archiveColdWeek(weekKey, {
        excludeArticleIds: Array.from(reviewExcluded),
        cleanStagingAfter: cleanAfterArchive,
      });
      setReviewWeekKey(null);
      await loadWeeksAndStats();
      await onHistoryChanged();
      onToast(
        `已归档 ${res.filename}（${res.articleCount} 篇，${res.imageCount} 图，${formatBytes(res.archiveBytes)}）`
      );
    } catch (err) {
      onToast(`归档失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyWeekKey(null);
    }
  };

  const handleCleanPcWeekStaging = async (weekKey: string) => {
    setBusyWeekKey(weekKey);
    try {
      const res = await api.cleanWeekColdStaging(weekKey);
      await loadWeeksAndStats();
      await onHistoryChanged();
      onToast(`已清理 ${weekKey} 暂存图文，释放 ${formatBytes(res.freedBytes)}（方案 B 纯文本已保留）`);
    } catch (err) {
      onToast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyWeekKey(null);
    }
  };

  const handleImportJsonlFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileBusy(true);
    try {
      const text = await file.text();
      const res = await api.importHistoryJsonl(text, 'merge');
      await onHistoryChanged();
      await loadWeeksAndStats();
      onToast(`已合并 ${res.mergedCount} 条历史记录（含 ${res.contentCount} 篇纯文本全文）`);
    } catch (err) {
      onToast(`导入 JSONL 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFileBusy(false);
      if (jsonlInputRef.current) jsonlInputRef.current.value = '';
    }
  };

  const handleImportRsbakFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFileBusy(true);
    try {
      const res = await api.importColdBundleFile(file, 'merge');
      await onHistoryChanged();
      await loadWeeksAndStats();
      onToast(
        `已合入冷图文包：${res.mergedCount} 篇文章、${res.importedImages} 张图片，可在「周度归档」中确认打包`
      );
    } catch (err) {
      onToast(`导入 .rsbak 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFileBusy(false);
      if (rsbakInputRef.current) rsbakInputRef.current.value = '';
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card history-sync-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">浏览历史同步与冷归档</div>
          <button type="button" className="mini-icon-btn" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="history-sync-tabs">
          <button
            type="button"
            className={`history-sync-tab ${tab === 'lan' ? 'active' : ''}`}
            onClick={() => setTab('lan')}
          >
            <Wifi size={14} />
            <span>局域网直连</span>
          </button>
          <button
            type="button"
            className={`history-sync-tab ${tab === 'weekly' ? 'active' : ''}`}
            onClick={() => setTab('weekly')}
          >
            <Archive size={14} />
            <span>周度归档</span>
          </button>
          <button
            type="button"
            className={`history-sync-tab ${tab === 'files' ? 'active' : ''}`}
            onClick={() => setTab('files')}
          >
            <HardDrive size={14} />
            <span>离线文件</span>
          </button>
        </div>

        <div className="modal-body history-sync-body">
          {/* TAB 1: LAN DIRECT INCREMENTAL SYNC */}
          {tab === 'lan' && (
            <div className="sync-section-stack">
              {!native ? (
                <>
                  <div className="sync-callout">
                    <strong>电脑端作为临时接收端</strong>：同一 Wi-Fi 下由手机直接增量推送未压缩图文，并自动将电脑端纯文本历史反向合并回手机。关闭本弹窗后监听自动终止，零常驻后台服务。
                  </div>

                  <div className="sync-pc-box">
                    <div className="sync-pc-row">
                      <div>
                        <div className="sync-pc-title">
                          接收服务状态：{lanStatus?.running ? '等待手机连接…' : '未开启'}
                        </div>
                        <div className="sync-pc-sub">
                          {lanStatus?.running
                            ? `本次已接收 ${lanStatus.receivedArticles} 篇历史、${lanStatus.receivedImages} 张去重图片${
                                lanStatus.lastClientPlatform ? `（最近设备：${lanStatus.lastClientPlatform}）` : ''
                              }`
                            : '点击右侧按钮开启临时局域网接收端'}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={lanStatus?.running ? 'btn-secondary' : 'btn-primary'}
                        disabled={lanBusy}
                        onClick={() => void handleToggleLanServer()}
                      >
                        {lanBusy ? <Loader2 size={14} className="spin" /> : <Wifi size={14} />}
                        <span>{lanStatus?.running ? '停止接收' : '开启临时接收'}</span>
                      </button>
                    </div>

                    {lanStatus?.running && (
                      <div className="sync-credentials">
                        <div className="sync-cred-item">
                          <span className="sync-cred-label">同步地址（在手机端输入）</span>
                          <div className="sync-addr-list">
                            {lanStatus.addresses.map((addr) => (
                              <div key={addr} className="sync-addr-row">
                                <code>{addr}</code>
                                <button
                                  type="button"
                                  className="mini-icon-btn"
                                  onClick={() => void handleCopyAddress(addr)}
                                  title="复制地址"
                                >
                                  {copiedAddr ? <Check size={14} /> : <Copy size={14} />}
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                        <div className="sync-cred-item">
                          <span className="sync-cred-label">6 位配对码</span>
                          <div className="sync-pin-display">{lanStatus.pin}</div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="sync-callout">
                    <strong>手机端直连增量同步（{platform === 'ios' ? 'iOS' : 'Android'}）</strong>
                    ：在电脑端打开「历史 → 同步 → 开启临时接收」，输入地址与 6 位配对码即可双向合并，重复图片自动跳过，手机不执行压缩。
                  </div>

                  <div className="form-field">
                    <label>电脑同步地址</label>
                    <input
                      type="url"
                      className="text-input"
                      placeholder="http://192.168.1.100:13457"
                      value={pcUrl}
                      onChange={(e) => setPcUrl(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <label>6 位配对码</label>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      className="text-input"
                      placeholder="输入电脑端显示的 6 位数字"
                      value={pcPin}
                      onChange={(e) => setPcPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    />
                  </div>

                  {syncProgress && (
                    <div className="sync-progress-box">
                      <div className="sync-progress-text">
                        <span>{syncProgress.msg}</span>
                        <span>{syncProgress.pct}%</span>
                      </div>
                      <div className="sync-progress-track">
                        <div className="sync-progress-fill" style={{ width: `${syncProgress.pct}%` }} />
                      </div>
                    </div>
                  )}

                  <button
                    type="button"
                    className="btn-primary"
                    style={{ width: '100%', justifyContent: 'center' }}
                    disabled={syncingMobile}
                    onClick={() => void handleMobileLanSync()}
                  >
                    {syncingMobile ? <Loader2 size={15} className="spin" /> : <Wifi size={15} />}
                    <span>{syncingMobile ? '正在增量同步…' : '开始增量同步到电脑'}</span>
                  </button>

                  {mobileSyncResult && (
                    <div className="sync-result-card">
                      <div>
                        已上传 <strong>{mobileSyncResult.uploadedArticles}</strong> 篇历史与{' '}
                        <strong>{mobileSyncResult.uploadedImages}</strong> 张新图片，合并电脑端{' '}
                        <strong>{mobileSyncResult.downloadedFromPc}</strong> 条记录。
                      </div>
                      {stagingStats && stagingStats.totalBytes > 0 && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ marginTop: 10 }}
                          onClick={() => void handleCleanMobileColdStaging()}
                        >
                          <Trash2 size={14} />
                          <span>释放手机冷图片暂存（{formatBytes(stagingStats.totalBytes)}，保留纯文本）</span>
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* TAB 2: WEEKLY COLD ARCHIVE */}
          {tab === 'weekly' && (
            <div className="sync-section-stack">
              {native ? (
                <div className="sync-callout">
                  为避免手机发热与内存溢出，按周压缩冷归档 ZIP 由<strong>电脑端</strong>统一执行。请先通过「局域网直连」或「离线文件 (.rsbak)」同步到电脑，再在电脑端确认按周归档。
                </div>
              ) : (
                <div className="sync-week-toolbar">
                  <div className="sync-pc-sub">
                    归档目录：<code>{archiveDir || '应用数据目录/history-archives'}</code>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void loadWeeksAndStats()}
                      disabled={weeksLoading}
                    >
                      <RefreshCw size={13} className={weeksLoading ? 'spin' : ''} />
                      <span>刷新</span>
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void api.openColdArchiveDir().then((r) => onToast(`已打开 ${r.path}`))}
                    >
                      <FolderOpen size={13} />
                      <span>打开目录</span>
                    </button>
                  </div>
                </div>
              )}

              {weeks.length === 0 ? (
                <div className="empty-state" style={{ padding: '28px 0' }}>
                  <span>暂无按周统计的浏览记录</span>
                </div>
              ) : (
                <div className="sync-week-list">
                  {weeks.map((wk) => {
                    const isBusy = busyWeekKey === wk.weekKey;
                    const isReviewing = reviewWeekKey === wk.weekKey;
                    const devSummary = Object.entries(wk.devices || {})
                      .map(([k, v]) => `${k === 'desktop' ? '电脑' : k === 'ios' ? 'iOS' : k === 'android' ? '安卓' : k} ${v}`)
                      .join(' · ');
                    return (
                      <div key={wk.weekKey} className="sync-week-card">
                        <div className="sync-week-head">
                          <div>
                            <div className="sync-week-title">
                              <strong>{wk.weekKey}</strong>
                              <span className="sync-week-range">{wk.dateRange}</span>
                              {wk.archivedAt && <span className="sync-week-badge">已归档</span>}
                            </div>
                            <div className="sync-week-meta">
                              {wk.articleCount} 篇 · 暂存 {wk.imageCount} 图（{formatBytes(wk.stagingBytes)}）
                              {wk.pendingImageArticles > 0 && ` · 待补图 ${wk.pendingImageArticles} 篇`}
                              {devSummary && ` · ${devSummary}`}
                            </div>
                          </div>
                        </div>

                        {!native && (
                          <div className="sync-week-actions">
                            {wk.pendingImageArticles > 0 && (
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={isBusy}
                                onClick={() => void handleBackfillWeek(wk.weekKey)}
                              >
                                {isBusy ? <Loader2 size={13} className="spin" /> : <ImageDown size={13} />}
                                <span>补抓缺失图片</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-primary"
                              disabled={isBusy}
                              onClick={() => void handleOpenWeekReview(wk.weekKey)}
                            >
                              <Archive size={13} />
                              <span>{isReviewing ? '收起确认列表' : wk.archivedAt ? '重新归档' : '审阅并按周归档'}</span>
                            </button>
                            {wk.archivedAt && (
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={() => api.downloadColdWeekArchive(wk.weekKey)}
                              >
                                <Download size={13} />
                                <span>下载 ZIP</span>
                              </button>
                            )}
                            {wk.archivedAt && (wk.coldHtmlCount > 0 || wk.stagingBytes > 0) && (
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={isBusy}
                                onClick={() => void handleCleanPcWeekStaging(wk.weekKey)}
                              >
                                <Trash2 size={13} />
                                <span>清理暂存</span>
                              </button>
                            )}
                          </div>
                        )}

                        {!native && isReviewing && (
                          <div className="sync-review-box">
                            <div className="sync-review-head">
                              <span>
                                勾选要打入 <code>rss-cold-{wk.weekKey}.zip</code> 的文章（共{' '}
                                {reviewArticles.length - reviewExcluded.size}/{reviewArticles.length} 篇）
                              </span>
                            </div>
                            <div className="sync-review-list">
                              {reviewArticles.map((art) => {
                                const checked = !reviewExcluded.has(art.articleId);
                                return (
                                  <label key={art.articleId} className="sync-review-row">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => {
                                        setReviewExcluded((prev) => {
                                          const next = new Set(prev);
                                          if (next.has(art.articleId)) next.delete(art.articleId);
                                          else next.add(art.articleId);
                                          return next;
                                        });
                                      }}
                                    />
                                    <span className="sync-review-title">{art.title}</span>
                                    <span className="sync-review-src">{art.source}</span>
                                  </label>
                                );
                              })}
                            </div>
                            <label className="sync-review-clean">
                              <input
                                type="checkbox"
                                checked={cleanAfterArchive}
                                onChange={(e) => setCleanAfterArchive(e.target.checked)}
                              />
                              <span>归档成功后自动清理本周原始图片暂存（方案 B 纯文本与检索索引永久保留）</span>
                            </label>
                            <div className="sync-review-foot">
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={() => setReviewWeekKey(null)}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="btn-primary"
                                disabled={isBusy || reviewArticles.length - reviewExcluded.size === 0}
                                onClick={() => void handleConfirmArchiveWeek(wk.weekKey)}
                              >
                                {isBusy ? <Loader2 size={14} className="spin" /> : <Archive size={14} />}
                                <span>确认生成周度冷归档 ZIP</span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB 3: OFFLINE FILES (JSONL + .RSBAK) */}
          {tab === 'files' && (
            <div className="sync-section-stack">
              <div className="sync-file-card">
                <div className="sync-file-head">
                  <FileText size={16} />
                  <div>
                    <div className="sync-pc-title">方案 B 纯文本记录（.jsonl）</div>
                    <div className="sync-pc-sub">
                      包含元数据、原文链接与清洗后纯文本全文，体积极小，适合三端合并及年度统计分析。
                    </div>
                  </div>
                </div>
                <div className="sync-file-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={fileBusy}
                    onClick={() =>
                      void api
                        .exportHistoryJsonl()
                        .then((f) => onToast(f ? `已导出 ${f}` : '已开始下载 JSONL 归档'))
                        .catch((e) => onToast(`导出失败：${e instanceof Error ? e.message : String(e)}`))
                    }
                  >
                    <Download size={14} />
                    <span>导出全部 .jsonl</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={fileBusy}
                    onClick={() => jsonlInputRef.current?.click()}
                  >
                    <Upload size={14} />
                    <span>导入合并 .jsonl</span>
                  </button>
                  <input
                    ref={jsonlInputRef}
                    type="file"
                    accept=".jsonl,.ndjson,.json,text/plain,application/json"
                    style={{ display: 'none' }}
                    onChange={handleImportJsonlFile}
                  />
                </div>
              </div>

              <div className="sync-file-card">
                <div className="sync-file-head">
                  <HardDrive size={16} />
                  <div>
                    <div className="sync-pc-title">方案 D 未压缩冷图文包（.rsbak）</div>
                    <div className="sync-pc-sub">
                      无压缩直存打包（零 CPU 负担），不连同一 Wi-Fi 时可通过隔空投送/数据线传到电脑合并。
                      {stagingStats ? ` 当前本地暂存：${stagingStats.imageCount} 图（${formatBytes(stagingStats.totalBytes)}）` : ''}
                    </div>
                  </div>
                </div>
                <div className="sync-file-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={fileBusy}
                    onClick={() =>
                      void api
                        .exportColdBundle()
                        .then((f) => onToast(f ? `已导出 ${f}` : '已开始下载 .rsbak 包'))
                        .catch((e) => onToast(`导出失败：${e instanceof Error ? e.message : String(e)}`))
                    }
                  >
                    <Download size={14} />
                    <span>导出 .rsbak</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={fileBusy}
                    onClick={() => rsbakInputRef.current?.click()}
                  >
                    <Upload size={14} />
                    <span>导入合并 .rsbak</span>
                  </button>
                  <input
                    ref={rsbakInputRef}
                    type="file"
                    accept=".rsbak,.zip,application/octet-stream,application/zip"
                    style={{ display: 'none' }}
                    onChange={handleImportRsbakFile}
                  />
                </div>
              </div>

              {native && stagingStats && stagingStats.totalBytes > 0 && (
                <div className="sync-file-card">
                  <div className="sync-pc-title">释放手机本地冷图文暂存</div>
                  <div className="sync-pc-sub" style={{ marginBottom: 10 }}>
                    同步到电脑后可随时清理手机端原始图片与 HTML 暂存（共 {formatBytes(stagingStats.totalBytes)}），方案 B 纯文本全文与浏览记录将永久保留。
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void handleCleanMobileColdStaging()}
                  >
                    <Trash2 size={14} />
                    <span>立即释放暂存图片</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
