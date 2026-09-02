import 'dotenv/config';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { plaid } from './plaidClient.js';
import { saveItem, getItems, setCursor, removeItem, initStore } from './store.js';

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

// Behind the documented cloudflared tunnel / Koyeb deployments every request
// arrives from the proxy, so req.ip is the proxy's address unless Express is
// told to read X-Forwarded-For. Without this the brute-force lockout below
// buckets every caller together: one stranger's failed guesses lock the owner's
// phone out for 15 minutes. Enabled only when TRUST_PROXY is set, because
// trusting the header when NOT behind a proxy would let anyone spoof their way
// into a private bucket and bypass the lockout entirely.
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY);
// No CORS middleware on purpose: the only client is the native app (not subject
// to CORS), so browser origins get no permission to call this API at all.

app.get('/health', (_req, res) => res.json({ ok: true }));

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
//    The window has to reach the start of the current calendar year. A
//    contributions-mode goal sums what went IN this tax year — that is what a
//    Roth's cap is on — so a 90-day window reported only the last quarter of the
//    year's contributions. And because the window only ever moves forward, the
//    ones before it were never fetched and never would be: the shortfall was
//    permanent, not just stale.
//
//    400 days, not 365, for two reasons: on December 31 January 1 is already 364
//    days back, and monthlyDepositsInto samples the last 3 complete months, which
//    in early January reaches into the prior year. Costs no extra Plaid calls —
//    the page size is 500 and this is one item's brokerage activity.
const INVESTMENT_WINDOW_DAYS = 400;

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
  const start = new Date(end);
  start.setDate(start.getDate() - INVESTMENT_WINDOW_DAYS);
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
