import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { strToU8, zipSync, type Zippable } from 'fflate';
import type { AppDatabase } from './db.js';
import type { YinRssClient } from './yinrssClient.js';
import type { OfflineAsset } from './types.js';

export type ExportFormat = 'markdown' | 'html';

interface ExportableArticle {
  articleId: string;
  title: string;
  source: string;
  date: string;
  url: string;
  html: string;
  assets: OfflineAsset[];
  note?: string;
}

export class GroupExporter {
  private db: AppDatabase;
  private client: YinRssClient;
  private turndown: TurndownService;

  constructor(db: AppDatabase, client: YinRssClient) {
    this.db = db;
    this.client = client;
    this.turndown = new TurndownService({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced',
      bulletListMarker: '-',
    });
    this.turndown.remove(['script', 'style', 'iframe']);
  }

  exportOfflineGroupZip(groupId: string, format: ExportFormat): { filename: string; buffer: Buffer } {
    const articles = this.db.listOfflineArticlesFull(groupId);
    if (articles.length === 0) {
      throw new Error('该分组下暂无已缓存的离线文章');
    }
    const groupName = articles[0].groupName || groupId;
    const exportables: ExportableArticle[] = articles.map((a) => ({
      articleId: a.articleId,
      title: a.title,
      source: a.source,
      date: a.date,
      url: a.url,
      html: a.offlineHtml || a.rawHtml,
      assets: a.assets,
    }));

    return this.buildZip(groupName, exportables, format);
  }

  exportSavedDownloadFolderZip(folderId: string, format: ExportFormat): { filename: string; buffer: Buffer } {
    const folder = this.db.getDownloadFolder(folderId);
    if (!folder) {
      throw new Error('下载分组不存在');
    }
    const articles = this.db.listSavedDownloadsFull(folderId);
    if (articles.length === 0) {
      throw new Error('该下载分组下暂无文章');
    }
    const exportables: ExportableArticle[] = articles.map((a) => ({
      articleId: a.articleId,
      title: a.title,
      source: a.source,
      date: a.date,
      url: a.url,
      html: a.offlineHtml || a.rawHtml,
      assets: a.assets,
    }));
    return this.buildZip(`下载-${folder.name}`, exportables, format);
  }

  async exportFavoriteFolderZip(folderId: string, format: ExportFormat): Promise<{ filename: string; buffer: Buffer }> {
    const folder = this.db.getFavoriteFolder(folderId);
    if (!folder) {
      throw new Error('收藏分组不存在');
    }
    const favorites = this.db.listFavoriteArticlesFull(folderId);
    if (favorites.length === 0) {
      throw new Error('该收藏分组下暂无文章');
    }

    const exportables: ExportableArticle[] = [];
    for (const fav of favorites) {
      const offline = this.db.getOfflineArticle(fav.articleId);
      let html = fav.contentHtml || offline?.offlineHtml || '';
      const assets = fav.assets.length > 0 ? fav.assets : offline?.assets || [];

      if (!html) {
        try {
          const detail = await this.client.getDetail(fav.articleId);
          html = detail.content || '';
        } catch {
          html = `<p>未能拉取正文，请访问原文链接：<a href="${escapeHtml(fav.url)}">${escapeHtml(fav.url)}</a></p>`;
        }
      }

      exportables.push({
        articleId: fav.articleId,
        title: fav.title,
        source: fav.source,
        date: fav.date,
        url: fav.url,
        html,
        assets,
        note: fav.note,
      });
    }

    return this.buildZip(`收藏-${folder.name}`, exportables, format);
  }

  private buildZip(
    bundleTitle: string,
    articles: ExportableArticle[],
    format: ExportFormat
  ): { filename: string; buffer: Buffer } {
    const files: Zippable = {};
    const addedAssets = new Set<string>();
    const exportedAt = new Date().toISOString();
    const indexEntries: Array<{ file: string; title: string; source: string; date: string; url: string }> = [];

    for (let i = 0; i < articles.length; i++) {
      const art = articles[i];
      const seq = String(i + 1).padStart(3, '0');
      const slug = sanitizeFilename(art.title || art.articleId).slice(0, 60) || art.articleId;

      // Rewrite /offline-media/<file> -> ../assets/<file> and bundle local media bytes
      const $ = cheerio.load(art.html || '', null, false);
      $('img').each((_, el) => {
        const src = $(el).attr('src') || '';
        if (src.startsWith('/offline-media/')) {
          const fname = path.basename(src);
          $(el).attr('src', `../assets/${fname}`);
          addAssetToZip(this.db.mediaDir, fname, files, addedAssets);
        }
      });

      for (const a of art.assets) {
        if (a.filename) {
          addAssetToZip(this.db.mediaDir, path.basename(a.filename), files, addedAssets);
        }
      }

      const rewrittenHtml = $.html();

      if (format === 'markdown') {
        const relPath = `articles/${seq}_${slug}.md`;
        const mdBody = this.turndown.turndown(rewrittenHtml);
        const frontmatter = [
          '---',
          `title: ${JSON.stringify(art.title)}`,
          `source: ${JSON.stringify(art.source)}`,
          `date: ${JSON.stringify(art.date)}`,
          `url: ${JSON.stringify(art.url)}`,
          `group: ${JSON.stringify(bundleTitle)}`,
          '---',
          '',
          `# ${art.title}`,
          '',
          `> 来源：${art.source || '未知'} | 发布时间：${formatDate(art.date)} | [查看原文](${art.url})`,
          art.note ? `\n> 备注：${art.note}\n` : '',
          '',
          mdBody,
          '',
        ].join('\n');

        files[relPath] = strToU8(frontmatter);
        indexEntries.push({ file: relPath, title: art.title, source: art.source, date: art.date, url: art.url });
      } else {
        const relPath = `articles/${seq}_${slug}.html`;
        const pageHtml = buildStandaloneArticleHtml(bundleTitle, art, rewrittenHtml);
        files[relPath] = strToU8(pageHtml);
        indexEntries.push({ file: relPath, title: art.title, source: art.source, date: art.date, url: art.url });
      }
    }

    if (format === 'markdown') {
      const readmeLines = [
        `# ${bundleTitle} — 离线新闻合集`,
        '',
        `- 导出时间：${formatDate(exportedAt)}`,
        `- 文章总数：${articles.length} 篇`,
        `- 离线图片数：${addedAssets.size} 张`,
        '',
        '## 目录',
        '',
        '| # | 标题 | 来源 | 发布时间 |',
        '|---|---|---|---|',
        ...indexEntries.map(
          (e, idx) =>
            `| ${idx + 1} | [${escapeMdCell(e.title)}](./${encodeURI(e.file)}) | ${escapeMdCell(e.source)} | ${formatDate(e.date)} |`
        ),
        '',
      ];
      files['README.md'] = strToU8(readmeLines.join('\n'));
    } else {
      files['index.html'] = strToU8(buildStandaloneIndexHtml(bundleTitle, exportedAt, indexEntries, addedAssets.size));
    }

    const zipped = zipSync(files, { level: 6 });
    const stamp = exportedAt.slice(0, 10);
    const safeBundle = sanitizeFilename(bundleTitle).slice(0, 40) || 'rss';
    const suffix = format === 'markdown' ? 'md' : 'html';
    const filename = `${safeBundle}_${suffix}_${stamp}.zip`;
    return { filename, buffer: Buffer.from(zipped) };
  }
}

function addAssetToZip(mediaDir: string, filename: string, files: Zippable, added: Set<string>): void {
  if (added.has(filename)) return;
  const fullPath = path.join(mediaDir, filename);
  if (!fs.existsSync(fullPath)) return;
  try {
    const bytes = fs.readFileSync(fullPath);
    files[`assets/${filename}`] = new Uint8Array(bytes);
    added.add(filename);
  } catch {
    // skip unreadable asset
  }
}

function sanitizeFilename(name: string): string {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function formatDate(iso: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 16);
}

function escapeMdCell(s: string): string {
  return (s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function escapeHtml(s: string): string {
  return (s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildStandaloneArticleHtml(bundleTitle: string, art: ExportableArticle, bodyHtml: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(art.title)} - ${escapeHtml(bundleTitle)}</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 780px; margin: 0 auto; padding: 28px 20px 64px; line-height: 1.8; color: #18181b; background: #fafaf9; }
    @media (prefers-color-scheme: dark) { body { color: #e4e4e7; background: #111113; } a { color: #60a5fa; } .meta, .back { color: #a1a1aa; } blockquote { background: #1c1c20; border-color: #3f3f46; } }
    .back { display: inline-block; margin-bottom: 18px; text-decoration: none; color: #52525b; font-size: 14px; }
    h1 { font-size: 26px; line-height: 1.35; margin: 0 0 12px; }
    .meta { font-size: 13px; color: #71717a; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid rgba(128,128,128,.2); }
    article img { max-width: 100%; height: auto; border-radius: 8px; display: block; margin: 16px auto; }
    article p { margin: 0 0 16px; }
    blockquote { margin: 16px 0; padding: 12px 16px; border-left: 3px solid #2563eb; background: #f4f4f5; border-radius: 0 6px 6px 0; }
    pre { overflow-x: auto; padding: 14px; border-radius: 8px; background: rgba(128,128,128,.12); }
  </style>
</head>
<body>
  <a class="back" href="../index.html">← 返回「${escapeHtml(bundleTitle)}」目录</a>
  <h1>${escapeHtml(art.title)}</h1>
  <div class="meta">来源：${escapeHtml(art.source || '未知')} · 时间：${escapeHtml(formatDate(art.date))}${art.url ? ` · <a href="${escapeHtml(art.url)}" target="_blank" rel="noopener">查看原文</a>` : ''}</div>
  ${art.note ? `<blockquote>备注：${escapeHtml(art.note)}</blockquote>` : ''}
  <article>${bodyHtml}</article>
</body>
</html>`;
}

function buildStandaloneIndexHtml(
  bundleTitle: string,
  exportedAt: string,
  entries: Array<{ file: string; title: string; source: string; date: string; url: string }>,
  assetCount: number
): string {
  const listHtml = entries
    .map(
      (e, idx) => `
    <li class="item" data-q="${escapeHtml((e.title + ' ' + e.source).toLowerCase())}">
      <a href="./${encodeURI(e.file)}">
        <span class="num">${String(idx + 1).padStart(2, '0')}</span>
        <span class="body">
          <span class="title">${escapeHtml(e.title)}</span>
          <span class="sub">${escapeHtml(e.source || '未知来源')} · ${escapeHtml(formatDate(e.date))}</span>
        </span>
      </a>
    </li>`
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(bundleTitle)} - 离线合集</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; max-width: 860px; margin: 0 auto; padding: 28px 20px 64px; background: #fafaf9; color: #18181b; }
    @media (prefers-color-scheme: dark) { body { background: #111113; color: #e4e4e7; } .item a { background: #18181b; border-color: #27272a; } input { background: #18181b; color: #e4e4e7; border-color: #27272a; } }
    h1 { margin: 0 0 8px; font-size: 26px; }
    .meta { color: #71717a; font-size: 13px; margin-bottom: 20px; }
    input { width: 100%; box-sizing: border-box; padding: 10px 14px; font-size: 14px; border-radius: 10px; border: 1px solid #d4d4d8; margin-bottom: 18px; }
    ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
    .item a { display: flex; gap: 14px; align-items: flex-start; padding: 14px 16px; border-radius: 12px; border: 1px solid #e4e4e7; background: #ffffff; text-decoration: none; color: inherit; }
    .item a:hover { border-color: #2563eb; }
    .num { font-family: ui-monospace, monospace; font-size: 12px; color: #71717a; padding-top: 3px; }
    .body { display: flex; flex-direction: column; gap: 4px; }
    .title { font-weight: 600; line-height: 1.45; }
    .sub { font-size: 12px; color: #71717a; }
  </style>
</head>
<body>
  <h1>${escapeHtml(bundleTitle)}</h1>
  <div class="meta">导出时间：${escapeHtml(formatDate(exportedAt))} · 共 ${entries.length} 篇文章 · ${assetCount} 张离线图片</div>
  <input id="q" type="search" placeholder="筛选离线文章标题或媒体..." />
  <ul id="list">${listHtml}</ul>
  <script>
    const input = document.getElementById('q');
    const items = Array.from(document.querySelectorAll('#list .item'));
    input.addEventListener('input', () => {
      const v = input.value.trim().toLowerCase();
      for (const el of items) {
        el.style.display = !v || el.dataset.q.includes(v) ? '' : 'none';
      }
    });
  </script>
</body>
</html>`;
}
