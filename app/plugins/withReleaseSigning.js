// Expo config plugin: decide the release keystore, the release build type's
// debuggable flag and the Android SDK path at prebuild time, from the
// environment.
//
// `expo prebuild` generates android/ from Expo's template. The template signs
// the release build type with the DEBUG keystore, and that is what has let
// every Ballast build install in place over the previous one: Android only
// installs an APK over an app signed by the same key. Two other things had to
// be redone by hand after every prebuild: `debuggable true` in the release
// build type, so `adb run-as` can read the on-device SQLite for verification
// (scripts/plan-against-db.mjs), and android/local.properties, where Gradle
// looks for the SDK.
//
// All three are decided here, by environment variables read when the mods
// run, so a plain `expo prebuild` still produces exactly the template's output:
//
//   BALLAST_SIGNING=upload
//       Sign the release build type with the upload key. The four
//       BALLAST_UPLOAD_* values come from Gradle properties
//       (~/.gradle/gradle.properties, written by scripts/make-upload-keystore.sh)
//       and a missing one fails the Gradle build at configuration time, by
//       name, instead of somewhere deep in the build. Unset: the debug
//       keystore, as before. An upload-signed APK cannot install over the
//       phone's debug-signed build; that takes `adb uninstall`, which wipes
//       local data, so the switch waits until the server holds a backup.
//       (README, "Building the phone build".)
//
//   BALLAST_DEBUGGABLE_RELEASE=1
//       `debuggable true` in the release build type: the in-place verification
//       build. Must be unset for any build that leaves the phone.
//
//   ANDROID_HOME or ANDROID_SDK_ROOT
//       Written to android/local.properties as sdk.dir. With neither set,
//       ~/Library/Android/sdk (Android Studio's default) is used if it exists;
//       otherwise a warning, and Gradle will need ANDROID_HOME when it runs.
//
// SDK 57's CLI recreates android/ on every prebuild; `--no-clean` reuses it
// and re-runs the mods on the files already there. Either way each
// build.gradle edit is present exactly when its variable is set at the latest
// prebuild: on a reused android/, a switch left on by an earlier prebuild is
// removed, never accumulated. The edits are string insertions against the
// SDK 57 template (expo-template-bare-minimum); should its signingConfigs or
// release build type change shape, they throw at prebuild rather than quietly
// produce a debug-signed "release".
const { withAppBuildGradle, withDangerousMod, WarningAggregator } = require('@expo/config-plugins');
const fs = require('fs');
const os = require('os');
const path = require('path');

const UPLOAD_PROPERTIES = [
  'BALLAST_UPLOAD_STORE_FILE',
  'BALLAST_UPLOAD_STORE_PASSWORD',
  'BALLAST_UPLOAD_KEY_ALIAS',
  'BALLAST_UPLOAD_KEY_PASSWORD',
];

const SIGNING_MARKER = '// Ballast: release signed with the upload key (BALLAST_SIGNING=upload)';
const RELEASE_SIGNING_CONFIG = `        release {
            ${SIGNING_MARKER}
            // (added by plugins/withReleaseSigning.js — see that file for why)
            // The values live in ~/.gradle/gradle.properties, written by
            // scripts/make-upload-keystore.sh. A missing one fails here, by name.
            def uploadProperties = [${UPLOAD_PROPERTIES.map((p) => `'${p}'`).join(', ')}]
            def missing = uploadProperties.findAll { !project.hasProperty(it) }
            if (!missing.isEmpty()) {
                throw new GradleException("Ballast release signing: " + missing.join(", ") +
                    " not set. Run app/scripts/make-upload-keystore.sh, or add them to ~/.gradle/gradle.properties.")
            }
            def uploadStore = project.file(project.property('BALLAST_UPLOAD_STORE_FILE'))
            if (!uploadStore.isFile()) {
                throw new GradleException("Ballast release signing: keystore not found at " + uploadStore +
                    " (BALLAST_UPLOAD_STORE_FILE in ~/.gradle/gradle.properties).")
            }
            storeFile uploadStore
            storePassword project.property('BALLAST_UPLOAD_STORE_PASSWORD')
            keyAlias project.property('BALLAST_UPLOAD_KEY_ALIAS')
            keyPassword project.property('BALLAST_UPLOAD_KEY_PASSWORD')
        }
`;

const DEBUGGABLE_MARKER = '// Ballast: debuggable release (BALLAST_DEBUGGABLE_RELEASE=1)';
const DEBUGGABLE_SNIPPET = `            ${DEBUGGABLE_MARKER}
            // (added by plugins/withReleaseSigning.js) Deliberate: lets \`adb run-as\`
            // read the on-device SQLite for verification (scripts/plan-against-db.mjs).
            // Must be off for any build that leaves the phone.
            debuggable true
`;

const TEMPLATE_CHANGED = 'the template changed, update plugins/withReleaseSigning.js';
const HAND_EDITED = 'it differs from what the plugin writes (edited by hand?); run `npx expo prebuild --platform android --clean`';

/** Index just past the `}` that closes the `{` at `open`. */
function closeOf(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return i + 1;
  }
  throw new Error(`withReleaseSigning: unbalanced braces in android/app/build.gradle after offset ${open}`);
}

/** The `release { ... }` build type inside `buildTypes { ... }`: start of its line, index just past that line, and its end. */
function releaseBuildType(gradle) {
  const buildTypes = gradle.indexOf('buildTypes {');
  const release = buildTypes === -1 ? -1 : gradle.indexOf('release {', buildTypes);
  if (release === -1 || release > closeOf(gradle, gradle.indexOf('{', buildTypes))) {
    throw new Error(`withReleaseSigning: no \`release {\` build type in android/app/build.gradle; ${TEMPLATE_CHANGED}`);
  }
  const open = gradle.indexOf('{', release);
  return { start: gradle.lastIndexOf('\n', release) + 1, lineEnd: gradle.indexOf('\n', open) + 1, end: closeOf(gradle, open) };
}

/** Pure: the release build type's `signingConfig` line switched from one signingConfig to another, which must appear exactly once. */
function useSigningConfig(gradle, from, to) {
  const { start, end } = releaseBuildType(gradle);
  const block = gradle.slice(start, end);
  const uses = block.split(`signingConfig signingConfigs.${from}`).length - 1;
  if (uses !== 1) {
    throw new Error(
      `withReleaseSigning: expected the release build type to name signingConfigs.${from} once, found ${uses}; ${TEMPLATE_CHANGED}`
    );
  }
  return gradle.slice(0, start) + block.replace(`signingConfig signingConfigs.${from}`, `signingConfig signingConfigs.${to}`) + gradle.slice(end);
}

/** Pure: build.gradle with a `release` signingConfig that reads the BALLAST_UPLOAD_* properties, and the release build type signed by it. */
function addUploadSigning(gradle) {
  if (gradle.includes(SIGNING_MARKER)) return gradle;
  const signingConfigs = gradle.indexOf('signingConfigs {');
  const debug = signingConfigs === -1 ? -1 : gradle.indexOf('debug {', signingConfigs);
  if (debug === -1) {
    throw new Error(`withReleaseSigning: no \`signingConfigs { debug { ... } }\` in android/app/build.gradle; ${TEMPLATE_CHANGED}`);
  }
  const afterDebug = gradle.indexOf('\n', closeOf(gradle, gradle.indexOf('{', debug))) + 1;
  const out = gradle.slice(0, afterDebug) + RELEASE_SIGNING_CONFIG + gradle.slice(afterDebug);
  return useSigningConfig(out, 'debug', 'release');
}

/** Pure: build.gradle without the upload-key signingConfig, the release build type back on the debug keystore. */
function removeUploadSigning(gradle) {
  if (!gradle.includes(SIGNING_MARKER)) return gradle;
  if (!gradle.includes(RELEASE_SIGNING_CONFIG)) {
    throw new Error(`withReleaseSigning: android/app/build.gradle has an upload signingConfig but ${HAND_EDITED}`);
  }
  return useSigningConfig(gradle.replace(RELEASE_SIGNING_CONFIG, ''), 'release', 'debug');
}

/** Pure: build.gradle with `debuggable true` in the release build type. */
function addDebuggableRelease(gradle) {
  if (gradle.includes(DEBUGGABLE_MARKER)) return gradle;
  const { lineEnd } = releaseBuildType(gradle);
  return gradle.slice(0, lineEnd) + DEBUGGABLE_SNIPPET + gradle.slice(lineEnd);
}

/** Pure: build.gradle without the plugin's `debuggable true`. */
function removeDebuggableRelease(gradle) {
  if (!gradle.includes(DEBUGGABLE_MARKER)) return gradle;
  if (!gradle.includes(DEBUGGABLE_SNIPPET)) {
    throw new Error(`withReleaseSigning: android/app/build.gradle has the debuggable-release snippet but ${HAND_EDITED}`);
  }
  return gradle.replace(DEBUGGABLE_SNIPPET, '');
}

const DEFAULT_SDK_DIR = path.join(os.homedir(), 'Library', 'Android', 'sdk');

/** The SDK directory to write and where it came from, or null when there is none to write. */
function resolveSdkDir(env = process.env, defaultSdkDir = DEFAULT_SDK_DIR) {
  for (const name of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    if (env[name]) return { dir: env[name], source: name };
  }
  if (fs.existsSync(defaultSdkDir)) return { dir: defaultSdkDir, source: "Android Studio's default location" };
  return null;
}

const LOCAL_PROPERTIES_COMMENT =
  '# sdk.dir written by plugins/withReleaseSigning.js at prebuild, from ANDROID_HOME, ANDROID_SDK_ROOT or ~/Library/Android/sdk';

/** Pure: local.properties text with `sdk.dir` set to `dir`, keeping any other lines. */
function renderLocalProperties(existing, dir) {
  const kept = existing
    .split('\n')
    .filter((line) => !/^\s*sdk\.dir\s*=/.test(line) && line !== LOCAL_PROPERTIES_COMMENT)
    .join('\n')
    .trim();
  // Java properties: backslash and colon are escaped in values, the way Android Studio writes them.
  const value = dir.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  return `${kept ? `${kept}\n` : ''}${LOCAL_PROPERTIES_COMMENT}\nsdk.dir=${value}\n`;
}

function writeLocalProperties(platformProjectRoot) {
  const sdk = resolveSdkDir();
  if (!sdk) {
    WarningAggregator.addWarningAndroid(
      'withReleaseSigning',
      `no Android SDK found: ANDROID_HOME and ANDROID_SDK_ROOT are unset and ${DEFAULT_SDK_DIR} does not exist, ` +
        'so android/local.properties was not written. Gradle will stop with "SDK location not found" unless ANDROID_HOME is set when it runs.'
    );
    return;
  }
  const file = path.join(platformProjectRoot, 'local.properties');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, renderLocalProperties(existing, sdk.dir));
  console.log(`withReleaseSigning: android/local.properties sdk.dir=${sdk.dir} (from ${sdk.source})`);
}

/** The two switches, validated so that a typo cannot pass for "off". */
function readSwitches(env = process.env) {
  const signing = env.BALLAST_SIGNING || '';
  if (signing !== '' && signing !== 'upload') {
    throw new Error(`withReleaseSigning: BALLAST_SIGNING must be "upload" or unset, got "${signing}"`);
  }
  const debuggable = env.BALLAST_DEBUGGABLE_RELEASE || '';
  if (!['', '0', '1'].includes(debuggable)) {
    throw new Error(`withReleaseSigning: BALLAST_DEBUGGABLE_RELEASE must be "1", "0" or unset, got "${debuggable}"`);
  }
  return { uploadSigning: signing === 'upload', debuggableRelease: debuggable === '1' };
}

/** Pure: build.gradle with each edit present exactly when its switch is on. */
function applySwitches(gradle, { uploadSigning, debuggableRelease }) {
  gradle = uploadSigning ? addUploadSigning(gradle) : removeUploadSigning(gradle);
  return debuggableRelease ? addDebuggableRelease(gradle) : removeDebuggableRelease(gradle);
}

module.exports = function withReleaseSigning(config) {
  // Dangerous mods run before the file-backed mods; local.properties has no
  // mod of its own, and nothing later in prebuild touches it.
  config = withDangerousMod(config, [
    'android',
    async (c) => {
      writeLocalProperties(c.modRequest.platformProjectRoot);
      return c;
    },
  ]);
  return withAppBuildGradle(config, (c) => {
    const switches = readSwitches();
    c.modResults.contents = applySwitches(c.modResults.contents, switches);
    if (switches.uploadSigning) {
      console.log('withReleaseSigning: release build type signed with the UPLOAD key (BALLAST_SIGNING=upload); it will not install over a debug-signed build');
    }
    if (switches.debuggableRelease) {
      console.log('withReleaseSigning: release build type is DEBUGGABLE (BALLAST_DEBUGGABLE_RELEASE=1); not for a build that leaves the phone');
    }
    return c;
  });
};
module.exports.applySwitches = applySwitches;
module.exports.addUploadSigning = addUploadSigning;
module.exports.removeUploadSigning = removeUploadSigning;
module.exports.addDebuggableRelease = addDebuggableRelease;
module.exports.removeDebuggableRelease = removeDebuggableRelease;
module.exports.renderLocalProperties = renderLocalProperties;
module.exports.resolveSdkDir = resolveSdkDir;
module.exports.readSwitches = readSwitches;
