import type {CapacitorConfig} from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.veloxai.app',
  appName: 'Velox AI',
  webDir: 'dist',
  // Local asset load: WebView loads file:///android_asset/public/index.html.
    // No remote server URL — the app works offline for its core UI. Cloud API
    // calls use absolute HTTPS via apiUrl() -> PROD_API_ORIGIN when protocol is file:.
  android: {
    allowMixedContent: false,
    // Never expose the release WebView to remote DevTools inspection.
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    SocialLogin: {
      providers: {
        google: true,
        facebook: false,
        apple: false,
        twitter: false,
      },
    },
  },
};

export default config;
