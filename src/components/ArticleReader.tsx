import React, { useEffect, useMemo, useRef } from 'react';
import DOMPurify from 'dompurify';
import {
  ArrowLeft,
  Bookmark,
  Loader2,
  Newspaper,
  RefreshCw,
  Share2,
  Type,
} from 'lucide-react';
import type { ArticleDetail, FontScale } from '../types';
import { formatCjkSpacing, formatDateTime, isNativeApp } from '../api/client';

interface ArticleReaderProps {
  article: ArticleDetail | null;
  loading: boolean;
  error: string | null;
  mobileOpen?: boolean;
  fontScale: FontScale;
  onCycleFontScale: () => void;
  isFavorited: boolean;
  favoriteFolderNames: string[];
  isCachedOffline: boolean;
  onOpenFavoriteModal: () => void;
  onCancelFavorite: () => void;
  onShareArticle: () => void;
  onBackMobile: () => void;
  fallbackNotice?: string | null;
  onRetryOnline?: () => void;
}

function pauseAllMedia(container: HTMLElement | null): void {
  if (!container) return;
  container.querySelectorAll<HTMLMediaElement>('video, audio').forEach((el) => {
    try {
      el.pause();
    } catch {
      // ignore
    }
  });
  try {
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      navigator.mediaSession.playbackState = 'none';
    }
  } catch {
    // ignore
  }
}

export const ArticleReader: React.FC<ArticleReaderProps> = ({
  article,
  loading,
  error,
  mobileOpen = true,
  fontScale,
  onCycleFontScale,
  isFavorited,
  favoriteFolderNames,
  isCachedOffline,
  onOpenFavoriteModal,
  onCancelFavorite,
  onShareArticle,
  onBackMobile,
  fallbackNotice = null,
  onRetryOnline,
}) => {
  const readerPaneRef = useRef<HTMLElement | null>(null);
  const readerScrollRef = useRef<HTMLDivElement | null>(null);
  const readerContentRef = useRef<HTMLDivElement | null>(null);

  const sanitizedHtml = useMemo(() => {
    if (!article?.content) return '';
    const clean = DOMPurify.sanitize(article.content, {
      USE_PROFILES: { html: true },
      // Allow same-origin blob: URIs produced by Capacitor Android IndexedDB offline image hydration
      ALLOWED_URI_REGEXP:
        /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
      ADD_TAGS: ['video', 'source', 'audio'],
      ADD_ATTR: [
        'target',
        'rel',
        'referrerpolicy',
        'loading',
        'controls',
        'poster',
        'playsinline',
        'webkit-playsinline',
        'preload',
        'muted',
        'loop',
        'width',
        'height',
        'type',
      ],
    });
    const native = isNativeApp();
    const electron = typeof navigator !== 'undefined' && /\bElectron\b/i.test(navigator.userAgent);
    const normalizeRemote = (raw: string): string => {
      const t = (raw || '').trim();
      if (!t) return '';
      if (t.startsWith('//')) return `https:${t}`;
      return t;
    };
    const isRemoteHttp = (u: string) => u.startsWith('http://') || u.startsWith('https://');
    const rewriteImage = (raw: string): string => {
      const u = normalizeRemote(raw);
      if (!u || u.startsWith('blob:') || u.startsWith('data:') || u.startsWith('/offline-media/') || u.startsWith('/api/')) {
        return u;
      }
      return isRemoteHttp(u) && !native ? `/api/image-proxy?url=${encodeURIComponent(u)}` : u;
    };
    const rewriteMediaPair = (raw: string): { primary: string; fallback: string } => {
      const u = normalizeRemote(raw);
      if (!u || u.startsWith('blob:') || u.startsWith('data:') || u.startsWith('/offline-media/') || u.startsWith('/api/')) {
        return { primary: u, fallback: '' };
      }
      if (!isRemoteHttp(u) || native) {
        return { primary: u, fallback: '' };
      }
      const proxied = `/api/media-proxy?url=${encodeURIComponent(u)}`;
      // Electron strips Referer/Origin natively and honors system proxy, so direct URL is primary with proxy fallback.
      // Regular Web browsers lack onBeforeSendHeaders, so /api/media-proxy is primary with direct URL fallback.
      return electron
        ? { primary: u, fallback: proxied }
        : { primary: proxied, fallback: u };
    };

    const parser = new DOMParser();
    const doc = parser.parseFromString(clean, 'text/html');
    doc.querySelectorAll('img').forEach((img) => {
      const rawSrc = img.getAttribute('src') || img.getAttribute('data-src') || '';
      const nextSrc = rewriteImage(rawSrc);
      if (nextSrc) img.setAttribute('src', nextSrc);
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.setAttribute('loading', 'lazy');
    });
    doc.querySelectorAll('video').forEach((video) => {
      const rawSrc = video.getAttribute('src') || video.getAttribute('data-src') || '';
      const { primary, fallback } = rewriteMediaPair(rawSrc);
      if (primary) video.setAttribute('src', primary);
      if (fallback) video.setAttribute('data-fallback-src', fallback);
      const rawPoster = video.getAttribute('poster') || '';
      const nextPoster = rewriteImage(rawPoster);
      if (nextPoster) video.setAttribute('poster', nextPoster);
      video.querySelectorAll('source').forEach((source) => {
        const sRaw = source.getAttribute('src') || source.getAttribute('data-src') || '';
        const pair = rewriteMediaPair(sRaw);
        if (pair.primary) source.setAttribute('src', pair.primary);
        if (pair.fallback) source.setAttribute('data-fallback-src', pair.fallback);
      });
      video.setAttribute('controls', '');
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.setAttribute('preload', 'metadata');
      video.removeAttribute('autoplay');
    });
    doc.querySelectorAll('audio').forEach((audio) => {
      const rawSrc = audio.getAttribute('src') || audio.getAttribute('data-src') || '';
      const { primary, fallback } = rewriteMediaPair(rawSrc);
      if (primary) audio.setAttribute('src', primary);
      if (fallback) audio.setAttribute('data-fallback-src', fallback);
      audio.querySelectorAll('source').forEach((source) => {
        const sRaw = source.getAttribute('src') || source.getAttribute('data-src') || '';
        const pair = rewriteMediaPair(sRaw);
        if (pair.primary) source.setAttribute('src', pair.primary);
        if (pair.fallback) source.setAttribute('data-fallback-src', pair.fallback);
      });
      audio.setAttribute('controls', '');
      audio.setAttribute('preload', 'metadata');
      audio.removeAttribute('autoplay');
    });
    doc.querySelectorAll('a').forEach((a) => {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    });
    return doc.body.innerHTML;
  }, [article?.content]);

  useEffect(() => {
    const root = readerContentRef.current;
    if (!root) return;
    const cleanups: Array<() => void> = [];

    const bindMediaFallback = (el: HTMLMediaElement) => {
      const tryFallback = () => {
        if (el.dataset.fallbackTried === '1') return;
        let switched = false;
        const directFallback = el.dataset.fallbackSrc;
        if (directFallback && el.getAttribute('src') !== directFallback) {
          el.setAttribute('src', directFallback);
          switched = true;
        }
        el.querySelectorAll('source').forEach((s) => {
          const sf = s.dataset.fallbackSrc;
          if (sf && s.getAttribute('src') !== sf) {
            s.setAttribute('src', sf);
            switched = true;
          }
        });
        if (switched) {
          el.dataset.fallbackTried = '1';
          el.load();
        }
      };

      el.addEventListener('error', tryFallback);
      cleanups.push(() => el.removeEventListener('error', tryFallback));
      el.querySelectorAll('source').forEach((s) => {
        s.addEventListener('error', tryFallback);
        cleanups.push(() => s.removeEventListener('error', tryFallback));
      });

      if (el.error || el.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) {
        tryFallback();
      }
    };

    root.querySelectorAll<HTMLMediaElement>('video, audio').forEach(bindMediaFallback);
    return () => {
      pauseAllMedia(root);
      cleanups.forEach((fn) => fn());
    };
  }, [sanitizedHtml, loading]);

  // Pause all embedded audio/video immediately when mobile/tablet overlay hides the reader pane
  useEffect(() => {
    if (mobileOpen) return;
    const pane = readerPaneRef.current;
    if (!pane || window.getComputedStyle(pane).display === 'none') {
      pauseAllMedia(pane);
    }
  }, [mobileOpen]);

  const handleToolbarTap = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button, a, input')) return;
    readerScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

  if (!article && !loading && !error) {
    return (
      <main className="reader-pane">
        <div className="reader-empty">
          <Newspaper size={42} strokeWidth={1.5} />
          <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>选择一篇新闻开始阅读</div>
          <div style={{ fontSize: 13, maxWidth: 320 }}>
            支持按默认/自定义分组浏览；收藏文章时自动下载正文与配图到本地，支持无网阅读与导出 ZIP。
          </div>
        </div>
      </main>
    );
  }

  return (
    <main ref={readerPaneRef} className="reader-pane" aria-label="文章阅读器">
      <div className="reader-toolbar" onClick={handleToolbarTap}>
        <div className="reader-toolbar-left">
          <button
            type="button"
            className="topbar-action mobile-only"
            onClick={() => {
              pauseAllMedia(readerPaneRef.current);
              onBackMobile();
            }}
          >
            <ArrowLeft size={17} />
            <span>返回</span>
          </button>
          {!loading && article && isFavorited && (
            <span className="pane-subtitle desktop-only-chip" title={favoriteFolderNames.join('、')}>
              已收藏{favoriteFolderNames[0] ? ` · ${favoriteFolderNames[0]}` : ''}
            </span>
          )}
          {!loading && article && !isFavorited && (article.isOffline || isCachedOffline) && (
            <span className="pane-subtitle desktop-only-chip">已缓存</span>
          )}
        </div>

        <div className="reader-toolbar-right">
          {article && !loading && (
            <>
              <button
                type="button"
                className={`topbar-action ${isFavorited ? 'active' : ''}`}
                onClick={isFavorited ? onCancelFavorite : onOpenFavoriteModal}
                title={isFavorited ? '取消收藏' : '收藏并自动下载到本地'}
              >
                <Bookmark size={16} fill={isFavorited ? 'currentColor' : 'none'} />
                <span>{isFavorited ? '已收藏' : '收藏'}</span>
              </button>
              <button
                type="button"
                className="topbar-action"
                onClick={onCycleFontScale}
                title="切换正文字号"
                aria-label="切换正文字号"
              >
                <Type size={16} />
              </button>
              <button
                type="button"
                className="topbar-action"
                onClick={onShareArticle}
                title="分享文章"
                aria-label="分享文章"
              >
                <Share2 size={16} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="reader-scroll" ref={readerScrollRef}>
        {loading ? (
          <div className="reader-empty" style={{ minHeight: 280 }}>
            <Loader2 size={26} className="spin" />
            <span>正在加载正文…</span>
          </div>
        ) : error ? (
          <div className="reader-empty" style={{ minHeight: 280 }}>
            <div style={{ color: 'var(--danger)', fontWeight: 600 }}>加载正文失败</div>
            <div style={{ fontSize: 13 }}>{error}</div>
          </div>
        ) : article ? (
          <article className="reader-article">
            <h1 className="reader-title">{formatCjkSpacing(article.title)}</h1>
            <div className="reader-meta">
              <span>{formatCjkSpacing(article.source || '未知媒体')}</span>
              <span>·</span>
              <span>{formatDateTime(article.date)}</span>
              {article.url && (
                <>
                  <span>·</span>
                  <a href={article.url} target="_blank" rel="noopener noreferrer">
                    查看原文
                  </a>
                </>
              )}
              {!isFavorited && (article.isOffline || isCachedOffline) && (
                <span className="mobile-only" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  · 已缓存
                </span>
              )}
            </div>

            {fallbackNotice && (
              <div className="reader-fallback-banner">
                <span>{fallbackNotice}</span>
                {onRetryOnline && (
                  <button
                    type="button"
                    className="reader-fallback-retry"
                    onClick={onRetryOnline}
                  >
                    <RefreshCw size={12} />
                    <span>重试联网</span>
                  </button>
                )}
              </div>
            )}

            {sanitizedHtml ? (
              <div
                ref={readerContentRef}
                className={`reader-content font-${fontScale}`}
                dangerouslySetInnerHTML={{ __html: sanitizedHtml }}
              />
            ) : (
              <div style={{ color: 'var(--text-muted)', padding: '24px 0' }}>
                该文章暂无抓回的正文内容，可点击上方「查看原文」阅读原网页。
              </div>
            )}

            <footer className="reader-end" aria-label="文章结束">
              <span className="reader-end-line" />
              <span className="reader-end-mark" aria-hidden="true" />
              <span className="reader-end-line" />
            </footer>
          </article>
        ) : null}
      </div>
    </main>
  );
};
