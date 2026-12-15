const { withAndroidManifest } = require('expo/config-plugins');

module.exports = function withAndroidCleartextTraffic(config) {
  const apiUrl = new URL(process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3001');
  if (apiUrl.protocol !== 'http:') return config;

  return withAndroidManifest(config, (modConfig) => {
    const application = modConfig.modResults.manifest.application?.[0];
    if (!application) {
      throw new Error('Could not configure Android cleartext traffic: application manifest is missing.');
    }
    application.$['android:usesCleartextTraffic'] = 'true';
    return modConfig;
  });
};
