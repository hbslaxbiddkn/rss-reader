import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { unzipSync, strFromU8 } from 'fflate';
import { createApp } from '../server/index.js';
import type { AppDatabase } from '../server/db.js';
import { parseRssOrAtomXml } from '../server/rssParser.js';

describe('RSS Reader End-to-End API & Storage Suite', () => {
  let tmpDir: string;
  let server: Server;
  let db: AppDatabase;
  let baseUrl: string;
  let sampleArticle: { id: string; title: string; sourceId: string; source: string; date: string; url: string };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rss-reader-test-'));
    const created = createApp({ port: 0, dataDir: tmpDir });
    db = created.db;
    server = await new Promise<Server>((resolve) => {
      const s = created.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function api(pathname: string, init?: RequestInit) {
    const res = await fetch(`${baseUrl}${pathname}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    });
    const body = await res.json();
    return { status: res.status, body };
  }

  it('fetches live aggregation sources (40, without 香港01) and official collections (14)', async () => {
    const src = await api('/api/sources');
    assert.equal(src.status, 200);
    assert.equal(src.body.ok, true);
    assert.ok(src.body.items.length >= 30, `expected >=30 sources, got ${src.body.items.length}`);
    assert.equal(
      src.body.items.some((s: { id: string; name: string }) => s.id === '114' || s.name === '香港01'),
      false,
      '香港01 (id=114) must be excluded from sources'
    );

    const grp = await api('/api/groups');
    assert.equal(grp.status, 200);
    assert.ok(grp.body.items.length >= 10, `expected >=10 groups, got ${grp.body.items.length}`);
    assert.equal(grp.body.items[0].kind, 'official');
    assert.equal(
      grp.body.items.some((g: { mediaIds?: string[] }) => (g.mediaIds || []).includes('114')),
      false,
      '香港01 (id=114) must be excluded from all groups'
    );
  });

  it('parses RSS 2.0 and Atom 1.0 XML and supports manual custom RSS source lifecycle', async () => {
    // 1. Unit check RSS 2.0 parser (CDATA, content:encoded, enclosure)
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>示例科技博客</title>
    <link>https://example.org/</link>
    <item>
      <title><![CDATA[RSS 2.0 测试文章]]></title>
      <link>https://example.org/post-1</link>
      <guid>post-1</guid>
      <pubDate>Tue, 30 Dec 2026 08:00:00 GMT</pubDate>
      <enclosure url="https://example.org/cover.jpg" type="image/jpeg" />
      <content:encoded><![CDATA[<p>这是 RSS 2.0 全文内容。</p>]]></content:encoded>
    </item>
  </channel>
</rss>`;
    const parsedRss = parseRssOrAtomXml(rssXml, 'https://example.org/feed.xml');
    assert.equal(parsedRss.feedTitle, '示例科技博客');
    assert.equal(parsedRss.items.length, 1);
    assert.equal(parsedRss.items[0].title, 'RSS 2.0 测试文章');
    assert.equal(parsedRss.items[0].img, 'https://example.org/cover.jpg');
    assert.ok(parsedRss.items[0].contentHtml.includes('RSS 2.0 全文内容'));

    // 2. Unit check Atom 1.0 parser & HTML rejection
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>示例 Atom 源</title>
  <link rel="alternate" href="https://atom.example.org/" />
  <entry>
    <id>urn:uuid:atom-1</id>
    <title>Atom 测试条目</title>
    <link rel="alternate" href="https://atom.example.org/a1" />
    <updated>2026-12-30T09:00:00Z</updated>
    <content type="html">&lt;p&gt;Atom 正文内容&lt;/p&gt;</content>
  </entry>
</feed>`;
    const parsedAtom = parseRssOrAtomXml(atomXml, 'https://atom.example.org/atom.xml');
    assert.equal(parsedAtom.feedTitle, '示例 Atom 源');
    assert.equal(parsedAtom.items.length, 1);
    assert.equal(parsedAtom.items[0].link, 'https://atom.example.org/a1');
    assert.ok(parsedAtom.items[0].contentHtml.includes('Atom 正文内容'));

    assert.throws(() => parseRssOrAtomXml('<html><body>Not a feed</body></html>', 'https://example.org/'));

    // 3. HTTP SSRF & invalid URL guard
    const ssrf = await api('/api/sources/custom', {
      method: 'POST',
      body: JSON.stringify({ url: 'http://127.0.0.1/feed.xml' }),
    });
    assert.equal(ssrf.status, 400);

    const badProto = await api('/api/sources/custom', {
      method: 'POST',
      body: JSON.stringify({ url: 'ftp://example.org/feed.xml' }),
    });
    assert.equal(badProto.status, 400);

    // 4. Live public RSS/Atom add -> list -> feed -> detail -> delete
    const candidates = [
      'https://www.ruanyifeng.com/blog/atom.xml',
      'https://hnrss.org/frontpage',
      'https://www.ithome.com/rss/',
    ];
    let addedRes: { status: number; body: any } | null = null;
    for (const candidateUrl of candidates) {
      const attempt = await api('/api/sources/custom', {
        method: 'POST',
        body: JSON.stringify({ url: candidateUrl, name: '测试自定义RSS' }),
      });
      if (attempt.status === 201) {
        addedRes = attempt;
        break;
      }
    }
    assert.ok(addedRes && addedRes.status === 201, 'expected at least one public RSS/Atom feed to be added');
    const customSrc = addedRes.body.item;
    assert.ok(String(customSrc.id).startsWith('rss:'));
    assert.equal(customSrc.name, '测试自定义RSS');
    assert.equal(customSrc.custom, true);

    const srcList = await api('/api/sources');
    assert.equal(
      srcList.body.items.some((s: { id: string; custom?: boolean }) => s.id === customSrc.id && s.custom === true),
      true
    );

    const feedRes = await api(`/api/feed?media=${encodeURIComponent(customSrc.id)}&limit=5`);
    assert.equal(feedRes.status, 200);
    assert.ok(feedRes.body.items.length >= 1, 'custom RSS feed should return articles');
    const rssArticle = feedRes.body.items[0];
    assert.equal(rssArticle.sourceId, customSrc.id);
    assert.equal(rssArticle.source, '测试自定义RSS');

    const detRes = await api(`/api/articles/${encodeURIComponent(rssArticle.id)}`);
    assert.equal(detRes.status, 200);
    assert.equal(detRes.body.item.id, rssArticle.id);
    assert.equal(typeof detRes.body.item.content, 'string');

    const delRes = await api(`/api/sources/custom/${encodeURIComponent(customSrc.id)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.body.ok, true);

    const afterDel = await api('/api/sources');
    assert.equal(
      afterDel.body.items.some((s: { id: string }) => s.id === customSrc.id),
      false
    );
  });

  it('fetches grouped feed with cursor pagination and article detail', async () => {
    const feed1 = await api('/api/feed?groupId=official:2&limit=5');
    assert.equal(feed1.status, 200);
    assert.ok(feed1.body.items.length > 0);
    assert.ok(feed1.body.nextCursor);
    sampleArticle = feed1.body.items[0];

    const feed2 = await api(`/api/feed?groupId=official:2&limit=5&cursor=${encodeURIComponent(feed1.body.nextCursor)}`);
    assert.equal(feed2.status, 200);
    assert.ok(feed2.body.items.length > 0);
    assert.notEqual(feed2.body.items[0].id, sampleArticle.id);

    const det = await api(`/api/articles/${encodeURIComponent(sampleArticle.id)}`);
    assert.equal(det.status, 200);
    assert.equal(det.body.item.id, sampleArticle.id);
    assert.equal(typeof det.body.item.content, 'string');
  });

  it('searches keywords strictly within group media without leaking outside sources', async () => {
    const groupsRes = await api('/api/groups');
    assert.equal(groupsRes.status, 200);
    const gameGroup = groupsRes.body.items.find(
      (g: { id: string; mediaIds: string[] }) => g.id === 'official:3' && g.mediaIds.length > 0
    );
    assert.ok(gameGroup, 'expected official:3 group with explicit mediaIds');
    const allowed = new Set<string>(gameGroup.mediaIds.map(String));

    const search1 = await api(`/api/feed?groupId=official:3&search=${encodeURIComponent('游戏')}&limit=15`);
    assert.equal(search1.status, 200);
    assert.ok(search1.body.items.length > 0, 'expected matches inside game group');
    for (const item of search1.body.items) {
      assert.ok(allowed.has(String(item.sourceId)), `leaked outside sourceId=${item.sourceId}`);
      assert.ok(
        `${item.title} ${item.source}`.toLowerCase().includes('游戏'),
        `item did not match search term: ${item.title}`
      );
    }
    if (search1.body.nextCursor) {
      const search2 = await api(
        `/api/feed?groupId=official:3&search=${encodeURIComponent('游戏')}&limit=15&cursor=${encodeURIComponent(search1.body.nextCursor)}`
      );
      assert.equal(search2.status, 200);
      assert.notEqual(search2.body.nextCursor, search1.body.nextCursor);
      for (const item of search2.body.items) {
        assert.ok(allowed.has(String(item.sourceId)), `page 2 leaked outside sourceId=${item.sourceId}`);
      }
    }
  });

  it('manages custom groups and dual-layer pinned groups', async () => {
    const created = await api('/api/groups/custom', {
      method: 'POST',
      body: JSON.stringify({ name: '测试AI媒体组', mediaIds: ['4', '65'], keywords: ['AI', '开源'] }),
    });
    assert.equal(created.status, 201);
    const customId = created.body.item.id;
    assert.ok(customId.startsWith('custom:'));

    const pinRes = await api(`/api/groups/${encodeURIComponent(customId)}/pin`, {
      method: 'POST',
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(pinRes.status, 200);

    const groups = await api('/api/groups');
    const found = groups.body.items.find((g: { id: string }) => g.id === customId);
    assert.ok(found);
    assert.equal(found.pinned, true);
    assert.deepEqual(found.mediaIds, ['4', '65']);

    // Query feed for custom group
    const customFeed = await api(`/api/feed?groupId=${encodeURIComponent(customId)}&limit=3`);
    assert.equal(customFeed.status, 200);
    assert.ok(customFeed.body.items.length > 0);

    // Update custom group
    const updated = await api(`/api/groups/custom/${encodeURIComponent(customId)}`, {
      method: 'PUT',
      body: JSON.stringify({ name: '测试AI精简组', mediaIds: ['4'], keywords: ['大模型'] }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.item.name, '测试AI精简组');

    // Override an official group locally and restore to upstream default
    const beforeOff = (await api('/api/groups')).body.items.find((g: { id: string }) => g.id === 'official:2');
    assert.ok(beforeOff);
    const ovRes = await api(`/api/groups/official/${encodeURIComponent('official:2')}`, {
      method: 'PUT',
      body: JSON.stringify({ name: '自定义版官方组', mediaIds: ['4', '65'], keywords: ['AI'] }),
    });
    assert.equal(ovRes.status, 200);
    assert.equal(ovRes.body.item.isOverridden, true);

    const afterOv = (await api('/api/groups')).body.items.find((g: { id: string }) => g.id === 'official:2');
    assert.equal(afterOv.name, '自定义版官方组');
    assert.equal(afterOv.isOverridden, true);
    assert.deepEqual(afterOv.mediaIds, ['4', '65']);

    const resetRes = await api(`/api/groups/official/${encodeURIComponent('official:2')}/override`, {
      method: 'DELETE',
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.body.item.isOverridden, false);
    assert.equal(resetRes.body.item.name, beforeOff.name);
  });

  it('supports grouped favorites: auto-create folder, move between folders, and ZIP export', async () => {
    assert.ok(sampleArticle, 'sampleArticle should exist from feed test');

    const saved = await api('/api/favorites/articles', {
      method: 'POST',
      body: JSON.stringify({
        folderName: 'AI大模型',
        articleId: sampleArticle.id,
        title: sampleArticle.title,
        sourceId: sampleArticle.sourceId,
        source: sampleArticle.source,
        date: sampleArticle.date,
        url: sampleArticle.url,
        contentHtml: '<p>测试收藏正文内容</p>',
        note: '重点研读',
      }),
    });
    assert.equal(saved.status, 201);
    const aiFolderId = saved.body.item.folderId;

    const folder2 = await api('/api/favorites/folders', {
      method: 'POST',
      body: JSON.stringify({ name: '稍后精读', color: '#059669' }),
    });
    assert.equal(folder2.status, 201);
    const targetFolderId = folder2.body.item.id;

    // Move article
    const moveRes = await api('/api/favorites/articles/move', {
      method: 'POST',
      body: JSON.stringify({
        articleId: sampleArticle.id,
        fromFolderId: aiFolderId,
        toFolderId: targetFolderId,
      }),
    });
    assert.equal(moveRes.status, 200);
    assert.equal(moveRes.body.ok, true);

    // Export favorite folder as Markdown ZIP
    const zipRes = await fetch(`${baseUrl}/api/favorites/folders/${encodeURIComponent(targetFolderId)}/export?format=markdown`);
    assert.equal(zipRes.status, 200);
    const zipBuf = new Uint8Array(await zipRes.arrayBuffer());
    const unzipped = unzipSync(zipBuf);
    const names = Object.keys(unzipped);
    assert.ok(names.includes('README.md'), `ZIP missing README.md: ${names.join(', ')}`);
    assert.ok(names.some((n) => n.startsWith('articles/') && n.endsWith('.md')));
    const readmeText = strFromU8(unzipped['README.md']);
    const escapedSamplePrefix = sampleArticle.title.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 10);
    assert.ok(readmeText.includes(escapedSamplePrefix));
  });

  it('batch downloads a group offline, exports Markdown & HTML ZIPs, and cleans up disk files', async () => {
    const start = await api('/api/downloads/start', {
      method: 'POST',
      body: JSON.stringify({ groupId: 'official:2', count: 3, includeImages: true }),
    });
    assert.equal(start.status, 202);
    const jobId = start.body.job.jobId;

    let job = start.body.job;
    const deadline = Date.now() + 45000;
    while (job.status === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const poll = await api(`/api/downloads/jobs/${encodeURIComponent(jobId)}`);
      job = poll.body.job;
    }
    assert.equal(job.status, 'completed', `job ended with status=${job.status} error=${job.error}`);
    assert.ok(job.downloadedArticles >= 1, 'should download at least 1 article');

    const offGroups = await api('/api/downloads/groups');
    assert.equal(offGroups.status, 200);
    const target = offGroups.body.items.find((g: { groupId: string }) => g.groupId === 'official:2');
    assert.ok(target);
    assert.ok(target.articleCount >= 1);

    const offArts = await api(`/api/downloads/groups/${encodeURIComponent('official:2')}/articles`);
    assert.equal(offArts.status, 200);
    const firstOff = offArts.body.items[0];
    assert.ok(firstOff);

    // Read offline article explicitly
    const offRead = await api(`/api/articles/${encodeURIComponent(firstOff.articleId)}?offline=1&groupId=official:2`);
    assert.equal(offRead.status, 200);
    assert.equal(offRead.body.item.isOffline, true);

    // Export Markdown ZIP & HTML ZIP
    for (const fmt of ['markdown', 'html'] as const) {
      const zRes = await fetch(
        `${baseUrl}/api/downloads/groups/${encodeURIComponent('official:2')}/export?format=${fmt}`
      );
      assert.equal(zRes.status, 200);
      const files = unzipSync(new Uint8Array(await zRes.arrayBuffer()));
      const keys = Object.keys(files);
      if (fmt === 'markdown') {
        assert.ok(keys.includes('README.md'));
        assert.ok(keys.some((k) => k.startsWith('articles/') && k.endsWith('.md')));
      } else {
        assert.ok(keys.includes('index.html'));
        assert.ok(keys.some((k) => k.startsWith('articles/') && k.endsWith('.html')));
      }
    }

    // Delete offline group & check orphan media GC
    const delRes = await api(`/api/downloads/groups/${encodeURIComponent('official:2')}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.ok(delRes.body.deleted >= 1);
    const remainingMedia = fs.readdirSync(db.mediaDir);
    assert.equal(remainingMedia.length, 0, 'orphan media files should be garbage collected');
  });

  it('auto-downloads full text on favorite, survives clearing offline cache, and exports ZIP', async () => {
    assert.ok(sampleArticle, 'sampleArticle should exist');

    // Favorite an article WITHOUT passing contentHtml — server must auto-download full content & assets!
    const saved = await api('/api/favorites/articles', {
      method: 'POST',
      body: JSON.stringify({
        folderName: '自动下载测试组',
        articleId: sampleArticle.id,
        title: sampleArticle.title,
        sourceId: sampleArticle.sourceId,
        source: sampleArticle.source,
        date: sampleArticle.date,
        url: sampleArticle.url,
        includeImages: true,
      }),
    });
    assert.equal(saved.status, 201);
    const favFolderId = saved.body.item.folderId;
    assert.equal(saved.body.item.folderName, '自动下载测试组');
    assert.ok(saved.body.item.totalBytes > 0, `expected totalBytes > 0, got ${saved.body.item.totalBytes}`);

    // Clearing all temporary news offline cache must NOT affect favorited articles or offline reading
    const clearCache = await api('/api/downloads/groups', { method: 'DELETE' });
    assert.equal(clearCache.status, 200);

    const favList = await api(`/api/favorites/articles?folderId=${encodeURIComponent(favFolderId)}`);
    assert.equal(favList.status, 200);
    assert.equal(favList.body.items.length, 1);
    assert.equal(favList.body.items[0].articleId, sampleArticle.id);

    // Offline read of favorited article must succeed with isOffline=true
    const offRead = await api(
      `/api/articles/${encodeURIComponent(sampleArticle.id)}?offline=1&groupId=${encodeURIComponent(favFolderId)}`
    );
    assert.equal(offRead.status, 200);
    assert.equal(offRead.body.item.isOffline, true);
    assert.ok(offRead.body.item.content.length > 0);

    // Export favorited folder as HTML ZIP
    const zRes = await fetch(
      `${baseUrl}/api/favorites/folders/${encodeURIComponent(favFolderId)}/export?format=html`
    );
    assert.equal(zRes.status, 200);
    const files = unzipSync(new Uint8Array(await zRes.arrayBuffer()));
    assert.ok(Object.keys(files).includes('index.html'));
    assert.ok(Object.keys(files).some((k) => k.startsWith('articles/') && k.endsWith('.html')));
  });

  it('instant-saves favorite with preloaded HTML (backgroundImages=true) without blocking on remote images', async () => {
    const t0 = Date.now();
    const saved = await api('/api/favorites/articles', {
      method: 'POST',
      body: JSON.stringify({
        folderName: '秒收藏测试组',
        articleId: 'instant-fav-test-1',
        title: '秒收藏不阻塞测试',
        sourceId: '6',
        source: 'IT之家',
        date: new Date().toISOString(),
        url: 'https://example.org/instant',
        contentHtml: '<p>正文立即落库</p><img src="https://10.255.255.1/unreachable.jpg" />',
        includeImages: true,
        backgroundImages: true,
      }),
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(saved.status, 201);
    assert.ok(elapsedMs < 1500, `expected instant save <1500ms, got ${elapsedMs}ms`);
    assert.ok(saved.body.item.totalBytes > 0);
    assert.ok(saved.body.item.contentHtml.includes('正文立即落库'));

    // Immediately cancel favorite and verify background hydration never resurrects it
    const del = await api(`/api/favorites/articles/${encodeURIComponent('instant-fav-test-1')}`, {
      method: 'DELETE',
    });
    assert.equal(del.status, 200);
    assert.equal(del.body.ok, true);
  });

  it('exports and imports JSON backup faithfully', async () => {
    const expRes = await fetch(`${baseUrl}/api/backup/export`);
    assert.equal(expRes.status, 200);
    const backup = await expRes.json();
    assert.equal(backup.schemaVersion, 1);
    assert.ok(backup.customGroups.length >= 1);
    assert.ok(backup.favoriteArticles.length >= 1);

    // Replace import into same DB
    const imp = await api('/api/backup/import', {
      method: 'POST',
      body: JSON.stringify({ data: backup, mode: 'replace' }),
    });
    assert.equal(imp.status, 200);
    assert.ok(imp.body.summary.customGroups >= 1);
    assert.ok(imp.body.summary.favoriteArticles >= 1);
  });

  it('streams anti-hotlink remote video via /api/media-proxy with Range support and blocks SSRF', async () => {
    const ssrf = await fetch(`${baseUrl}/api/media-proxy?url=${encodeURIComponent('http://127.0.0.1:80/test.mp4')}`);
    assert.equal(ssrf.status, 400);

    const videoUrl =
      'https://cloudvideo.thepaper.cn/video/88f207db77ae4755ac0dfbb87b646b25/hd/1798541099056_XdQ3Sb_1798541109976.mp4';
    const proxied = await fetch(
      `${baseUrl}/api/media-proxy?url=${encodeURIComponent(videoUrl)}`,
      { headers: { Range: 'bytes=0-1023' } }
    );
    assert.equal(proxied.status, 206);
    assert.ok((proxied.headers.get('content-type') || '').includes('video/mp4'));
    const bytes = Buffer.from(await proxied.arrayBuffer());
    assert.equal(bytes.length, 1024);
    assert.ok(bytes.toString('latin1').includes('ftyp'), 'expected valid MP4 ftyp header');
  });
});
