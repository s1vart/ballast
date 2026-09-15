# Deploying the Ballast API to Koyeb (always-on)

Goal: run the backend in the cloud so the phone reaches it without your Mac +
`adb reverse`.

> **This file used to say "free, no credit card". That is no longer true.** Koyeb
> still has a free instance type, but signup now generally asks for a card to
> verify you are human — a $29 pre-authorization that is immediately voided.
>
> **You probably don't need this.** The phone reaches the server over Tailscale
> already, which is the whole reason `syncAll` is best-effort. Cloud hosting only
> buys you uptime when the machine running the server is off.
>
> If something on the public internet has to reach in — the Plaid webhook is the
> only such case — publish just that one path with **Tailscale Funnel** instead of
> moving the whole server to a host that wants a card. See "Plaid webhooks"
> below.

Koyeb's filesystem is **ephemeral** (wiped on every redeploy), so we keep the
encrypted token store in a free **Upstash Redis** database instead of `data.json`.
Both are free and card-free.

---

## 1. Upstash Redis (durable token store) — ~2 min

1. Sign up at <https://console.upstash.com> (GitHub login works; no card).
2. **Create Database** → any name → Region close to your Koyeb region → Free tier.
3. Open the DB → **REST API** section → copy **`UPSTASH_REDIS_REST_URL`** and
   **`UPSTASH_REDIS_REST_TOKEN`**. You'll paste these into Koyeb below.

## 2. Koyeb (the server) — ~5 min

1. Sign up at <https://www.koyeb.com> (GitHub login; no card for the free instance).
2. **Create Web Service** → **GitHub** → pick the `s1vart/ballast` repo.
3. Build settings:
   - **Work directory / monorepo path:** `server`
   - **Builder:** Dockerfile (the repo has `server/Dockerfile`). Buildpack also
     works if you'd rather — it auto-detects Node and runs `npm start`.
4. **Instance:** Free ("Nano" / Hobby).
5. **Port:** `8080` (the app also honors Koyeb's injected `$PORT` automatically).
6. **Health check:** HTTP path `/health`.
7. **Environment variables** — copy the values from your local `server/.env`.
   Mark the starred ones as **Secret** type in Koyeb:
   | Variable | Value |
   |---|---|
   | `PLAID_CLIENT_ID` | (same as local) |
   | `PLAID_SECRET` ★ | your **production** secret |
   | `PLAID_ENV` | `production` |
   | `ANDROID_PACKAGE_NAME` | `io.github.s1vart.ballast` |
   | `API_KEY` ★ | **same** as local (the app already ships this key) |
   | `DATA_KEY` ★ | **same** as local (so existing encrypted tokens stay readable) |
   | `UPSTASH_REDIS_REST_URL` | from step 1 |
   | `UPSTASH_REDIS_REST_TOKEN` ★ | from step 1 |

   Do **not** set `PORT` or `HOST` — Koyeb provides the port and `0.0.0.0` is correct.
8. **Deploy.** When healthy, Koyeb shows a public URL like
   `https://ballast-xxxx.koyeb.app`. Hit `https://<that>/health` in a browser —
   you should get `ok`.

## 3. Point the app at it (next phase)

Set `EXPO_PUBLIC_API_URL=https://<your>.koyeb.app` and build a standalone release
so the app runs without Metro. (Handled in the app-side untethering step.)

---

## Notes

- **Keep `API_KEY` and `DATA_KEY` identical to local.** The app already embeds the
  API key, and the same `DATA_KEY` keeps your existing encrypted tokens readable.
- **Banks:** with a fresh Upstash you'll **relink once** in the app (Connect a bank).
  To skip that, your existing encrypted tokens can be migrated into Upstash — ask
  and I'll give you a one-liner (they're valid from any server, being Plaid
  production tokens, as long as `DATA_KEY` matches).
- **Security:** Upstash only ever stores the *encrypted* blob; `DATA_KEY` lives only
  in Koyeb's env, so the KV provider can't read your bank tokens.
- Redeploys are safe now — tokens live in Upstash, not on Koyeb's disk.

---

## Plaid webhooks without a cloud host

`PLAID_WEBHOOK_URL` needs a public HTTPS origin. Funnel gives you one, free, on
the machine already running the server, with a stable `*.ts.net` hostname:

```
tailscale funnel --bg 8080
```

That publishes the whole API. It is still behind `API_KEY` and the brute-force
lockout, but the smaller move is to publish only the webhook path — Funnel
supports `--set-path`, e.g. `tailscale funnel --bg --set-path=/plaid 8080`.
**Verify how your Tailscale version rewrites the prefix before relying on it:**
if `--set-path` strips `/plaid` before proxying, the public URL and the route the
server actually serves no longer line up, and Plaid's deliveries 404 silently.
Send a test webhook from the Plaid dashboard and confirm the server logs
`webhook: ... marked dirty` before trusting it.

Funnel requires MagicDNS and HTTPS certificates enabled for the tailnet, and the
`funnel` node attribute granted in the tailnet policy file.

This is the Pi's configuration — whole API published, `HOST=127.0.0.1`,
`TRUST_PROXY=loopback`, `PLAID_WEBHOOK_URL` set to the Funnel origin. See the
README section "Hosting: the Pi behind tailscale serve + Funnel".

---

## Keeping it up on the Pi

`server/ballast.service` is a systemd unit for the Pi that already hosts this.
It restarts on crash, starts at boot, and waits for `tailscaled` so the phone
never resolves the host and then gets a connection refused.

```
sudo cp server/ballast.service /etc/systemd/system/ballast.service
sudo systemctl daemon-reload
sudo systemctl enable --now ballast
journalctl -u ballast -f
```

After a `git pull`, `sudo systemctl restart ballast` picks up the new code.

**The phone reaches this by MagicDNS name, so DNS is part of the deployment.**
If `ballast-pi.<tailnet>.ts.net` stops resolving — which is what happens when a
device is pointed at a public DNS resolver that knows nothing about `.ts.net` —
every sync fails before it sends a byte and the app silently shows its local
copy. Set the ad-blocking resolver as Tailscale's **global nameserver** with
**Override DNS servers** enabled, rather than in the OS network settings, so
MagicDNS keeps answering for `.ts.net` and everything else is still filtered.
