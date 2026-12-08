import type {CapacitorConfig} from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.veloxai.app',
  appName: 'Velox AI',
  webDir: 'dist',
  server: {
    // Live deployment: the WebView loads the hosted app, so cloud updates
    // reach users without rebuilding the APK.
    url: 'https://velox-ai-five.vercel.app',
    cleartext: true,
  },
};

export default config;
