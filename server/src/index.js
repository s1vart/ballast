import 'dotenv/config';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { plaid } from './plaidClient.js';
import { saveItem, getItems, setCursor, setItemMeta, markDirty, removeItem, initStore } from './store.js';

// --- Fail-fast env validation -----------------------------------------------
// This server guards real bank data. Refuse to boot half-configured — an unset
// API_KEY must never mean "auth disabled".
const REQUIRED = {
  API_KEY: (v) => !!v && v.length >= 32 && !v.startsWith('change-me'),
  DATA_KEY: (v) => !!v && /^[0-9a-f]{64}$/i.test(v),
  PLAID_CLIENT_ID: (v) => !!v && !v.startsWith('your_'),
  PLAID_SECRET: (v) => !!v && !v.startsWith('your_'),
};
for (const [name, ok] of Object.entries(REQUIRED)) {
  if (!ok(process.env[name])) {
    console.error(
      `FATAL: ${name} is missing or invalid in server/.env — see .env.example.` +
        (name === 'API_KEY' || name === 'DATA_KEY' ? '  Generate one with: openssl rand -hex 32' : '')
    );
    process.exit(1);
  }
}

const app = express();

// Behind tailscale serve / Funnel (the Pi), a cloudflared tunnel, or Koyeb, every
// request arrives from the proxy, so req.ip is the proxy's address unless Express
// is told to read X-Forwarded-For. Without this the brute-force lockout below
// buckets every caller together: one stranger's failed guesses lock the owner's
// phone out for 15 minutes. Enabled only when TRUST_PROXY is set, because
// trusting the header when NOT behind a proxy would let anyone spoof their way
// into a private bucket and bypass the lockout entirely. TRUST_PROXY=true trusts
// the first hop; any other value is handed to Express as-is (the Pi uses
// `loopback`: trust the header only from a proxy on this host).
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY);
// No CORS middleware on purpose: the only client is the native app (not subject
// to CORS), so browser origins get no permission to call this API at all.

app.get('/health', (_req, res) => res.json({ ok: true }));

// --- Plaid webhook receiver --------------------------------------------------
// Registered BEFORE the auth guard, because Plaid cannot send our x-api-key.
// It is therefore the only route reachable without the key, so it is kept as
// small as it can be: it records a timestamp and returns 200. It reads nothing
// out of the store, returns nothing about it, and triggers no Plaid calls — a
// caller who guesses the URL gets a flag set, not data and not spend.
//
// Auth is an unguessable secret in the path, compared in constant time. Without
// PLAID_WEBHOOK_SECRET the route is never registered at all, so a half-configured
// deploy has no open endpoint rather than an unauthenticated one.

// Webhook types that mean "there is new data behind this item". HOLDINGS and
// INVESTMENTS_TRANSACTIONS are the ones a brokerage fires; ITEM carries errors
// and expiry, which also want a re-check.
const RESYNC_WEBHOOKS = new Set(['TRANSACTIONS', 'INVESTMENTS_TRANSACTIONS', 'HOLDINGS', 'ITEM']);
const WEBHOOK_SECRET = process.env.PLAID_WEBHOOK_SECRET;
// PLAID_WEBHOOK_URL is the public ORIGIN of this server; the secret path is
// appended here so the secret lives in exactly one env var and can be rotated
// without touching anything else.
const WEBHOOK_URL = process.env.PLAID_WEBHOOK_URL && WEBHOOK_SECRET
  ? `${process.env.PLAID_WEBHOOK_URL.replace(/\/+$/, '')}/plaid/webhook/${WEBHOOK_SECRET}`
  : null;
if (WEBHOOK_SECRET && WEBHOOK_SECRET.length >= 32) {
  app.post('/plaid/webhook/:secret', express.json({ limit: '100kb' }), async (req, res) => {
    const given = Buffer.from(req.params.secret ?? '');
    const expected = Buffer.from(WEBHOOK_SECRET);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return res.sendStatus(404); // 404, not 401 — don't confirm the path shape
    }
    // Always 200, whatever the payload said. Plaid retries on non-2xx, and an
    // unknown item_id is not a failure worth being retried at.
    res.sendStatus(200);
    const { webhook_type: type, item_id: itemId } = req.body ?? {};
    if (!itemId || !RESYNC_WEBHOOKS.has(type)) return;
    if (await markDirty(itemId)) console.log(`webhook: ${type} for item ${itemId} — marked dirty`);
  });
  console.log('Plaid webhook receiver mounted at /plaid/webhook/<secret>');
} else if (process.env.PLAID_WEBHOOK_URL) {
  console.warn('PLAID_WEBHOOK_URL is set but PLAID_WEBHOOK_SECRET is missing or under 32 chars — webhooks are NOT being received.');
}

// --- Auth guard with brute-force lockout -------------------------------------
// Every request (except /health) must present the shared API key. Repeated
// failures from an IP get locked out — keys shouldn't be guessable on the LAN.
const FAIL_LIMIT = 10;
const LOCKOUT_MS = 15 * 60 * 1000;
const failures = new Map(); // ip -> { count, lockedUntil }

app.use((req, res, next) => {
  if (req.path === '/health') return next();

  const ip = req.ip;
  const rec = failures.get(ip);
  if (rec && rec.lockedUntil > Date.now()) {
    return res.status(429).json({ error: 'too many failed attempts — try later' });
  }

  const given = Buffer.from(req.get('x-api-key') ?? '');
  const expected = Buffer.from(process.env.API_KEY);
  const ok = given.length === expected.length && timingSafeEqual(given, expected);

  if (!ok) {
    const count = (rec?.count ?? 0) + 1;
    failures.set(ip, {
      count,
      lockedUntil: count >= FAIL_LIMIT ? Date.now() + LOCKOUT_MS : 0,
    });
    console.warn(`auth failure from ${ip} (attempt ${count})`);
    return res.status(401).json({ error: 'unauthorized' });
  }

  failures.delete(ip);
  next();
});

// Body parsing AFTER auth: unauthenticated callers never reach the JSON parser.
app.use(express.json({ limit: '100kb' }));

// 1) Create a short-lived link_token the mobile app uses to open Plaid Link.
//    You must fetch a fresh one every time you open Link.
app.post('/link/token', async (req, res) => {
  try {
    const userId = req.body?.userId || 'ballast-user';
    const resp = await plaid.linkTokenCreate({
      user: { client_user_id: userId },
      client_name: 'Ballast',
      products: ['transactions'], // grants accounts + balances too
      // Brokerages report activity through the separate `investments` product;
      // `transactions` covers depository/credit/loan only, which is why a direct
      // deposit into a brokerage shows a balance change but no transaction.
      // "optional" so banks without investments still link cleanly.
      optional_products: ['investments'],
      country_codes: ['US'],
      language: 'en',
      // Required when Link runs on Android. Must match app/app.json android.package
      // AND the Plaid dashboard "Allowed Android package names". Omitted if unset.
      android_package_name: process.env.ANDROID_PACKAGE_NAME || undefined,
      // Where Plaid tells us new data has landed. Without it the app can only
      // find out by polling, and polling a cache it cannot invalidate is why a
      // brokerage buy could sit unseen for a day.
      webhook: WEBHOOK_URL || undefined,
    });
    res.json({ link_token: resp.data.link_token });
  } catch (e) {
    fail(res, e);
  }
});

// 1b) Update-mode link_token: re-auth an EXISTING item in place. Passing an
//     access_token (and no `products`) tells Plaid this is a repair, not a new
//     connection — the item_id, account_ids, transaction_ids and cursor all
//     survive, so nothing re-processes and no manual categorization is lost.
//     It also doesn't consume another item against the Trial cap.
//
//     `accountSelection` reopens the bank's own account-picker — the fix for
//     NO_ACCOUNTS, where the connection is authorized but shares no accounts.
app.post('/link/token/update', async (req, res) => {
  try {
    const { item_id, accountSelection } = req.body ?? {};
    if (!item_id) return res.status(400).json({ error: 'item_id required' });

    const item = getItems().find((it) => it.item_id === item_id);
    if (!item) return res.status(404).json({ error: 'unknown item_id' });

    const resp = await plaid.linkTokenCreate({
      user: { client_user_id: req.body?.userId || 'ballast-user' },
      client_name: 'Ballast',
      country_codes: ['US'],
      language: 'en',
      access_token: item.access_token, // update mode — never leaves the server
      android_package_name: process.env.ANDROID_PACKAGE_NAME || undefined,
      ...(accountSelection ? { update: { account_selection_enabled: true } } : {}),
    });
    res.json({ link_token: resp.data.link_token });
  } catch (e) {
    fail(res, e);
  }
});

// 2) Exchange the public_token from Link for a long-lived access_token.
//    The access_token is stored server-side ONLY (encrypted at rest) and never
//    sent to the phone.
app.post('/item/exchange', async (req, res) => {
  try {
    const { public_token } = req.body;
    if (!public_token) return res.status(400).json({ error: 'public_token required' });

    const ex = await plaid.itemPublicTokenExchange({ public_token });
    const access_token = ex.data.access_token;
    const item_id = ex.data.item_id;

    // Resolve the institution id (stable) + friendly name (display).
    let institution = null;
    let institution_id = null;
    try {
      const item = await plaid.itemGet({ access_token });
      institution_id = item.data.item.institution_id || null;
      if (institution_id) {
        const i = await plaid.institutionsGetById({
          institution_id,
          country_codes: ['US'],
        });
        institution = i.data.institution.name;
      }
    } catch { /* institution lookup is best-effort */ }

    // Re-auth of an already-linked institution: replace the old item instead of
    // duplicating its accounts. Free the old one on Plaid too (Trial 10-item cap).
    // Match on institution_id — the display name can drift between Link sessions
    // ("Capital One" vs "Capital One 360"), and a missed match both duplicates
    // the accounts AND burns an item slot. Fall back to the name only for legacy
    // items saved before institution_id was stored.
    const sameInstitution = (it) =>
      institution_id && it.institution_id
        ? it.institution_id === institution_id
        : !!institution && it.institution === institution;

    for (const it of getItems()) {
      if (it.item_id !== item_id && sameInstitution(it)) {
        try { await plaid.itemRemove({ access_token: it.access_token }); } catch { /* already gone at Plaid */ }
        await removeItem(it.item_id);
      }
    }

    await saveItem({ item_id, access_token, institution, institution_id, cursor: null });
    res.json({ item_id, institution });
  } catch (e) {
    fail(res, e);
  }
});

// 3) Current balances across every linked item -> the app saves these as
//    synced accounts (source: 'plaid') alongside manual ones.
// One broken item must not blank out every other bank. Each item is fetched
// independently; failures come back as `errors` alongside whatever succeeded,
// and `okItems` tells the app which items it may safely reconcile against.
app.get('/accounts', async (_req, res) => {
  const accounts = [];
  const errors = [];
  const okItems = [];
  const items = [];
  for (const item of getItems()) {
    // Freshness per institution. accountsGet happily serves cached balances
    // when a bank's background refresh is failing, so "no error" does NOT mean
    // "current" — an OAuth institution can go days without updating while
    // reporting nothing wrong. itemGet is unmetered, so this is cheap.
    try {
      const st = (await plaid.itemGet({ access_token: item.access_token })).data.status ?? {};
      items.push({
        item_id: item.item_id,
        institution: item.institution ?? null,
        lastUpdate: st.transactions?.last_successful_update ?? null,
        lastFailed: st.transactions?.last_failed_update ?? null,
      });
    } catch {
      items.push({ item_id: item.item_id, institution: item.institution ?? null, lastUpdate: null, lastFailed: null });
    }

    try {
      // accountsGet returns balances too and is bundled with Transactions —
      // avoids the metered per-call Balance product ($0.10/call).
      const acc = await plaid.accountsGet({ access_token: item.access_token });
      for (const a of acc.data.accounts) {
        accounts.push({
          id: a.account_id,
          item_id: item.item_id,
          name: a.name,
          mask: a.mask,
          type: a.type,
          subtype: a.subtype,
          balance: a.balances.current,
          available: a.balances.available,
          institution: item.institution,
          source: 'plaid',
        });
      }
      okItems.push(item.item_id);
    } catch (e) {
      errors.push(itemError(item, e));
    }
  }
  res.json({ accounts, errors, okItems, items });
});

// 4) Incremental transaction sync (cursor-based). Returns only what changed
//    since the last call, per item. Persist the cursor so next time is cheap.
// Trim Plaid's large transaction object down to what the app stores.
function trimTxn(t) {
  const pfc = t.personal_finance_category || {};
  return {
    id: t.transaction_id,
    account_id: t.account_id,
    name: t.name,
    merchant: t.merchant_name || t.name,
    amount: t.amount,                 // Plaid sign: + = money OUT (spend), - = money in
    date: t.date,
    pending: !!t.pending,
    pending_transaction_id: t.pending_transaction_id || null,
    pfc: pfc.primary || null,         // e.g. FOOD_AND_DRINK, TRANSPORTATION
    pfc_detailed: pfc.detailed || null,
  };
}

// Cursors advance ONLY on an explicit commit from the client.
//
// Previously the cursor was persisted the moment a delta was fetched. Plaid
// never resends a consumed delta, so any delta the app then failed to store —
// a crash, a dropped connection, a DB error — was lost permanently. That is not
// hypothetical: a SQLite transaction bug silently discarded several, and the
// casualty was a pending Amazon authorisation whose removal never arrived,
// leaving a phantom charge pinned in the app for eighteen days.
//
// Now the response carries `cursors`, the client stores the data first, then
// POSTs them back to /transactions/commit. A delta that fails to store is
// simply re-delivered next time. Re-delivery is safe because every write is an
// idempotent upsert keyed by transaction id.
app.get('/transactions/sync', async (_req, res) => {
  const added = [], modified = [], removed = [], errors = [];
  const cursors = {};
  for (const item of getItems()) {
    // Per-item isolation, same reasoning as /accounts: a dead item must not stop
    // the healthy ones from syncing.
    try {
      let cursor = item.cursor || undefined;
      let hasMore = true;
      while (hasMore) {
        const r = await plaid.transactionsSync({ access_token: item.access_token, cursor });
        added.push(...r.data.added.map(trimTxn));
        modified.push(...r.data.modified.map(trimTxn));
        removed.push(...r.data.removed.map((x) => x.transaction_id));
        cursor = r.data.next_cursor;
        hasMore = r.data.has_more;
      }
      if (cursor) cursors[item.item_id] = cursor;
    } catch (e) {
      errors.push(itemError(item, e));
    }
  }
  res.json({ added, modified, removed, errors, cursors });
});

// Client confirms it has durably stored the delta; only now is it safe to
// forget it. Unknown item_ids are ignored rather than erroring — an item
// removed between sync and commit is not a failure.
app.post('/transactions/commit', async (req, res) => {
  const cursors = req.body?.cursors;
  if (!cursors || typeof cursors !== 'object') return res.status(400).json({ error: 'cursors required' });
  const known = new Set(getItems().map((i) => i.item_id));
  let committed = 0;
  for (const [itemId, cursor] of Object.entries(cursors)) {
    if (!known.has(itemId) || typeof cursor !== 'string') continue;
    await setCursor(itemId, cursor);
    committed++;
  }
  res.json({ committed });
});

// 5) Brokerage activity. Separate product, separate endpoint, and date-ranged
//    rather than cursor-based — so it re-fetches a rolling window each time.
//    Ids are stable, so re-applying the same window is idempotent upstream.
//
//    Shaped into the same record as /transactions/sync so the app stores both
//    through one path. Cash in/out is reported as a transfer: it's real movement
//    worth seeing in the feed, but it is not discretionary spending and must
//    never land in a budget envelope.
//    The start date is DERIVED from what reads this, not a rolling day count. A
//    90-day window reported only the last quarter of the year's contributions to
//    a contributions-mode goal, and because a rolling window only ever moves
//    forward, the rows before it were never fetched and never would be — the
//    shortfall was permanent, not stale. A $100 January deposit went missing that
//    way for eight months.
//
//    A fixed day count fixes today's symptom and leaves the trap: nothing ties
//    the number to the requirement, so if the goal logic changes the coverage
//    silently stops matching and it fails the same quiet way. So take whichever
//    is earlier of the two things that actually consume this:
//      - January 1 of the current year — goalCurrent sums the calendar year;
//      - four months back — monthlyDepositsInto samples 3 COMPLETE months, plus
//        the partial current one, which in early January crosses into last year.
//
//    Known gap, not addressed here: an IRA contribution for tax year Y can be
//    made until April 15 of Y+1, and goalCurrent buckets purely by calendar date,
//    so a March deposit earmarked for the prior year lands in the wrong bucket.
function investmentWindowStart(end) {
  const jan1 = new Date(Date.UTC(end.getUTCFullYear(), 0, 1));
  const sample = new Date(end);
  sample.setUTCMonth(sample.getUTCMonth() - 4);
  return jan1 < sample ? jan1 : sample;
}

function trimInvestmentTxn(t) {
  // Plaid signs investment amounts like transactions: positive = cash debited,
  // negative = cash credited. Direction decides the category for EVERY type —
  // an incoming ACH deposit is reported by Robinhood as a transfer, not a
  // "cash" type, and hardcoding TRANSFER_OUT for non-cash types labelled it an
  // outgoing move. The app then treated a real payroll deposit as an internal
  // transfer and dropped it from take-home entirely.
  const pfc = t.amount < 0 ? 'TRANSFER_IN' : 'TRANSFER_OUT';
  return {
    id: t.investment_transaction_id,
    account_id: t.account_id,
    name: t.name,
    merchant: t.name,
    amount: t.amount,
    date: t.date,
    pending: false,
    pending_transaction_id: null,
    pfc,
    pfc_detailed: [t.type, t.subtype].filter(Boolean).join('_').toUpperCase() || null,
  };
}

app.get('/investments/transactions', async (_req, res) => {
  const end = new Date();
  const start = investmentWindowStart(end);
  const ymd = (d) => d.toISOString().slice(0, 10);

  const added = [], errors = [];
  for (const item of getItems()) {
    try {
      // Skip items with no investment accounts. Asking a depository-only bank
      // for brokerage activity is a guaranteed failure, and hammering an
      // already-degraded institution with pointless calls helps nobody.
      const accts = (await plaid.accountsGet({ access_token: item.access_token })).data.accounts;
      if (!accts.some((a) => a.type === 'investment' || a.type === 'brokerage')) continue;

      let offset = 0, total = Infinity;
      while (offset < total) {
        const r = await plaid.investmentsTransactionsGet({
          access_token: item.access_token,
          start_date: ymd(start),
          end_date: ymd(end),
          options: { count: 500, offset },
        });
        total = r.data.total_investment_transactions;
        const batch = r.data.investment_transactions;
        added.push(...batch.map(trimInvestmentTxn));
        if (batch.length === 0) break; // defensive: never spin on an empty page
        offset += batch.length;
      }
    } catch (e) {
      const code = e?.response?.data?.error_code;
      // All expected, none actionable:
      //   NO_INVESTMENT_ACCOUNTS / PRODUCTS_NOT_SUPPORTED / INVALID_PRODUCT
      //     — a card or checking-only bank, which will never have brokerage data.
      //   PRODUCT_NOT_READY — still initializing right after a link.
      //
      // ADDITIONAL_CONSENT_REQUIRED is NOT in that list any more. It was, on the
      // grounds that it fires for every non-brokerage bank — but the accountsGet
      // check above now skips those before we ever ask, so reaching here means
      // the item really does hold a brokerage account and really is missing
      // consent for `investments`. That is the one failure here only the user
      // can clear, by re-linking, and swallowing it is why a Roth could sit for
      // months with a correct balance and not one transaction behind it.
      if (
        code === 'NO_INVESTMENT_ACCOUNTS' || code === 'PRODUCTS_NOT_SUPPORTED' ||
        code === 'INVALID_PRODUCT' || code === 'PRODUCT_NOT_READY'
      ) continue;
      errors.push(itemError(item, e));
    }
  }
  res.json({ added, modified: [], removed: [], errors });
});

// 6) Force a live pull from the institutions.
//
// Everything else in this server reads Plaid's CACHE. accountsGet, /transactions/sync
// and the investments window all return whatever Plaid last pulled on its own
// background schedule, which is why hitting Sync could not produce newer numbers
// than app launch did — both were reading the same stale copy, and neither had
// any way to invalidate it.
//
// Two of these three calls are asynchronous on Plaid's side: transactionsRefresh
// and investmentsRefresh return immediately and fire a webhook when the new data
// has actually landed, so the fresh rows arrive on a LATER sync, not this one.
// accountsBalanceGet is synchronous, so balances are current the moment it
// returns — which is what makes the balance on screen right after launch real.
//
// Metered, so it is throttled per item and skipped entirely when a webhook has
// already told us there is new data waiting.
const FORCE_REFRESH_THROTTLE_MS = 6 * 60 * 60 * 1000;

app.post('/refresh', async (req, res) => {
  const now = Date.now();
  const force = req.body?.force === true; // the user pulling to refresh, deliberately
  const refreshed = [], skipped = [], errors = [];

  for (const item of getItems()) {
    const id = item.item_id;
    // A webhook already told us this item has new data, free. Spending a metered
    // call to ask again buys nothing — clear the flag and let the sync read it.
    if (item.dirtyAt) {
      await setItemMeta(id, { dirtyAt: null });
      skipped.push({ item_id: id, institution: item.institution ?? null, reason: 'webhook' });
      continue;
    }
    const age = item.forcedAt ? now - item.forcedAt : Infinity;
    if (!force && age < FORCE_REFRESH_THROTTLE_MS) {
      skipped.push({ item_id: id, institution: item.institution ?? null, reason: 'throttled' });
      continue;
    }

    try {
      // Items linked before webhooks existed have no webhook registered, and
      // re-linking to get one would throw away their cursor. Update in place.
      if (WEBHOOK_URL && item.webhookUrl !== WEBHOOK_URL) {
        await plaid.itemWebhookUpdate({ access_token: item.access_token, webhook: WEBHOOK_URL });
        await setItemMeta(id, { webhookUrl: WEBHOOK_URL });
      }
      const accts = (await plaid.accountsBalanceGet({ access_token: item.access_token })).data.accounts;
      await plaid.transactionsRefresh({ access_token: item.access_token });
      // Only ask a brokerage for a brokerage refresh; anything else is a
      // guaranteed PRODUCTS_NOT_SUPPORTED.
      if (accts.some((a) => a.type === 'investment' || a.type === 'brokerage')) {
        await plaid.investmentsRefresh({ access_token: item.access_token });
      }
      await setItemMeta(id, { forcedAt: now });
      refreshed.push({ item_id: id, institution: item.institution ?? null });
    } catch (e) {
      const code = e?.response?.data?.error_code;
      // Already refreshing, or refreshed so recently Plaid won't do it again.
      // Both mean "the data is as current as it can be", not a failure.
      if (code === 'PRODUCT_NOT_READY' || code === 'RATE_LIMIT' || code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') {
        skipped.push({ item_id: id, institution: item.institution ?? null, reason: code });
        continue;
      }
      errors.push(itemError(item, e));
    }
  }
  res.json({ refreshed, skipped, errors });
});

// Plaid error codes that only the user can clear, by re-running Link for that
// institution. Anything else (institution down, rate limit, Plaid 5xx) is
// transient and resolves on its own, so the app shouldn't nag about it.
const NEEDS_RELINK = new Set([
  'ITEM_LOGIN_REQUIRED',
  'PENDING_EXPIRATION',
  'PENDING_DISCONNECT',
  'ITEM_NOT_FOUND',
  'INVALID_ACCESS_TOKEN',
  'ACCESS_NOT_GRANTED',
  'NO_ACCOUNTS',
  'ITEM_NOT_SUPPORTED',
  'INSTITUTION_NO_LONGER_SUPPORTED',
  // Consent for a product the item was linked before we asked for — re-running
  // Link is the only thing that grants it.
  'ADDITIONAL_CONSENT_REQUIRED',
]);

/** Shape one item's failure for the app. Never includes the access_token. */
function itemError(item, e) {
  const d = e?.response?.data;
  const code = d?.error_code || 'UNKNOWN';
  console.error(`item ${item.item_id} (${item.institution ?? '?'}) failed:`, code, d?.error_message || e.message);
  return {
    item_id: item.item_id,
    institution: item.institution ?? null,
    code,
    message: d?.error_message || e.message,
    needsRelink: NEEDS_RELINK.has(code),
  };
}

// Plaid returns rich error bodies — surface the useful bits (to the
// authenticated caller only; every route above sits behind the guard).
function fail(res, e) {
  const data = e?.response?.data;
  console.error('Plaid error:', data || e.message);
  res.status(500).json({ error: data?.error_message || e.message, code: data?.error_code });
}

// Terminal error handler — no stack traces to callers, ever.
app.use((err, _req, res, _next) => {
  console.error('request error:', err.message);
  res.status(err.status || 500).json({ error: 'request failed' });
});

await initStore(); // hydrate the token store (file or Upstash) before serving

const port = process.env.PORT || 8080;
// 0.0.0.0 (default) = reachable from the LAN, which the phone workflow needs.
// Behind a tunnel (cloudflared)? Set HOST=127.0.0.1 so ONLY the tunnel can reach it.
const host = process.env.HOST || '0.0.0.0';
app.listen(port, host, () =>
  console.log(
    `Ballast server → http://${host}:${port}  ` +
      `(${host === '0.0.0.0' ? 'ALL interfaces — LAN-reachable' : 'bound to ' + host})  ` +
      `PLAID_ENV=${process.env.PLAID_ENV || 'sandbox'}`
  )
);
