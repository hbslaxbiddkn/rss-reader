import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import { AppDatabase } from './db.js';
import { YinRssClient } from './yinrssClient.js';
import { DownloadManager } from './downloadManager.js';
import { GroupExporter } from './exporter.js';
import { HistoryColdService } from './historyCold.js';
import { createApiRouter } from './routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export interface ServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  apiBaseUrl?: string;
  staticDir?: string;
}

export function createApp(options: ServerOptions = {}): {
  app: Express;
  db: AppDatabase;
  client: YinRssClient;
  downloads: DownloadManager;
  exporter: GroupExporter;
  historyCold: HistoryColdService;
} {
  const port = options.port ?? Number(process.env.PORT || 3456);
  const db = new AppDatabase(options.dataDir);
  const client = new YinRssClient(db, options.apiBaseUrl);
  const downloads = new DownloadManager(db, client);
  const exporter = new GroupExporter(db, client);
  const historyCold = new HistoryColdService(db, client);

  const app = express();
  app.use(express.json({ limit: '60mb' }));
  app.use(express.raw({ type: 'application/octet-stream', limit: '512mb' }));

  app.use(
    '/offline-media',
    express.static(db.mediaDir, {
      maxAge: '30d',
      immutable: true,
    })
  );

  app.use('/api', createApiRouter({ db, client, downloads, exporter, historyCold, port }));

  const staticDir = options.staticDir ?? path.join(ROOT_DIR, 'dist');
  if (fs.existsSync(staticDir)) {
    app.use(express.static(staticDir));
    app.get(/^(?!\/api\/|\/offline-media\/).*/, (_req, res) => {
      res.sendFile(path.join(staticDir, 'index.html'));
    });
  }

  return { app, db, client, downloads, exporter, historyCold };
}

export function startServer(options: ServerOptions = {}) {
  const port = options.port ?? Number(process.env.PORT || 3456);
  const host = options.host ?? (process.env.HOST || '127.0.0.1');
  const { app, db } = createApp({ ...options, port });

  const server = app.listen(port, host, () => {
    console.log(`\n[RSS阅读器] 本地调试服务已启动: http://${host}:${port}\n`);
  });

  const shutdown = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, db };
}

const isDirectRun =
  process.argv[1] &&
  (path.resolve(process.argv[1]) === __filename ||
    path.resolve(process.argv[1]).replace(/\\/g, '/').endsWith('/server/index.ts') ||
    path.resolve(process.argv[1]).replace(/\\/g, '/').endsWith('/dist-server/index.js'));

if (isDirectRun) {
  startServer();
}
