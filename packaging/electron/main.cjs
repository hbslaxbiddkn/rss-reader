/**
 * Electron Desktop Main Process for RSS Reader
 * Boots the built-in Express + node:sqlite server inside Electron's Node 24 runtime,
 * persists user data cleanly inside Electron's userData folder, and opens a native window.
 */
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, session, shell } = require('electron');

let serverHandle = null;

function listenOnPort(expressApp, preferredPort) {
  return new Promise((resolve, reject) => {
    const tryBind = (port, allowFallback) => {
      const srv = http.createServer(expressApp);
      const onError = (err) => {
        if (allowFallback && err && err.code === 'EADDRINUSE' && port !== 0) {
          tryBind(0, false);
        } else {
          reject(err);
        }
      };
      srv.once('error', onError);
      srv.once('listening', () => {
        srv.off('error', onError);
        const addr = srv.address();
        const boundPort = typeof addr === 'object' && addr && addr.port ? addr.port : port;
        resolve({ server: srv, port: boundPort });
      });
      srv.listen(port, '0.0.0.0');
    };
    tryBind(preferredPort, true);
  });
}

async function bootServer() {
  const appRoot = app.getAppPath();
  const userDataDir = path.join(app.getPath('userData'), 'data');
  const serverModulePath = path.join(appRoot, 'dist-server', 'index.js');
  const mod = await import(pathToFileURL(serverModulePath).href);
  const preferredPort = Number(process.env.PORT || 3456);

  const created = mod.createApp({
    port: preferredPort,
    dataDir: userDataDir,
    staticDir: path.join(appRoot, 'dist'),
  });

  const { server, port } = await listenOnPort(created.app, preferredPort);
  serverHandle = { server, db: created.db };
  return port;
}

async function createWindow() {
  const port = await bootServer();
  const appRoot = app.getAppPath();

  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 420,
    minHeight: 620,
    title: 'RSS阅读器',
    icon: path.join(appRoot, 'public', 'icon-512.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Evict any legacy Service Worker / CacheStorage from older desktop builds (preserves localStorage & SQLite DB)
  await session.defaultSession
    .clearStorageData({ storages: ['serviceworkers', 'cachestorage'] })
    .catch(() => undefined);

  await win.loadURL(`http://127.0.0.1:${port}`);

  // Smoke-test hook: if RSSREADER_ELECTRON_SMOKE=1, verify DOM loaded then exit 0 cleanly
  if (process.env.RSSREADER_ELECTRON_SMOKE === '1') {
    const title = await win.webContents.executeJavaScript('document.title');
    const fs = require('node:fs');
    const outPath = process.env.RSSREADER_SMOKE_OUT;
    if (outPath) {
      fs.writeFileSync(outPath, JSON.stringify({ ok: true, port, title, electron: process.versions.electron, node: process.versions.node }));
    }
    setTimeout(() => {
      app.quit();
    }, 800);
  }
}

app.whenReady().then(() => {
  // Strip Referer/Origin on external media & image requests to avoid CDN 403 anti-hotlink blocks
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      try {
        const u = new URL(details.url);
        const host = u.hostname.toLowerCase();
        if (host !== '127.0.0.1' && host !== 'localhost') {
          const headers = { ...details.requestHeaders };
          for (const key of Object.keys(headers)) {
            const low = key.toLowerCase();
            if (low === 'referer' || low === 'origin') {
              delete headers[key];
            }
          }
          callback({ requestHeaders: headers });
          return;
        }
      } catch {
        // pass through
      }
      callback({ requestHeaders: details.requestHeaders });
    }
  );

  createWindow().catch((err) => {
    console.error('Failed to start Electron window:', err);
    app.exit(1);
  });
});

app.on('window-all-closed', () => {
  if (serverHandle && serverHandle.server) {
    serverHandle.server.close();
  }
  if (serverHandle && serverHandle.db) {
    try {
      serverHandle.db.close();
    } catch {
      // ignore
    }
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
