import type { CapacitorConfig } from '@capacitor/cli';

/** Native Android and iOS shells around the same game build (dist/). All arenas ship inside the app. */
const config: CapacitorConfig = {
  appId: 'com.chessrealms.game',
  appName: 'Chess Realms',
  webDir: 'dist',
  backgroundColor: '#120c08',
  zoomEnabled: false,
  android: { allowMixedContent: false },
  ios: { contentInset: 'never', scrollEnabled: false },
};

export default config;
