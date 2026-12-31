import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { Router, type Request, type Response } from 'express';
import type { AppDatabase } from './db.js';
import type { YinRssClient } from './yinrssClient.js';
import { isSafePublicHttpUrl, type DownloadManager } from './downloadManager.js';
import type { ExportFormat, GroupExporter } from './exporter.js';
import type { HistoryColdService } from './historyCold.js';
import type { HistorySyncRecord } from './types.js';

export interface RouteDeps {
  db: AppDatabase;
  client: YinRssClient;
  downloads: DownloadManager;
  exporter: GroupExporter;
  historyCold: HistoryColdService;
  port: number;
}

export function createApiRouter(deps: RouteDeps): Router {
  const { db, client, downloads, exporter, historyCold, port } = deps;
  const router = Router();

  const asyncHandler =
    (fn: (req: Request, res: Response) => Promise<void> | void) =>
    (req: Request, res: Response): void => {
      Promise.resolve(fn(req, res)).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ ok: false, error: message });
      });
    };

  // ---------- Health & Network Info ----------
  router.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'rss-reader', time: new Date().toISOString() });
  });

  router.get('/system/network', (_req, res) => {
    const interfaces = os.networkInterfaces();
    const urls: string[] = [`http://localhost:${port}`];
    for (const infos of Object.values(interfaces)) {
      for (const info of infos || []) {
        if (info.family === 'IPv4' && !info.internal) {
          urls.push(`http://${info.address}:${port}`);
        }
      }
    }
    res.json({ ok: true, port, urls, dataDir: db.dataDir });
  });

  // ---------- Sources & Groups ----------
  router.get(
    '/sources',
    asyncHandler(async (req, res) => {
      const force = req.query.refresh === '1';
      const result = await client.getSources(force);
      res.json({ ok: true, items: result.items, stale: result.stale });
    })
  );

  router.post(
    '/sources/custom',
    asyncHandler(async (req, res) => {
      const { url, name } = req.body ?? {};
      if (!url || !String(url).trim()) {
        res.status(400).json({ ok: false, error: '请输入 RSS 订阅地址' });
        return;
      }
      try {
        const created = await client.addCustomRssSource({
          url: String(url).trim(),
          name: typeof name === 'string' ? name.trim() : undefined,
        });
        res.status(201).json({ ok: true, item: created.item, fetchedCount: created.fetchedCount });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.status(400).json({ ok: false, error: message });
      }
    })
  );

  router.delete(
    '/sources/custom/:id',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      const ok = client.deleteCustomRssSource(id);
      res.json({ ok });
    })
  );

  router.get(
    '/groups',
    asyncHandler(async (req, res) => {
      const force = req.query.refresh === '1';
      const result = await client.getUnifiedGroups(force);
      res.json({ ok: true, items: result.groups, stale: result.stale });
    })
  );

  router.post(
    '/groups/custom',
    asyncHandler(async (req, res) => {
      const { name, mediaIds, keywords } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '分组名称不能为空' });
        return;
      }
      const media = Array.isArray(mediaIds) ? mediaIds.map(String) : [];
      const kws = Array.isArray(keywords) ? keywords.map(String) : [];
      if (media.length === 0 && kws.length === 0) {
        res.status(400).json({ ok: false, error: '请至少选择一个媒体源或输入一个关键词' });
        return;
      }
      const created = db.createCustomGroup(String(name), media, kws);
      res.status(201).json({
        ok: true,
        item: { ...created, kind: 'custom', pinned: false, pinOrder: 999999 },
      });
    })
  );

  router.put(
    '/groups/custom/:id',
    asyncHandler(async (req, res) => {
      const id = String(req.params.id);
      const { name, mediaIds, keywords } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '分组名称不能为空' });
        return;
      }
      const media = Array.isArray(mediaIds) ? mediaIds.map(String) : [];
      const kws = Array.isArray(keywords) ? keywords.map(String) : [];
      if (media.length === 0 && kws.length === 0) {
        res.status(400).json({ ok: false, error: '请至少选择一个媒体源或输入一个关键词' });
        return;
      }
      const updated = db.updateCustomGroup(id, String(name), media, kws);
      if (!updated) {
        res.status(404).json({ ok: false, error: '自定义分组不存在' });
        return;
      }
      res.json({ ok: true, item: { ...updated, kind: 'custom' } });
    })
  );

  router.delete(
    '/groups/custom/:id',
    asyncHandler(async (req, res) => {
      const ok = db.deleteCustomGroup(String(req.params.id));
      res.json({ ok });
    })
  );

  router.put(
    '/groups/official/:id',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      const { name, mediaIds, keywords } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '分组名称不能为空' });
        return;
      }
      const media = Array.isArray(mediaIds) ? mediaIds.map(String) : [];
      const kws = Array.isArray(keywords) ? keywords.map(String) : [];
      if (media.length === 0 && kws.length === 0) {
        res.status(400).json({ ok: false, error: '请至少选择一个媒体源或输入一个关键词' });
        return;
      }
      const saved = db.saveOfficialGroupOverride(id, String(name), media, kws);
      res.json({
        ok: true,
        item: {
          id: saved.groupId,
          kind: 'official',
          name: saved.name,
          mediaIds: saved.mediaIds,
          keywords: saved.keywords,
          pinned: false,
          pinOrder: 999999,
          isOverridden: true,
          updatedAt: saved.updatedAt,
        },
      });
    })
  );

  router.delete(
    '/groups/official/:id/override',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      db.deleteOfficialGroupOverride(id);
      const restored = await client.resolveGroup(id);
      res.json({ ok: true, item: restored });
    })
  );

  router.post(
    '/groups/:id/pin',
    asyncHandler(async (req, res) => {
      const groupId = decodeURIComponent(String(req.params.id));
      const pinned = Boolean(req.body?.pinned);
      db.setGroupPinned(groupId, pinned);
      res.json({ ok: true, groupId, pinned });
    })
  );

  // ---------- Feed & Article Detail ----------
  router.get(
    '/feed',
    asyncHandler(async (req, res) => {
      const groupId = typeof req.query.groupId === 'string' ? req.query.groupId : undefined;
      const limit = Number(req.query.limit || 25);
      const cursorId = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
      const explicitMedia =
        typeof req.query.media === 'string' && req.query.media ? req.query.media.split(',').filter(Boolean) : undefined;
      const explicitKeyword =
        typeof req.query.keyword === 'string' && req.query.keyword
          ? req.query.keyword.split(',').filter(Boolean)
          : undefined;
      const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

      let mediaIds = explicitMedia;
      let keywords = explicitKeyword;
      let resolvedGroupName = '全部';

      if (groupId) {
        const group = await client.resolveGroup(groupId);
        if (!group) {
          res.status(404).json({ ok: false, error: '分组不存在' });
          return;
        }
        resolvedGroupName = group.name;
        mediaIds = group.mediaIds;
        keywords = group.keywords;
      }

      try {
        if (search && mediaIds && mediaIds.length > 0) {
          const result = await client.searchFeedInMedia({
            mediaIds,
            search,
            cursorId,
            targetMatches: Math.min(Math.max(limit, 15), 25),
            maxScanPages: 8,
          });
          res.json({
            ok: true,
            items: result.items,
            nextCursor: result.nextCursor,
            groupName: resolvedGroupName,
            offlineFallback: false,
          });
          return;
        }
        const effectiveKeywords = search ? [search] : keywords;
        const items = await client.getFeed({ limit, cursorId, mediaIds, keywords: effectiveKeywords });
        const nextCursor = items.length > 0 ? items[items.length - 1].id : null;
        res.json({ ok: true, items, nextCursor, groupName: resolvedGroupName, offlineFallback: false });
      } catch (err) {
        // Automatic offline fallback if this group has downloaded offline articles!
        if (groupId && !cursorId) {
          const offline = db.listOfflineArticles(groupId);
          if (offline.length > 0) {
            res.json({
              ok: true,
              items: offline.map((o) => ({
                id: o.articleId,
                title: o.title,
                sourceId: o.sourceId,
                source: o.source,
                img: o.localCover || o.img,
                date: o.date,
                url: o.url,
              })),
              nextCursor: null,
              groupName: resolvedGroupName,
              offlineFallback: true,
            });
            return;
          }
        }
        throw err;
      }
    })
  );

  router.get(
    '/articles/:id',
    asyncHandler(async (req, res) => {
      const articleId = String(req.params.id);
      const preferOffline = req.query.offline === '1';
      const groupId = typeof req.query.groupId === 'string' ? req.query.groupId : undefined;

      const favHit = db.getFavoriteArticleFull(articleId, groupId);
      const savedDl = db.getSavedDownloadArticle(articleId, groupId);
      const offline = db.getOfflineArticle(articleId, groupId);

      const localHtml =
        (favHit && favHit.contentHtml ? {
          id: favHit.articleId,
          title: favHit.title,
          sourceId: favHit.sourceId,
          source: favHit.source,
          date: favHit.date,
          url: favHit.url,
          img: favHit.localCover || favHit.img,
          content: favHit.contentHtml,
        } : null) ||
        (savedDl ? {
          id: savedDl.articleId,
          title: savedDl.title,
          sourceId: savedDl.sourceId,
          source: savedDl.source,
          date: savedDl.date,
          url: savedDl.url,
          img: savedDl.localCover || savedDl.img,
          content: savedDl.offlineHtml || savedDl.rawHtml,
        } : null) ||
        (offline ? {
          id: offline.articleId,
          title: offline.title,
          sourceId: offline.sourceId,
          source: offline.source,
          date: offline.date,
          url: offline.url,
          img: offline.localCover || offline.img,
          content: offline.offlineHtml || offline.rawHtml,
        } : null);

      if (preferOffline && localHtml) {
        res.json({
          ok: true,
          item: { ...localHtml, isOffline: true },
        });
        return;
      }

      try {
        const detail = await client.getDetail(articleId);
        // If already favorited/cached locally with localized images, serve seamlessly
        if (localHtml && localHtml.content) {
          res.json({
            ok: true,
            item: {
              ...detail,
              content: localHtml.content,
              img: localHtml.img || detail.img,
              isOffline: true,
            },
          });
          return;
        }
        res.json({ ok: true, item: { ...detail, isOffline: false } });
      } catch (err) {
        if (localHtml) {
          res.json({
            ok: true,
            item: { ...localHtml, isOffline: true },
          });
          return;
        }
        throw err;
      }
    })
  );

  // ---------- Image Proxy (for online anti-hotlink images) ----------
  router.get(
    '/image-proxy',
    asyncHandler(async (req, res) => {
      const target = typeof req.query.url === 'string' ? req.query.url : '';
      if (!target || !isSafePublicHttpUrl(target)) {
        res.status(400).send('Invalid url');
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const upstream = await fetch(target, {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            Accept: 'image/*,*/*;q=0.8',
          },
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!upstream.ok) {
          res.status(upstream.status).end();
          return;
        }
        const contentType = upstream.headers.get('content-type') || 'image/jpeg';
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.send(buf);
      } catch {
        clearTimeout(timer);
        res.status(502).end();
      }
    })
  );

  // ---------- Media Stream Proxy (Range-capable, no-referrer video/audio streaming) ----------
  router.get(
    '/media-proxy',
    asyncHandler(async (req, res) => {
      const target = typeof req.query.url === 'string' ? req.query.url : '';
      if (!target || !isSafePublicHttpUrl(target)) {
        res.status(400).send('Invalid url');
        return;
      }

      const controller = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onResClose);

      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: '*/*',
      };
      if (typeof req.headers.range === 'string' && req.headers.range) {
        headers.Range = req.headers.range;
      }

      try {
        const upstream = await fetch(target, {
          headers,
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });

        if (!upstream.ok && upstream.status !== 206) {
          res.off('close', onResClose);
          res.status(upstream.status).end();
          return;
        }

        const ct = upstream.headers.get('content-type') || 'application/octet-stream';
        const cl = upstream.headers.get('content-length');
        const cr = upstream.headers.get('content-range');
        const ar = upstream.headers.get('accept-ranges') || 'bytes';

        res.status(upstream.status);
        res.setHeader('Content-Type', ct);
        res.setHeader('Accept-Ranges', ar);
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (cl) res.setHeader('Content-Length', cl);
        if (cr) res.setHeader('Content-Range', cr);

        if (!upstream.body) {
          res.off('close', onResClose);
          res.end();
          return;
        }

        const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
        nodeStream.on('error', () => {
          if (!res.headersSent) res.status(502);
          if (!res.writableEnded) res.end();
        });
        res.on('close', () => {
          nodeStream.destroy();
        });
        nodeStream.pipe(res);
      } catch {
        res.off('close', onResClose);
        if (!res.headersSent && !res.writableEnded) {
          res.status(502).end();
        }
      }
    })
  );

  // ---------- Tiered Read History, LAN Sync & Weekly Cold Archive ----------
  router.get('/read-history', (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const fulltext = req.query.fulltext === '1' || req.query.fulltext === 'true';
    const sourceId = typeof req.query.sourceId === 'string' ? req.query.sourceId : undefined;
    const weekKey = typeof req.query.weekKey === 'string' ? req.query.weekKey : undefined;
    const monthKey = typeof req.query.monthKey === 'string' ? req.query.monthKey : undefined;
    const wantFull = req.query.full === '1' || Boolean(q || sourceId || weekKey || monthKey);
    const ids = db.listReadIds();
    if (wantFull) {
      const items = db.listReadHistory({ q, fulltext, sourceId, weekKey, monthKey });
      res.json({ ok: true, ids, items });
      return;
    }
    res.json({ ok: true, ids });
  });

  router.post('/read-history', (req, res) => {
    const { articleId, title, source, sourceId, url, publishedAt, device } = req.body ?? {};
    if (!articleId) {
      res.status(400).json({ ok: false, error: '缺少 articleId' });
      return;
    }
    db.markRead(String(articleId), String(title || ''), String(source || ''), {
      sourceId: typeof sourceId === 'string' ? sourceId : undefined,
      url: typeof url === 'string' ? url : undefined,
      publishedAt: typeof publishedAt === 'string' ? publishedAt : undefined,
      device: typeof device === 'string' ? device : 'desktop',
    });
    res.json({ ok: true });
  });

  router.post(
    '/read-history/snapshot',
    asyncHandler(async (req, res) => {
      const body = req.body ?? {};
      if (!body.articleId) {
        res.status(400).json({ ok: false, error: '缺少 articleId' });
        return;
      }
      await historyCold.saveSnapshotWithCold({
        articleId: String(body.articleId),
        title: String(body.title || ''),
        sourceId: typeof body.sourceId === 'string' ? body.sourceId : '',
        source: String(body.source || ''),
        url: typeof body.url === 'string' ? body.url : '',
        publishedAt: typeof body.publishedAt === 'string' ? body.publishedAt : '',
        contentText: typeof body.contentText === 'string' ? body.contentText : undefined,
        imageUrls: Array.isArray(body.imageUrls) ? body.imageUrls.map(String) : undefined,
        charCount: typeof body.charCount === 'number' ? body.charCount : undefined,
        rawHtml: typeof body.rawHtml === 'string' ? body.rawHtml : undefined,
        saveColdImages: body.saveColdImages !== false,
        device: typeof body.device === 'string' ? body.device : 'desktop',
      });
      res.json({ ok: true });
    })
  );

  router.get('/read-history/export/jsonl', (req, res) => {
    const weekKey = typeof req.query.weekKey === 'string' ? req.query.weekKey : undefined;
    const monthKey = typeof req.query.monthKey === 'string' ? req.query.monthKey : undefined;
    const year = typeof req.query.year === 'string' ? req.query.year : undefined;
    const records = db.exportHistorySyncRecords({
      weekKey,
      monthKey,
      year,
      includeContent: true,
      includeColdHtml: false,
    });
    const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    const stamp = weekKey || monthKey || year || new Date().toISOString().slice(0, 10);
    const filename = `rss-history-${stamp}.jsonl`;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(body);
  });

  router.post('/read-history/import/jsonl', (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const mode = req.body?.mode === 'replace' ? 'replace' : 'merge';
    const records: HistorySyncRecord[] = [];
    const trimmed = text.trim();
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) {
          for (const item of arr) if (item?.articleId) records.push(item as HistorySyncRecord);
        }
      } catch {
        res.status(400).json({ ok: false, error: 'JSON 格式解析失败' });
        return;
      }
    } else {
      for (const line of trimmed.split(/\r?\n/)) {
        const l = line.trim();
        if (!l) continue;
        try {
          const item = JSON.parse(l) as HistorySyncRecord;
          if (item?.articleId) records.push(item);
        } catch {
          // ignore bad line
        }
      }
    }
    const result = db.mergeHistorySyncRecords(records, mode);
    res.json({ ok: true, ...result, mode });
  });

  router.get('/read-history/export/cold-bundle', (req, res) => {
    const weekKey = typeof req.query.weekKey === 'string' ? req.query.weekKey : undefined;
    const { filename, buffer } = historyCold.exportColdBundle(weekKey);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  });

  router.post('/read-history/import/cold-bundle', (req, res) => {
    const mode = req.query.mode === 'replace' || req.body?.mode === 'replace' ? 'replace' : 'merge';
    let buf: Buffer | null = null;
    if (Buffer.isBuffer(req.body)) {
      buf = req.body;
    } else if (typeof req.body?.base64 === 'string') {
      const raw = req.body.base64.includes(',') ? req.body.base64.split(',').pop() : req.body.base64;
      buf = Buffer.from(raw, 'base64');
    }
    if (!buf || buf.byteLength === 0) {
      res.status(400).json({ ok: false, error: '归档包内容为空' });
      return;
    }
    const result = historyCold.importColdBundle(buf, mode);
    res.json({ ok: true, ...result, mode });
  });

  router.get('/read-history/cold/stats', (_req, res) => {
    res.json({ ok: true, stats: db.getColdStagingStats() });
  });

  router.get('/read-history/cold/weeks', (_req, res) => {
    res.json({ ok: true, items: db.listColdWeeks(), archiveDir: db.coldArchivesDir });
  });

  router.post(
    '/read-history/cold/weeks/:weekKey/backfill',
    asyncHandler(async (req, res) => {
      const weekKey = decodeURIComponent(String(req.params.weekKey));
      const result = await historyCold.backfillWeekImages(weekKey);
      res.json({ ok: true, weekKey, ...result });
    })
  );

  router.post(
    '/read-history/cold/weeks/:weekKey/archive',
    asyncHandler(async (req, res) => {
      const weekKey = decodeURIComponent(String(req.params.weekKey));
      const excludeArticleIds = Array.isArray(req.body?.excludeArticleIds)
        ? req.body.excludeArticleIds.map(String)
        : [];
      const cleanStagingAfter = Boolean(req.body?.cleanStagingAfter);
      const result = historyCold.archiveColdWeek(weekKey, { excludeArticleIds, cleanStagingAfter });
      res.json({ ok: true, ...result });
    })
  );

  router.get('/read-history/cold/weeks/:weekKey/download', (req, res) => {
    const weekKey = decodeURIComponent(String(req.params.weekKey));
    const rec = db.getColdArchiveRecord(weekKey);
    if (!rec || !fs.existsSync(rec.archivePath)) {
      res.status(404).json({ ok: false, error: '尚未生成该周的冷归档文件' });
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(rec.filename)}`);
    fs.createReadStream(rec.archivePath).pipe(res);
  });

  router.delete('/read-history/cold/weeks/:weekKey/staging', (req, res) => {
    const weekKey = decodeURIComponent(String(req.params.weekKey));
    const result = db.cleanWeekColdStaging(weekKey);
    res.json({ ok: true, weekKey, ...result });
  });

  router.post('/read-history/cold/open-dir', (_req, res) => {
    try {
      if (process.platform === 'win32') {
        spawn('explorer', [db.coldArchivesDir], { detached: true, stdio: 'ignore' }).unref();
      }
    } catch {
      // ignore
    }
    res.json({ ok: true, path: db.coldArchivesDir });
  });

  router.get('/read-history/lan-sync/status', (_req, res) => {
    res.json({ ok: true, status: historyCold.getLanSyncStatus() });
  });

  router.post(
    '/read-history/lan-sync/start',
    asyncHandler(async (req, res) => {
      const portNum = Number(req.body?.port || 13457);
      const status = await historyCold.startLanSyncServer(portNum);
      res.json({ ok: true, status });
    })
  );

  router.post(
    '/read-history/lan-sync/stop',
    asyncHandler(async (_req, res) => {
      const status = await historyCold.stopLanSyncServer();
      res.json({ ok: true, status });
    })
  );

  router.get('/read-history/:articleId/content', (req, res) => {
    const articleId = decodeURIComponent(String(req.params.articleId));
    const data = db.getHistoryContent(articleId);
    res.json({ ok: true, ...data });
  });

  router.delete('/read-history/:articleId', (req, res) => {
    const articleId = decodeURIComponent(String(req.params.articleId));
    const ok = db.deleteReadHistoryItem(articleId);
    res.json({ ok });
  });

  router.delete('/read-history', (_req, res) => {
    db.clearReadHistory();
    res.json({ ok: true });
  });

  // ---------- Favorite Folders & Grouped Favorites ----------
  router.get('/favorites/folders', (_req, res) => {
    res.json({ ok: true, items: db.listFavoriteFolders() });
  });

  router.post(
    '/favorites/folders',
    asyncHandler(async (req, res) => {
      const { name, color } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '收藏分组名称不能为空' });
        return;
      }
      const folder = db.createFavoriteFolder(String(name), typeof color === 'string' ? color : '#2563eb');
      res.status(201).json({ ok: true, item: folder });
    })
  );

  router.put(
    '/favorites/folders/:id',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      const { name, color } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '收藏分组名称不能为空' });
        return;
      }
      const updated = db.updateFavoriteFolder(id, String(name), typeof color === 'string' ? color : undefined);
      if (!updated) {
        res.status(404).json({ ok: false, error: '收藏分组不存在' });
        return;
      }
      res.json({ ok: true, item: updated });
    })
  );

  router.delete(
    '/favorites/folders/:id',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      const ok = db.deleteFavoriteFolder(id);
      res.json({ ok });
    })
  );

  router.get('/favorites/membership', (_req, res) => {
    res.json({ ok: true, map: db.getFavoriteMembershipMap() });
  });

  router.get('/favorites/articles', (req, res) => {
    const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json({ ok: true, items: db.listFavoriteArticles(folderId, q) });
  });

  router.post(
    '/favorites/articles',
    asyncHandler(async (req, res) => {
      const body = req.body ?? {};
      if (!body.articleId || !body.title) {
        res.status(400).json({ ok: false, error: '缺少文章信息' });
        return;
      }
      const saved = await downloads.saveFavoriteWithAutoDownload({
        folderId: typeof body.folderId === 'string' ? body.folderId : undefined,
        folderName: typeof body.folderName === 'string' ? body.folderName : undefined,
        articleId: String(body.articleId),
        title: String(body.title),
        sourceId: body.sourceId ? String(body.sourceId) : '',
        source: body.source ? String(body.source) : '',
        img: body.img ? String(body.img) : '',
        date: body.date ? String(body.date) : '',
        url: body.url ? String(body.url) : '',
        contentHtml: typeof body.contentHtml === 'string' ? body.contentHtml : null,
        note: body.note ? String(body.note) : '',
        includeImages: body.includeImages !== false,
        backgroundImages: body.backgroundImages === true,
      });
      res.status(201).json({ ok: true, item: saved });
    })
  );

  router.post(
    '/favorites/articles/move',
    asyncHandler(async (req, res) => {
      const { articleId, fromFolderId, toFolderId } = req.body ?? {};
      if (!articleId || !fromFolderId || !toFolderId) {
        res.status(400).json({ ok: false, error: '参数不完整' });
        return;
      }
      const ok = db.moveFavoriteArticle(String(articleId), String(fromFolderId), String(toFolderId));
      res.json({ ok });
    })
  );

  router.delete(
    '/favorites/articles/:articleId',
    asyncHandler(async (req, res) => {
      const articleId = String(req.params.articleId);
      const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : undefined;
      const ok = db.removeFavoriteArticle(articleId, folderId);
      res.json({ ok });
    })
  );

  router.get(
    '/favorites/folders/:id/export',
    asyncHandler(async (req, res) => {
      const folderId = decodeURIComponent(String(req.params.id));
      const format: ExportFormat = req.query.format === 'html' ? 'html' : 'markdown';
      const { filename, buffer } = await exporter.exportFavoriteFolderZip(folderId, format);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.send(buffer);
    })
  );

  // ---------- Grouped Offline Downloads & Export ----------
  router.get('/downloads/groups', (_req, res) => {
    res.json({
      ok: true,
      items: db.listOfflineGroups(),
      offlineArticleIds: db.getOfflineArticleIds(),
    });
  });

  router.get('/downloads/groups/:groupId/articles', (req, res) => {
    const groupId = decodeURIComponent(String(req.params.groupId));
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json({ ok: true, items: db.listOfflineArticles(groupId, q) });
  });

  router.delete('/downloads/groups', (_req, res) => {
    const deleted = db.clearAllOfflineCache();
    res.json({ ok: true, deleted });
  });

  router.delete('/downloads/groups/:groupId', (req, res) => {
    const groupId = decodeURIComponent(String(req.params.groupId));
    const deleted = db.deleteOfflineGroup(groupId);
    res.json({ ok: true, deleted });
  });

  router.delete('/downloads/groups/:groupId/articles/:articleId', (req, res) => {
    const groupId = decodeURIComponent(String(req.params.groupId));
    const articleId = String(req.params.articleId);
    const ok = db.deleteOfflineArticle(groupId, articleId);
    res.json({ ok });
  });

  router.get(
    '/downloads/groups/:groupId/export',
    asyncHandler(async (req, res) => {
      const groupId = decodeURIComponent(String(req.params.groupId));
      const format: ExportFormat = req.query.format === 'html' ? 'html' : 'markdown';
      const { filename, buffer } = exporter.exportOfflineGroupZip(groupId, format);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.send(buffer);
    })
  );

  router.post(
    '/downloads/start',
    asyncHandler(async (req, res) => {
      const { groupId, count, includeImages, forceRefresh } = req.body ?? {};
      if (!groupId) {
        res.status(400).json({ ok: false, error: '缺少 groupId' });
        return;
      }
      const group = await client.resolveGroup(String(groupId));
      if (!group) {
        res.status(404).json({ ok: false, error: '目标分组不存在' });
        return;
      }
      const job = downloads.startGroupDownload({
        group,
        count: Number(count || 30),
        includeImages: includeImages !== false,
        forceRefresh: Boolean(forceRefresh),
      });
      res.status(202).json({ ok: true, job });
    })
  );

  router.post(
    '/downloads/article',
    asyncHandler(async (req, res) => {
      const { groupId, groupName, articleId, item, includeImages } = req.body ?? {};
      if (!articleId) {
        res.status(400).json({ ok: false, error: '缺少 articleId' });
        return;
      }
      const result = await downloads.downloadSingleArticle({
        groupId: String(groupId || 'official:1'),
        groupName: String(groupName || '单篇缓存'),
        articleId: String(articleId),
        item,
        includeImages: includeImages !== false,
      });
      res.json({ ok: true, result });
    })
  );

  router.get('/downloads/jobs', (_req, res) => {
    res.json({ ok: true, items: downloads.listJobs() });
  });

  router.get('/downloads/jobs/:jobId', (req, res) => {
    const job = downloads.getJob(String(req.params.jobId));
    if (!job) {
      res.status(404).json({ ok: false, error: '下载任务不存在' });
      return;
    }
    res.json({ ok: true, job });
  });

  router.post('/downloads/jobs/:jobId/cancel', (req, res) => {
    const ok = downloads.cancelJob(String(req.params.jobId));
    res.json({ ok });
  });

  // ---------- Saved Download Folders & Articles (Separate from Offline Cache) ----------
  router.get('/saved-downloads/folders', (_req, res) => {
    res.json({ ok: true, items: db.listDownloadFolders() });
  });

  router.post(
    '/saved-downloads/folders',
    asyncHandler(async (req, res) => {
      const { name, color } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '下载分组名称不能为空' });
        return;
      }
      const folder = db.createDownloadFolder(String(name), typeof color === 'string' ? color : '#059669');
      res.status(201).json({ ok: true, item: folder });
    })
  );

  router.put(
    '/saved-downloads/folders/:id',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      const { name, color } = req.body ?? {};
      if (!name || !String(name).trim()) {
        res.status(400).json({ ok: false, error: '下载分组名称不能为空' });
        return;
      }
      const updated = db.updateDownloadFolder(id, String(name), typeof color === 'string' ? color : undefined);
      if (!updated) {
        res.status(404).json({ ok: false, error: '下载分组不存在' });
        return;
      }
      res.json({ ok: true, item: updated });
    })
  );

  router.delete(
    '/saved-downloads/folders/:id',
    asyncHandler(async (req, res) => {
      const id = decodeURIComponent(String(req.params.id));
      const ok = db.deleteDownloadFolder(id);
      res.json({ ok });
    })
  );

  router.get('/saved-downloads/membership', (_req, res) => {
    res.json({ ok: true, map: db.getSavedDownloadMembershipMap() });
  });

  router.get('/saved-downloads/articles', (req, res) => {
    const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : undefined;
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    res.json({ ok: true, items: db.listSavedDownloads(folderId, q) });
  });

  router.post(
    '/saved-downloads/articles',
    asyncHandler(async (req, res) => {
      const { folderId, folderName, articleId, item, includeImages } = req.body ?? {};
      if (!articleId) {
        res.status(400).json({ ok: false, error: '缺少 articleId' });
        return;
      }
      const saved = await downloads.saveArticleToDownloadFolder({
        folderId: typeof folderId === 'string' ? folderId : undefined,
        folderName: typeof folderName === 'string' ? folderName : undefined,
        articleId: String(articleId),
        item,
        includeImages: includeImages !== false,
      });
      res.status(201).json({ ok: true, item: saved });
    })
  );

  router.post(
    '/saved-downloads/articles/move',
    asyncHandler(async (req, res) => {
      const { articleId, fromFolderId, toFolderId } = req.body ?? {};
      if (!articleId || !fromFolderId || !toFolderId) {
        res.status(400).json({ ok: false, error: '参数不完整' });
        return;
      }
      const ok = db.moveSavedDownloadArticle(String(articleId), String(fromFolderId), String(toFolderId));
      res.json({ ok });
    })
  );

  router.delete(
    '/saved-downloads/articles/:articleId',
    asyncHandler(async (req, res) => {
      const articleId = String(req.params.articleId);
      const folderId = typeof req.query.folderId === 'string' ? req.query.folderId : undefined;
      const ok = db.removeSavedDownloadArticle(articleId, folderId);
      res.json({ ok });
    })
  );

  router.get(
    '/saved-downloads/folders/:id/export',
    asyncHandler(async (req, res) => {
      const folderId = decodeURIComponent(String(req.params.id));
      const format: ExportFormat = req.query.format === 'html' ? 'html' : 'markdown';
      const { filename, buffer } = exporter.exportSavedDownloadFolderZip(folderId, format);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
      res.send(buffer);
    })
  );

  // ---------- JSON Backup Export / Import ----------
  router.get('/backup/export', (_req, res) => {
    const payload = db.exportBackup();
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="rss-backup-${stamp}.json"`);
    res.send(JSON.stringify(payload, null, 2));
  });

  router.post(
    '/backup/import',
    asyncHandler(async (req, res) => {
      const { data, mode } = req.body ?? {};
      const payload = data && typeof data === 'object' ? data : req.body;
      if (!payload || typeof payload !== 'object') {
        res.status(400).json({ ok: false, error: '备份文件格式无效' });
        return;
      }
      const importMode = mode === 'replace' ? 'replace' : 'merge';
      const summary = db.importBackup(payload, importMode);
      res.json({ ok: true, summary, mode: importMode });
    })
  );

  return router;
}
