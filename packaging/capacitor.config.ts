/**
 * Capacitor Mobile Packaging Configuration (Android / iOS)
 *
 * Prerequisites when ready to build native mobile packages:
 *   npm install @capacitor/core @capacitor/cli @capacitor/android
 *   npm run build:web
 *   npx cap add android
 *   npx cap sync
 *
 * Note: Because upstream RSS endpoints do not expose wildcard CORS headers,
 * either point `server.url` to your LAN/self-hosted RSS Reader Node service,
 * or enable CapacitorHttp native plugin in capacitor.config.ts.
 */
const config = {
  appId: 'com.rssreader.app',
  appName: 'RSS阅读器',
  webDir: '../dist',
  plugins: {
    CapacitorHttp: {
      enabled: true,
    },
  },
  server: {
    androidScheme: 'https',
    cleartext: true,
    // Uncomment to point mobile shell directly to your desktop/self-hosted Node server:
    // url: 'http://192.168.1.100:3456',
  },
};

export default config;
