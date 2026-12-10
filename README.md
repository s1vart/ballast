# Ballast — Plaid integration scaffold

Real, working **Plaid** bank-linking for the Ballast budgeting app, in two parts:

```
  ┌─────────────┐   link_token    ┌──────────────┐   client_id +   ┌───────┐
  │  Expo app   │ ───────────────▶│  your server │   secret ──────▶│ Plaid │
  │  (S25)      │   public_token  │  (Node)      │   access_token   │       │
  │             │ ◀───────────────│  holds tokens│ ◀───────────────│       │
  └─────────────┘   balances/txns └──────────────┘                 └───────┘
```

**The golden rule:** your Plaid `secret` and the bank `access_token`s live **only on the server**, never on the phone. The app only ever handles a short-lived `link_token` (to open Link) and a short-lived `public_token` (which it hands straight to the server to exchange).

- `server/` — Node/Express backend. Creates link tokens, exchanges public tokens, returns balances + transactions.
- `app/` — Expo/React Native source. Opens Plaid Link and stores synced accounts next to manual ones.

---

## Prerequisites

- **Node 18+**
- A **Plaid account** — sign up at [dashboard.plaid.com](https://dashboard.plaid.com). The free **Trial plan** gives you real production data for up to 10 linked banks; **Sandbox** (fake test banks) is always free and is what you'll use first.
- For the app: **Android Studio** (emulator) or a physical device, because the Plaid SDK needs a **development build — it does NOT run in Expo Go.**

---

## 1 · Plaid dashboard

1. Copy your **`client_id`** and **Sandbox `secret`** from **Developers → Keys**.
2. Under **Link → API / allowed** settings, add your **Android package name** (use `io.github.s1vart.ballast`, or whatever you set in `app/app.json`). This must match, or Android Link fails.

---

## 2 · Backend

```bash
cd server
npm ci                    # reproducible install from the committed lockfile
cp .env.example .env      # then fill in PLAID_CLIENT_ID, PLAID_SECRET, ANDROID_PACKAGE_NAME
openssl rand -hex 32      # -> paste as API_KEY in .env
openssl rand -hex 32      # -> paste as DATA_KEY in .env  (back it up! losing it = relink banks)
npm start
```

Check it's up: `curl localhost:8080/health` → `{"ok":true}`.

- `API_KEY` — shared secret the app sends on every request (`x-api-key`). The server **refuses to start** if it's missing, shorter than 32 chars, or the placeholder — an unset key must never mean "auth off".
- `DATA_KEY` — encrypts the Plaid `access_token`s at rest in `data.json` (AES-256-GCM). Stealing the file no longer means stealing the tokens.

---

## 3 · Expo app

These files are meant to drop into a fresh Expo app (so versions stay current):

```bash
# from the repo root
npx create-expo-app@latest app-tmp   # scaffolds a clean Expo project
# copy our files over the generated ones:
cp -R app/* app-tmp/ && cp app/.env.example app-tmp/.env
mv app app-orig && mv app-tmp app     # swap in the merged project

cd app
npx expo install react-native-plaid-link-sdk expo-sqlite expo-status-bar
```

Then:

1. Edit **`app/.env`** → set `EXPO_PUBLIC_API_URL` (see the networking note below) and `EXPO_PUBLIC_API_KEY` (must equal the server's `API_KEY`).
2. In **`app/app.json`**, set `android.package` to the **same** value you registered in the Plaid dashboard and put in the server's `ANDROID_PACKAGE_NAME`.
3. Make a **development build** (required — native module):

```bash
npx expo prebuild
npx expo run:android      # builds + installs a dev client on an emulator/device
# (iOS: npx expo run:ios)
```

> The Plaid SDK autolinks after `prebuild`; no extra config plugin is needed for it.
> If the Android build complains about `minSdkVersion`, add `expo-build-properties` and set Android `minSdkVersion` to 24+.

---

## 4 · Try it (Sandbox)

1. Backend running (`PLAID_ENV=sandbox`), dev build running on the emulator/device.
2. Tap **Connect a bank** → pick any sandbox institution (e.g. "First Platypus Bank").
3. Log in with the Plaid sandbox test credentials:
   - username **`user_good`**, password **`pass_good`**
   - if asked for an MFA code, use **`1234`**
4. Link closes → the app fetches balances → accounts appear tagged **Synced** with the running total on top.

---

## Networking (the usual gotcha)

`EXPO_PUBLIC_API_URL` must be reachable **from the phone/emulator**, not from your dev machine:

| Running on | Use |
|---|---|
| Android emulator | `http://10.0.2.2:8080` (alias for your computer's localhost) |
| iOS simulator | `http://localhost:8080` |
| **Physical Galaxy S25** | `http://<your-computer-LAN-IP>:8080` (e.g. `http://192.168.1.20:8080`), or a free [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (`cloudflared`) for HTTPS from anywhere |

> **Release builds & plain `http://`:** Android **debug** builds (what `npx expo run:android` makes) allow cleartext HTTP, so the LAN URL works while developing. **Release** builds block it by default. When you build a release APK, either point the app at an **https** URL (the Cloudflare Tunnel gives you free TLS — set `HOST=127.0.0.1` in `server/.env` so only the tunnel can reach the server), or whitelist just your LAN IP via `expo-build-properties` → Android `networkSecurityConfig`. Don't flip global `usesCleartextTraffic=true`.

---

## Security model

What's already enforced by the code:

- **Fail-closed auth** — every route (except `/health`) requires `x-api-key`, compared timing-safe; the server refuses to boot without a strong `API_KEY`.
- **Brute-force lockout** — 10 failed auth attempts from an IP → 15-minute lockout (429).
- **Tokens encrypted at rest** — Plaid `access_token`s are AES-256-GCM-encrypted in `data.json` (`DATA_KEY`), written atomically with file mode `600`; a corrupt store is set aside loudly, never silently overwritten.
- **Tokens never reach the phone** — the app only handles short-lived `link_token`/`public_token`; the long-lived `access_token` stays server-side.
- **No secrets in git** — `.gitignore` covers `.env*` variants, `data.json*`, DB files, and Android signing keys/credentials; only `.env.example` templates are tracked. The app refuses to run with the placeholder key.
- **No CORS** — the only client is the native app (not subject to CORS), so browsers get no permission to call this API at all.
- **No stack traces to callers** — JSON parsing happens after auth; a terminal error handler returns generic errors.

Known accepted trade-offs at personal scale (revisit before anything multi-user):

- `EXPO_PUBLIC_API_KEY` ships inside the APK — extractable by anyone who has the APK file. Fine while the app never leaves your phone; **rotate the key if you ever share the APK.**
- The API is reachable from the public internet (Tailscale Funnel) behind the one shared key plus the per-IP lockout. Acceptable while the APK never leaves the phone; replace the baked-in key with per-device tokens before it does.
- Single shared key, not per-user auth — replace before any second user exists.

Good habits: enable **secret scanning + push protection** on the GitHub repo (free for public repos), keep FileVault on, and run `npm audit` occasionally.

## Hosting: the Pi behind tailscale serve + Funnel

The API runs on the Pi (`ballast-pi`) under systemd (`server/ballast.service`).
Nothing listens on the LAN: `HOST=127.0.0.1`, and `tailscaled` is the only way in.

| Path | How | Who reaches it |
|---|---|---|
| `https://ballast-pi.tail1d7c7e.ts.net` | `tailscale serve` → `127.0.0.1:8080` | devices on the tailnet |
| same hostname | Tailscale **Funnel** on 443 → the same proxy | anyone on the internet: the phone with Tailscale off, Plaid webhooks |

Both paths share one hostname, so the APK's `EXPO_PUBLIC_API_URL` does not
change when Funnel is turned on — no rebuild needed.

Server env that goes with it (`server/.env` on the Pi):

- `HOST=127.0.0.1` — only the local proxy can reach Node.
- `TRUST_PROXY=loopback` — `req.ip` becomes the real client (from `X-Forwarded-For`), so the brute-force lockout buckets per caller instead of locking everyone out together.
- `PLAID_WEBHOOK_URL=https://ballast-pi.tail1d7c7e.ts.net` + `PLAID_WEBHOOK_SECRET` — Plaid can push freshness; the server registers the URL on each item during the next `/refresh` (the app calls it once per launch).

Turn Funnel on / check it, on the Pi:

```bash
sudo tailscale funnel --bg 8080      # needs the `funnel` nodeAttr in the tailnet policy
tailscale funnel status              # "Funnel on" vs "(tailnet only)"
```

Prove it from outside the tailnet — public DNS must hand back Tailscale's ingress
addresses (not a `100.x` address), and the request must go through them:

```bash
dig +short ballast-pi.tail1d7c7e.ts.net @1.1.1.1
curl --resolve ballast-pi.tail1d7c7e.ts.net:443:<ingress-ip> https://ballast-pi.tail1d7c7e.ts.net/health
```

Funnel is bandwidth-limited and serves only ports 443/8443/10000 — fine for this
JSON API. The hostname is tied to the tailnet name; moving to a domain you own
(Cloudflare Tunnel or a VPS) is the next hosting step, and costs one rebuild
because the URL is inlined into the APK.

## Building the phone build (release APK)

Once per machine:

```bash
cd app && npm install                  # eas-cli is a devDependency; `npx eas` and the scripts below use it
scripts/make-upload-keystore.sh        # ~/.ballast/ballast-upload.keystore + BALLAST_UPLOAD_* in ~/.gradle/gradle.properties
```

The keystore lives outside the repo on purpose (`prebuild --clean` and worktree
cleanup wipe `app/android`); back up `~/.ballast` — a lost signing key can never
be replaced. The script never prints the password.

`npx expo prebuild` generates `android/` from Expo's template, and
`app/plugins/withReleaseSigning.js` applies at prebuild time what used to be
redone by hand afterwards: `android/local.properties` (`sdk.dir` from
`ANDROID_HOME`/`ANDROID_SDK_ROOT`, else `~/Library/Android/sdk`), and, only when
an environment variable asks for it, `debuggable true` in the release build
type (`BALLAST_DEBUGGABLE_RELEASE=1`) or signing with the upload key
(`BALLAST_SIGNING=upload`). With neither set the output is exactly the
template's: debug keystore, not debuggable. SDK 57's CLI recreates `android/`
on every prebuild (`--no-clean` reuses it, and the plugin then removes an edit
whose variable is no longer set), so each build.gradle edit is present exactly
when its variable was set at the latest prebuild. `prebuild:android` sets
`EXPO_NO_GIT_STATUS=1`: the CLI's "continue with uncommitted changes?" prompt
guards hand edits in `android/`, which is generated and gitignored here, and
declining it would leave the previous `android/` in place for `npm run apk` to
build. `npm run apk` runs `:app:assembleRelease` with Android Studio's bundled
JDK as `JAVA_HOME`.

There are two kinds of build, and they must happen in this order.

**Phase A — the in-place build** (`npm run apk:debuggable`: debug keystore,
debuggable). Android only installs an APK over an app signed by the same key,
and every build so far has used the debug keystore, so this one installs in
place and keeps the phone's local data:

```bash
cd app
npm run apk:debuggable                 # BALLAST_DEBUGGABLE_RELEASE=1 prebuild, then assembleRelease
adb install -r android/app/build/outputs/apk/release/app-release.apk
```

`debuggable true` is deliberate: it lets `adb run-as io.github.s1vart.ballast`
read the SQLite file for verification (`app/scripts/plan-against-db.mjs`). A
debuggable build must never leave the phone. This is also the build that
produces the server-side backup: run it, open the app, and confirm the server
holds the phone's data before phase B.

**Phase B — the re-signed build** (`npm run apk:release`: upload keystore, not
debuggable). It cannot install over the debug-signed build; uninstalling first
wipes the phone's local data, and the app relies on restoring its backup from
the server on first launch. Do it only once phase A has produced that backup:

```bash
cd app
npm run apk:release                    # BALLAST_SIGNING=upload prebuild, then assembleRelease
adb uninstall io.github.s1vart.ballast # wipes local data — the server backup must already exist
adb install android/app/build/outputs/apk/release/app-release.apk
```

From then on every `apk:release` installs in place again (`adb install -r`),
and the debug-signed `apk:debuggable` no longer can. The in-place verification
build after the switch is both switches at once:
`BALLAST_SIGNING=upload npm run apk:debuggable` (the variable is inherited by
the whole chain).

Version rules, in `app/app.json`:

- `version` is the runtime version (`runtimeVersion.policy` is `appVersion`).
  Bump it for any native change — a new native module, an SDK upgrade, a config
  plugin or permission change — and build an APK. An OTA update published for
  `version` X only reaches builds of X.
- `android.versionCode` is bumped for every build that gets installed. The
  phone's first builds carried the default `1`; app.json now says `2`.
  `adb install -r` accepts an equal or higher code, never a lower one.

Before installing, check the APK's embedded update manifest is fresh:

```bash
unzip -p android/app/build/outputs/apk/release/app-release.apk assets/app.manifest
```

`commitTime` must be the build time. expo-updates launches whichever update has
the newest commitTime, and the Gradle task that writes this file declares no
input that changes between builds, so without `app/plugins/withFreshUpdatesManifest.js`
every APK re-ships the first build's manifest and an older over-the-air update
keeps winning — the phone ran July-16 code under three September installs
before this was caught. The bottom of the Accounts screen prints which one is
live (`BUILD · <date>` or `OTA UPDATE · <date>`).

### OTA updates

A change to JavaScript or assets alone does not need a new APK: publish it to
the `production` channel, which the installed build polls on every launch.

```bash
cd app
npx eas login                                  # once per machine; opens the browser
npm run update:production -- "what changed"    # eas update --channel production --environment production --platform android --message "..."
```

- `--environment` is required by eas-cli for SDK 55 and later, and with it
  `eas update` ignores `app/.env` (`EXPO_NO_DOTENV=1`). The bundle still inlines
  `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_API_KEY`, so the script exports
  `app/.env` into the shell first, and prints the URL it is about to inline — the
  same values the APK was built with. An EAS environment variable of the same
  name (`npx eas env:list --environment production`) would take precedence.
- An update only reaches builds whose runtime version matches: `version` in
  app.json at publish time must equal the installed build's. Native changes
  need a new `version` and an APK.
- Confirm on the phone: quit and relaunch the app twice (expo-updates downloads
  on one launch and runs it on the next). The bottom line of the Accounts
  screen reads `OTA UPDATE · <date>` when the OTA is live and `BUILD · <date>`
  when the embedded bundle is.
- The EAS server still serves a July 2026 update for runtime `0.1.0`. The
  first new publish supersedes it: the newest update on the channel wins, and
  the phone's `BUILD` line flips to `OTA UPDATE` with the new date.

## Going to production

1. In the Plaid dashboard, request **Production** access (Trial is auto-approved for most).
2. Set `PLAID_ENV=production` and use your **production secret**. Now real bank logins work. (The broadened `.gitignore` already covers `.env.production`-style variants — still, never `git add` an env file.)
3. **Hosting:** keep it on hardware you already run and put Tailscale in front of it — the phone reaches it over the tailnet, and [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) publishes a single path over public HTTPS when something external (a Plaid webhook) has to reach in. A Cloudflare Tunnel (`HOST=127.0.0.1`) does the same job. Koyeb's free instance still exists but now generally asks for a card to verify you're human, so it is **not** the no-card option this file used to claim. Behind any public URL, TLS must terminate at the edge — never port-forward raw HTTP.
4. **Harden further:** replace the single `API_KEY` with real per-user auth before anyone else uses it; consider Cloudflare Access (free) in front of the tunnel for MFA.
5. Handle **re-linking:** when a bank connection expires you'll get `ITEM_LOGIN_REQUIRED`; create a link token in *update mode* and have the user reconnect.
6. Publishing to the Play Store as a finance app that accesses bank data brings extra review — budget time for it.

---

## How this plugs into Ballast

Synced accounts are saved with `source: 'plaid'`; hand-entered ones stay `source: 'manual'` — they share one table and the **same end-of-month projection math**. `App.tsx` is a deliberately minimal demo screen proving the loop works; the next step is to drop the full Ballast UI (Home / Budgets / Goals / Accounts / Paycheck from the prototype) on top of this data layer.

## File map

```
server/
  src/index.js        Express routes: /link/token, /item/exchange, /accounts, /transactions/sync
                      + fail-fast env checks, timing-safe auth, lockout, error handling
  src/plaidClient.js  Plaid SDK config (reads env)
  src/store.js        JSON store for items — access_tokens AES-256-GCM encrypted at rest
  .env.example        secrets template (API_KEY + DATA_KEY: openssl rand -hex 32)
app/
  App.tsx             demo screen (total + accounts + Connect button)
  app.json            Expo config (android.package, versionCode, runtime version, plugins)
  eas.json            EAS profile: Android APK on the `production` update channel
  plugins/            config plugins run by prebuild: fresh embedded manifest, release signing
  scripts/            make-upload-keystore.sh (once per machine), plan-against-db.mjs
  src/plaidLink.ts    opens Plaid Link, exchanges the public_token
  src/api.ts          typed fetch helpers to the backend
  src/db.ts           expo-sqlite: accounts table (manual + plaid)
  src/config.ts       API URL + key + client user id
  src/types.ts        Account / PlaidAccount types
  src/components/     ConnectBankButton, AccountsList
```
