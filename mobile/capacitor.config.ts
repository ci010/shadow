import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.shadow.mobile',
  appName: 'Shadow',
  webDir: '../app/dist-mobile',
  // Capacitor's debug bridge otherwise logs native call arguments, including drafts.
  loggingBehavior: 'none',
  android: { allowMixedContent: true },
  ios: {
    contentInset: 'automatic',
  },
};

export default config;
