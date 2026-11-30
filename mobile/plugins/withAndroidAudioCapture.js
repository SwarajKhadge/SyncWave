/**
 * Expo Config Plugin: Android 10+ AudioPlaybackCapture & Android 14+ MediaProjection FGS
 * Automatically injects required permissions and foregroundServiceType="mediaProjection"
 * into AndroidManifest.xml during Expo cloud APK builds (zero manual native editing).
 */
const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

module.exports = function withAndroidAudioCapture(config) {
  return withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults;
    const mainApp = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);

    // Ensure Android 14+ foreground service permissions are declared
    const perms = manifest.manifest['uses-permission'] || [];
    const requiredPerms = [
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION',
      'android.permission.RECORD_AUDIO',
      'android.permission.WAKE_LOCK',
    ];
    for (const perm of requiredPerms) {
      if (!perms.some((p) => p.$?.['android:name'] === perm)) {
        perms.push({ $: { 'android:name': perm } });
      }
    }
    manifest.manifest['uses-permission'] = perms;

    // Declare MediaProjection foreground service type required on Android 14+ (API 34+)
    mainApp.service = mainApp.service || [];
    const serviceName = 'com.oney.WebRTCModule.MediaProjectionService';
    let existing = mainApp.service.find((s) => s.$?.['android:name'] === serviceName);
    if (!existing) {
      existing = {
        $: {
          'android:name': serviceName,
          'android:exported': 'false',
          'android:foregroundServiceType': 'mediaProjection',
        },
      };
      mainApp.service.push(existing);
    } else {
      existing.$['android:foregroundServiceType'] = 'mediaProjection';
    }

    return cfg;
  });
};
