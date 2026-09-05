// Expo config plugin: give the embedded expo-updates manifest a fresh identity
// on every Android build.
//
// expo-updates' Gradle task `create<Variant>UpdatesResources` writes
// assets/app.manifest, which is the embedded update's identity: a random `id`
// and a `commitTime` of "now". The task declares only the project root, the
// node path, the entry file and a debuggable flag as inputs, and none of those
// change from one build to the next, so Gradle marks it UP-TO-DATE after the
// first run and every later APK ships the FIRST build's manifest.
//
// On the phone, expo-updates launches whichever update has the newest
// commitTime. An OTA update published after that first build therefore
// outranks every newer install, and the app looks "reverted": Ballast ran a
// July 16 OTA bundle for seven weeks while three September builds were
// installed over it, each carrying a July 12 commitTime (found 2026-09-04).
//
// The task is not @CacheableTask, so refusing the up-to-date check is enough:
// it re-runs, and the APK's app.manifest carries the real build time. Verify a
// build with:  unzip -p app-release.apk assets/app.manifest
const { withAppBuildGradle } = require('@expo/config-plugins');

const MARKER = '// expo-updates: regenerate the embedded manifest on every build';
const SNIPPET = `
${MARKER}
// (added by plugins/withFreshUpdatesManifest.js — see that file for why)
tasks.configureEach { t ->
  if (t.name ==~ /create.*UpdatesResources/) {
    t.outputs.upToDateWhen { false }
  }
}
`;

/** Pure: the build.gradle text with the snippet appended once. */
function addFreshManifestTask(gradle) {
  if (gradle.includes(MARKER)) return gradle;
  return `${gradle.trimEnd()}\n${SNIPPET}`;
}

module.exports = function withFreshUpdatesManifest(config) {
  return withAppBuildGradle(config, (c) => {
    c.modResults.contents = addFreshManifestTask(c.modResults.contents);
    return c;
  });
};
module.exports.addFreshManifestTask = addFreshManifestTask;
