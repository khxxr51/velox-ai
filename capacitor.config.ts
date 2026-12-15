import type {CapacitorConfig} from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.veloxai.app',
  appName: 'Velox AI',
  webDir: 'dist',
  server: {
    // Live deployment: the WebView loads the hosted app, so cloud updates
    // reach users without rebuilding the APK. HTTPS only — never enable
    // cleartext or mixed content.
    url: 'https://velox-ai-five.vercel.app',
  },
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
