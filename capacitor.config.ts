import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.rssreader.app',
  appName: 'RSS阅读器',
  webDir: 'dist',
  zoomEnabled: false,
  plugins: {
    CapacitorHttp: {
      enabled: true,
    },
    SystemBars: {
      insetsHandling: 'css',
      initialViewportFitValueHint: 'cover',
    },
  },
  android: {
    allowMixedContent: true,
  },
  ios: {
    scheme: 'App',
    contentInset: 'never',
    allowsLinkPreview: false,
    zoomEnabled: false,
    preferredContentMode: 'mobile',
  },
};

export default config;
