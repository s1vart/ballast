#!/bin/sh
# Create Ballast's Android upload keystore, outside the repo, and register it
# with Gradle. Run once per machine. Safe to re-run: it skips what exists.
#
#   ~/.ballast/ballast-upload.keystore   the key (alias "ballast")
#   ~/.gradle/gradle.properties          the four BALLAST_UPLOAD_* properties
#                                        that plugins/withReleaseSigning.js
#                                        makes android/app/build.gradle read
#
# Outside the repo on purpose: `expo prebuild --clean`, worktree cleanup and a
# fresh clone all wipe app/android, and a lost signing key can never be
# replaced. Android refuses to install an APK over one signed by a different
# key, so losing this file means "uninstall, lose local data, restore from the
# server" for every future build. Back up ~/.ballast somewhere safe.
#
# The password is generated here and written only to ~/.gradle/gradle.properties
# (created with mode 600). It is never printed; read it from that file if you
# ever need it by hand.
set -eu

KEYSTORE_DIR="$HOME/.ballast"
KEYSTORE="$KEYSTORE_DIR/ballast-upload.keystore"
ALIAS="ballast"
PROPS="$HOME/.gradle/gradle.properties"
JBR="/Applications/Android Studio.app/Contents/jbr/Contents/Home"

# Android Studio's bundled JDK is what the Gradle build uses; the same keytool
# keeps the keystore format in step with it.
KEYTOOL="$JBR/bin/keytool"
if [ ! -x "$KEYTOOL" ]; then
  KEYTOOL="$(command -v keytool || true)"
fi
if [ -z "$KEYTOOL" ]; then
  echo "make-upload-keystore: no keytool found (looked in $JBR/bin and on PATH)" >&2
  exit 1
fi

have_keystore=0; [ -f "$KEYSTORE" ] && have_keystore=1
have_props=0; grep -qs '^BALLAST_UPLOAD_STORE_PASSWORD=' "$PROPS" && have_props=1

if [ "$have_keystore" = 1 ] && [ "$have_props" = 0 ]; then
  echo "make-upload-keystore: $KEYSTORE exists but $PROPS has no BALLAST_UPLOAD_* properties." >&2
  echo "  Add them by hand (STORE_FILE, STORE_PASSWORD, KEY_ALIAS, KEY_PASSWORD); this script" >&2
  echo "  will not overwrite a keystore it did not just create." >&2
  exit 1
fi
if [ "$have_keystore" = 0 ] && [ "$have_props" = 1 ]; then
  echo "make-upload-keystore: $PROPS already names an upload keystore, but $KEYSTORE is missing." >&2
  echo "  Restore it from backup, or remove the BALLAST_UPLOAD_* lines to generate a new key" >&2
  echo "  (a new key cannot install over a build signed with the old one)." >&2
  exit 1
fi

if [ "$have_keystore" = 0 ]; then
  mkdir -p "$KEYSTORE_DIR"
  chmod 700 "$KEYSTORE_DIR"
  BALLAST_PW="$(openssl rand -base64 24)"
  export BALLAST_PW
  # -storepass:env / -keypass:env read the password from the environment, so
  # it never appears on a command line or in `ps`.
  "$KEYTOOL" -genkeypair -keystore "$KEYSTORE" -alias "$ALIAS" \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -storepass:env BALLAST_PW -keypass:env BALLAST_PW \
    -dname "CN=Ballast, O=Ballast, C=US"
  chmod 600 "$KEYSTORE"

  mkdir -p "$HOME/.gradle"
  if [ ! -f "$PROPS" ]; then
    (umask 077; : > "$PROPS")
  elif [ -s "$PROPS" ] && [ "$(tail -c 1 "$PROPS" | wc -l)" -eq 0 ]; then
    printf '\n' >> "$PROPS"   # the file did not end with a newline
  fi
  {
    printf '\n# Ballast upload key (app/scripts/make-upload-keystore.sh). Never commit these.\n'
    printf 'BALLAST_UPLOAD_STORE_FILE=%s\n' "$KEYSTORE"
    printf 'BALLAST_UPLOAD_STORE_PASSWORD=%s\n' "$BALLAST_PW"
    printf 'BALLAST_UPLOAD_KEY_ALIAS=%s\n' "$ALIAS"
    printf 'BALLAST_UPLOAD_KEY_PASSWORD=%s\n' "$BALLAST_PW"
  } >> "$PROPS"
  echo "Created $KEYSTORE and registered it in $PROPS"
else
  echo "$KEYSTORE already exists and $PROPS already registers it; nothing to do."
  BALLAST_PW="$(sed -n 's/^BALLAST_UPLOAD_STORE_PASSWORD=//p' "$PROPS" | head -n 1)"
  export BALLAST_PW
fi

echo "keystore: $KEYSTORE"
echo "alias:    $ALIAS"
"$KEYTOOL" -list -v -keystore "$KEYSTORE" -alias "$ALIAS" -storepass:env BALLAST_PW \
  | grep -E 'SHA256:' | sed 's/^[[:space:]]*/fingerprint /'
