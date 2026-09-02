import * as SQLite from 'expo-sqlite';
import { isRetirement } from './types';
import type { Account, PlaidAccount } from './types';
import type { PaycheckConfig, Recurring } from './logic/finance';
import type { Filing } from './logic/tax';
import { categoryPalette } from './theme';
import { suggestEnvelope, isSpendPfc, isTransfer as isTransferPfc, STANDARD_ENVELOPES } from './logic/categorize';
import { looksLikeTransfer, findSelfTransferPairs } from './logic/transfers';
import { normName, sameMerchant } from './logic/merchants';
import { resolveGoalAccountId } from './logic/goals';
import type { BudgetPeriod } from './logic/budgetPeriod';

// Local, on-device store. Manual and Plaid-synced accounts live in one table,
// distinguished by `source`, so the rest of the app treats them identically.
// All tables use CREATE IF NOT EXISTS + seed-if-empty, so upgrading the app
// never touches existing data (e.g. the linked Plaid accounts).
// Cache the init PROMISE (not the resolved handle) so concurrent first-callers
// — e.g. the ~10 parallel reads in DataContext.refresh() — all await ONE
// open+seed instead of each racing to seed (which collided on income.id).
let _dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

// SQLite gives us ONE connection, and SQLite has no nested transactions. Two
// overlapping withTransactionAsync calls therefore corrupt each other's state —
// the second BEGIN is a no-op and the first COMMIT ends both, so the loser
// fails with "cannot rollback - no transaction is active" and its whole write
// is dropped. That is easy to hit here: syncAll is triggered from three
// independent places (first mount, app-foreground, and the 90s poll), so two
// syncs racing is normal, not exceptional.
//
// Every transactional write goes through this queue, which serializes them into
// a single chain. Reads are untouched.
let _writeChain: Promise<unknown> = Promise.resolve();
let _inWrite = 0;

/** SQLite contention that is worth one more attempt rather than losing the write. */
const isTransient = (e: unknown): boolean =>
  /database is locked|cannot start a transaction within a transaction|cannot rollback - no transaction is active/i
    .test(String(e));

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Serializes every transactional write into one chain, and retries the handful
 * of SQLite errors that mean "someone else was mid-write" rather than "this
 * write is wrong".
 *
 * The retry exists because a dropped write here is not recoverable by anything
 * downstream: a failed applyTxnSync used to lose a Plaid delta permanently (a
 * pending charge sat in the UI for eighteen days because its removal was in one
 * of them). The overlap probe stays in permanently — it is silent unless
 * serialization is actually violated, and this class of bug has now bitten
 * three times and is timing-dependent enough that it may not reproduce on
 * demand. Better to have the evidence waiting the next time it happens.
 */
function serializeWrite<T>(fn: () => Promise<T>, label = '?'): Promise<T> {
  const run = async (): Promise<T> => {
    if (_inWrite !== 0) console.log('[ballast tx] OVERLAP entering', label, 'depth=', _inWrite);
    _inWrite++;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (e) {
          if (attempt >= 2 || !isTransient(e)) {
            console.log('[ballast tx] FAILED', label, 'attempt', attempt, String(e).slice(0, 160));
            throw e;
          }
          console.log('[ballast tx] retrying', label, 'after', String(e).slice(0, 80));
          await delay(60 * (attempt + 1));
        }
      }
    } finally {
      _inWrite--;
    }
  };
  // .then(run, run) so one failed write can't wedge the queue for everyone after.
  const next = _writeChain.then(run, run);
  _writeChain = next.catch(() => undefined);
  return next;
}

export interface Category {
  id: string;
  name: string;
  monthlyLimit: number;
  sort: number;
  color: string | null; // user-picked; falls back to an auto color when null
}

export interface Txn {
  id: string;
  categoryId: string;
  amount: number;
  note: string | null;
  date: string; // ISO yyyy-mm-dd
}

export interface Goal {
  id: string;
  name: string;
  target: number;
  current: number;          // manual fallback; overridden by the linked account balance
  monthly: number;          // manual fallback; overridden by the detected recurring transfer
  color: string;
  kind: 'goal' | 'retirement';
  accountId: string | null;       // when set, progress tracks this account's live balance
  contributionKey: string | null; // when set, monthly = the detected recurring transfer's amount
  targetDate: string | null;      // when set (YYYY-MM-01), monthly = amount needed to hit target by then
  trackMode: 'balance' | 'contributions'; // what "saved so far" means for this goal
}

/** The user's real setup, captured in onboarding. Drives income + tax estimates. */
export interface Profile {
  filingStatus: Filing;
  state: string;                    // 2-letter or 'none'
  stateRatePct: number;             // approximate flat state income-tax rate
  hasW2: boolean;
  w2MonthlyGross: number;           // gross monthly W2 pay before tax
  w2StartMonth: number;             // 1–12: month the W2 income started this year
  has1099: boolean;
  income1099YTD: number;            // 1099 income received so far this year
  income1099MonthlyOngoing: number; // ongoing monthly 1099 going forward (0 if none)
  taxSetAside: number;              // amount already reserved for taxes
  payCadence: 'quarterly' | 'at_filing';
  taxOverride: number | null;       // if set, use as the annual 1099 tax instead of the estimate
}

export type IncomeKind = 'bonus' | '1099' | 'other';

export interface Income {
  id: string;
  kind: IncomeKind;
  label: string;
  amount: number;
  date: string; // ISO yyyy-mm-dd
}

export function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!_dbPromise) _dbPromise = openAndInit();
  return _dbPromise;
}

async function openAndInit(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync('ballast.db');

  // Concurrency settings, before any other statement.
  //
  // withExclusiveTransactionAsync runs on its own connection and takes an
  // EXCLUSIVE lock. Reads elsewhere (the parallel batch in refresh) are not
  // serialized against it, and with SQLite's default zero busy-timeout they
  // fail INSTANTLY with "database is locked" rather than waiting a moment.
  // That produced sporadic skipped syncs that never reproduced on demand.
  //
  //   WAL          — readers no longer block on a writer at all.
  //   busy_timeout — anything still contended waits up to 5s instead of throwing.
  await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');

  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS accounts (
      id          TEXT PRIMARY KEY NOT NULL,
      name        TEXT NOT NULL,
      type        TEXT,
      subtype     TEXT,
      mask        TEXT,
      balance     REAL,
      institution TEXT,
      itemId      TEXT,
      source      TEXT NOT NULL DEFAULT 'manual',
      nickname    TEXT,
      color       TEXT,
      sortOrder   INTEGER,
      hidden      INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS categories (
      id           TEXT PRIMARY KEY NOT NULL,
      name         TEXT NOT NULL,
      monthlyLimit REAL NOT NULL,
      sort         INTEGER NOT NULL DEFAULT 0,
      color        TEXT
    );
    CREATE TABLE IF NOT EXISTS txns (
      id         TEXT PRIMARY KEY NOT NULL,
      categoryId TEXT NOT NULL,
      amount     REAL NOT NULL,
      note       TEXT,
      date       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recurring (
      id         TEXT PRIMARY KEY NOT NULL,
      name       TEXT NOT NULL,
      category   TEXT NOT NULL,
      amount     REAL NOT NULL,
      dayOfMonth INTEGER NOT NULL,
      cadence    TEXT NOT NULL DEFAULT 'monthly',
      month      INTEGER,
      kind       TEXT NOT NULL DEFAULT 'bill',
      -- Normalized merchant this entry tracks. When set, amount/dayOfMonth come
      -- live from the transaction feed instead of the values stored here, so a
      -- price change surfaces on its own. Mirrors goals.contributionKey.
      sourceKey  TEXT
    );
    CREATE TABLE IF NOT EXISTS goals (
      id      TEXT PRIMARY KEY NOT NULL,
      name    TEXT NOT NULL,
      target  REAL NOT NULL,
      current REAL NOT NULL,
      monthly REAL NOT NULL,
      color   TEXT NOT NULL,
      kind    TEXT NOT NULL DEFAULT 'goal',
      accountId       TEXT,
      contributionKey TEXT,
      targetDate      TEXT,
      -- 'balance' (default) or 'contributions'. A Roth IRA's limit is on what
      -- you PUT IN this tax year, so market growth and last year's balance are
      -- not progress toward it.
      trackMode       TEXT NOT NULL DEFAULT 'balance'
    );
    CREATE TABLE IF NOT EXISTS income (
      id     TEXT PRIMARY KEY NOT NULL,
      kind   TEXT NOT NULL,
      label  TEXT NOT NULL,
      amount REAL NOT NULL,
      date   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id          TEXT PRIMARY KEY NOT NULL,
      accountId   TEXT,
      name        TEXT,
      merchant    TEXT,
      amount      REAL,
      date        TEXT,
      pending     INTEGER NOT NULL DEFAULT 0,
      pendingTxId TEXT,
      pfc         TEXT,
      pfcDetailed TEXT,
      envelopeId  TEXT,
      excluded    INTEGER NOT NULL DEFAULT 0,
      pinned      INTEGER NOT NULL DEFAULT 0,
      -- Money moved between the user's own accounts. Distinct from excluded:
      -- both mean "not discretionary spend", but a transfer is not a bill and
      -- must not be labelled as one.
      isTransfer  INTEGER NOT NULL DEFAULT 0,
      -- Overrides which budget month this transaction counts toward ('YYYY-MM').
      -- A budget month really starts at payday, not the 1st: something bought
      -- after the paycheck lands on Jul 31 is spent out of August's money. Null
      -- means "use the transaction date", which is the common case.
      budgetMonth TEXT
    );
    -- Detected repeating charges the user has waved off. Keyed the same way as
    -- detection, so a dismissed suggestion stays dismissed across syncs instead
    -- of reappearing every time the merchant charges again.
    CREATE TABLE IF NOT EXISTS ignored_charges (
      key       TEXT PRIMARY KEY NOT NULL,
      label     TEXT NOT NULL,
      ignoredAt TEXT NOT NULL
    );
    -- Categorization RULES, keyed by payee rather than transaction id.
    -- Plaid's transaction_ids are item-scoped: re-linking a bank mints a whole
    -- new set, so anything pinned to an id is lost on re-auth. A rule outlives
    -- that, and applies to future transactions from the same payee instead of
    -- making the user re-fix every occurrence by hand.
    CREATE TABLE IF NOT EXISTS txn_rules (
      key        TEXT PRIMARY KEY NOT NULL, -- normalized payee
      label      TEXT NOT NULL,             -- payee as last seen, for display
      envelopeId TEXT,                      -- null + excluded=0 means "no envelope"
      excluded   INTEGER NOT NULL DEFAULT 0,-- 1 = never counts as spend (transfer/bill)
      updatedAt  TEXT NOT NULL
    );
  `);
  // Migrate older installs whose accounts table predates nickname/color.
  await addColumnIfMissing(db, 'accounts', 'nickname', 'TEXT');
  await addColumnIfMissing(db, 'accounts', 'color', 'TEXT');
  // user-owned list metadata — drag order + hide toggle. Like nickname/color,
  // NEVER touched by the Plaid upsert, so they survive every re-sync.
  await addColumnIfMissing(db, 'accounts', 'sortOrder', 'INTEGER');
  await addColumnIfMissing(db, 'accounts', 'hidden', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'accounts', 'itemId', 'TEXT'); // Plaid item this account came from — scopes the sync prune
  // excluded = user marked it a bill/necessity (out of discretionary spend);
  // pinned = user set its category by hand, so auto-recategorize won't touch it.
  await addColumnIfMissing(db, 'transactions', 'excluded', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'transactions', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'transactions', 'isTransfer', 'INTEGER NOT NULL DEFAULT 0');
  await addColumnIfMissing(db, 'transactions', 'budgetMonth', 'TEXT'); // count it toward a different month
  // goals can link to a real account (live balance) + a recurring transfer (contribution).
  await addColumnIfMissing(db, 'goals', 'accountId', 'TEXT');
  await addColumnIfMissing(db, 'goals', 'contributionKey', 'TEXT');
  await addColumnIfMissing(db, 'categories', 'color', 'TEXT'); // user-picked envelope color (else auto)
  await addColumnIfMissing(db, 'goals', 'targetDate', 'TEXT'); // deadline mode: compute monthly from a target date
  await addColumnIfMissing(db, 'goals', 'trackMode', "TEXT NOT NULL DEFAULT 'balance'"); // balance vs contributions
  // A goal linked to an IRA has to measure CONTRIBUTIONS, not balance: the cap is
  // on what you put in, so market growth and last year's balance read as progress
  // toward this year's limit and the goal shows as nearly done while there is
  // still room to contribute. trackMode defaults to 'balance' for every goal
  // including those ones, and only a toggle most users never find moved it — so
  // a Roth goal reported its ~$3,700 balance where the answer was the ~$3,100
  // actually paid in. Backfill it from the linked account instead of asking.
  //
  // Resolved through resolveGoalAccountId, NOT a join on accountId. A goal does
  // not have to be explicitly linked — an unlinked "Roth IRA" resolves by name
  // to "Robinhood Roth IRA", and that is how the seeded goal is created. Joining
  // on accountId skipped exactly those, which is the case this was written for.
  // Using the same resolver the read path uses also guarantees the migration and
  // goalCurrent can never disagree about which account a goal tracks.
  const balanceGoals = await db.getAllAsync<{ id: string; name: string; accountId: string | null }>(
    "SELECT id, name, accountId FROM goals WHERE trackMode = 'balance';"
  );
  if (balanceGoals.length > 0) {
    const accts = await db.getAllAsync<Account>('SELECT * FROM accounts;');
    for (const g of balanceGoals) {
      const id = resolveGoalAccountId(g, accts);
      const a = id ? accts.find((x) => x.id === id) : null;
      // Runs on every start rather than once. Accounts arrive from a sync, so on
      // a fresh install this finds nothing on the first pass; being idempotent is
      // what lets the next launch pick it up instead of missing it forever.
      if (a && isRetirement(a)) {
        await db.runAsync("UPDATE goals SET trackMode='contributions' WHERE id=?;", [g.id]);
      }
    }
  }
  await addColumnIfMissing(db, 'recurring', 'sourceKey', 'TEXT'); // live-track a subscription from its own charges
  // Backfill the link for entries created before the column existed. Their name
  // is already the merchant name, which is exactly what charge detection keys
  // on — so they start tracking live instead of sitting stale forever, and they
  // stop being offered back as "untracked" suggestions.
  for (const r of await db.getAllAsync<{ id: string; name: string }>(
    'SELECT id, name FROM recurring WHERE sourceKey IS NULL;'
  )) {
    const key = normName(r.name);
    if (key.length >= 3) await db.runAsync('UPDATE recurring SET sourceKey=? WHERE id=?;', [key, r.id]);
  }
  // recurring bills can be monthly or yearly (subscriptions like Amazon Prime).
  await addColumnIfMissing(db, 'recurring', 'cadence', "TEXT NOT NULL DEFAULT 'monthly'");
  await addColumnIfMissing(db, 'recurring', 'month', 'INTEGER');
  await addColumnIfMissing(db, 'recurring', 'kind', "TEXT NOT NULL DEFAULT 'bill'"); // bill = need, subscription = want
  await seedIfEmpty(db);
  await runDataFixes(db);
  return db;
}

const SUBSCRIPTIONS_ENVELOPE_ID = 'subscriptions';

// Merchant matching lives in logic/merchants.ts (pure, unit-tested); re-exported
// here because much of the app imports it from db.
export { normName, sameMerchant } from './logic/merchants';

// ---------- categorization rules ----------

export interface TxnRule {
  key: string;
  label: string;
  envelopeId: string | null;
  excluded: number;
  updatedAt: string;
}

/** The payee a rule keys on: Plaid's cleaned merchant when present, else the raw
 *  name. Empty string means "not ruleable" (nothing to match on). */
export const payeeOf = (t: { merchant?: string | null; name?: string | null }): string =>
  (t.merchant || t.name || '').trim();

/** Repeating charges the user dismissed as not-a-subscription. */
export async function getIgnoredCharges(): Promise<Array<{ key: string; label: string }>> {
  const db = await getDb();
  return db.getAllAsync<{ key: string; label: string }>('SELECT key, label FROM ignored_charges;');
}

export async function ignoreCharge(key: string, label: string) {
  const db = await getDb();
  await db.runAsync(
    "INSERT INTO ignored_charges (key,label,ignoredAt) VALUES (?,?,datetime('now')) ON CONFLICT(key) DO NOTHING;",
    [key, label]
  );
}

export async function unignoreCharge(key: string) {
  const db = await getDb();
  await db.runAsync('DELETE FROM ignored_charges WHERE key=?;', [key]);
}

export async function getTxnRules(): Promise<TxnRule[]> {
  const db = await getDb();
  return db.getAllAsync<TxnRule>('SELECT * FROM txn_rules;');
}

/** Record what the user decided for a payee, so it survives re-links and applies
 *  to every future transaction from them. Last correction wins. */
async function putTxnRule(db: SQLite.SQLiteDatabase, payee: string, envelopeId: string | null, excluded: boolean) {
  const key = normName(payee);
  if (key.length < 3) return; // too generic to match safely
  await db.runAsync(
    `INSERT INTO txn_rules (key,label,envelopeId,excluded,updatedAt) VALUES (?,?,?,?,datetime('now'))
     ON CONFLICT(key) DO UPDATE SET
       label=excluded.label, envelopeId=excluded.envelopeId,
       excluded=excluded.excluded, updatedAt=excluded.updatedAt;`,
    [key, payee, envelopeId, excluded ? 1 : 0]
  );
}

/** The rule governing a payee, or null. Prefix-tolerant via sameMerchant, so
 *  "ZELLE TO SAM" still matches "ZELLE TO SAM 4471" as Plaid's names drift. */
export function ruleFor(payee: string, rules: TxnRule[]): TxnRule | null {
  if (!payee) return null;
  return rules.find((r) => sameMerchant(r.key, payee)) ?? null;
}

export async function deleteTxnRule(key: string) {
  const db = await getDb();
  await db.runAsync('DELETE FROM txn_rules WHERE key=?;', [key]);
  await recategorize();
}

/** Subscriptions are wants, so they get budgeted like any other spend — in their
 *  own envelope (unlike bills, which are excluded necessities). Creates the
 *  envelope on first use; user can edit its budget after. */
async function ensureSubscriptionsEnvelope(db: SQLite.SQLiteDatabase) {
  await db.runAsync(
    `INSERT OR IGNORE INTO categories (id,name,monthlyLimit,sort)
     VALUES (?, 'Subscriptions', 50, (SELECT COALESCE(MAX(sort),-1)+1 FROM categories));`,
    [SUBSCRIPTIONS_ENVELOPE_ID]
  );
}

/** One-time data repairs, keyed in settings so each runs exactly once.
 *  NOTE: called from openAndInit — use the passed db handle only (getDb() here
 *  would deadlock on the unresolved init promise). */
async function runDataFixes(db: SQLite.SQLiteDatabase) {
  const ranFix = async (k: string) =>
    (await db.getFirstAsync<{ value: string }>('SELECT value FROM settings WHERE key=?;', [k]))?.value === 'true';
  const markFix = (k: string) =>
    db.runAsync("INSERT INTO settings (key,value) VALUES (?,'true') ON CONFLICT(key) DO UPDATE SET value='true';", [k]);

  // Each fix guards ITSELF — never early-return the whole function, or fixes
  // added later silently skip on installs where an earlier flag is already set.

  // datafix1: exact-name dedupe + move subscription txns into their envelope.
  if (!(await ranFix('datafix1'))) {
    await db.runAsync(
      'DELETE FROM recurring WHERE id NOT IN (SELECT MAX(id) FROM recurring GROUP BY lower(trim(name)));'
    );
    const subs = await db.getAllAsync<{ name: string }>("SELECT name FROM recurring WHERE kind='subscription';");
    if (subs.length > 0) {
      await ensureSubscriptionsEnvelope(db);
      for (const s of subs) {
        await db.runAsync(
          `UPDATE transactions SET excluded=0, envelopeId=?, pinned=1
           WHERE lower(trim(CASE WHEN merchant IS NOT NULL AND merchant<>'' THEN merchant ELSE name END))=lower(trim(?));`,
          [SUBSCRIPTIONS_ENVELOPE_ID, s.name]
        );
      }
    }
    await markFix('datafix1');
  }

  // datafix2: fuzzy-dedupe recurring — datafix1's exact-name pass missed rows
  // created from different raw names of the same merchant (pending vs posted).
  // Keep the NEWEST row (latest user intent, e.g. re-marked bill → subscription).
  const done2 = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='datafix2';");
  if (done2?.value !== 'true') {
    const rows = await db.getAllAsync<{ id: string; name: string; kind: string }>(
      'SELECT id, name, kind FROM recurring ORDER BY id DESC;' // ids embed Date.now() → DESC = newest first
    );
    const kept: Array<{ id: string; name: string; kind: string }> = [];
    for (const r of rows) {
      if (kept.some((k) => sameMerchant(k.name, r.name))) {
        await db.runAsync('DELETE FROM recurring WHERE id=?;', [r.id]);
      } else {
        kept.push(r);
      }
    }
    // Re-home transactions to match the surviving rows' kind.
    const txns = await db.getAllAsync<{ id: string; merchant: string | null; name: string | null }>(
      'SELECT id, merchant, name FROM transactions WHERE pinned=1;'
    );
    for (const t of txns) {
      const tn = (t.merchant || t.name || '').trim();
      if (!tn) continue;
      const rec = kept.find((k) => sameMerchant(k.name, tn));
      if (!rec) continue;
      if (rec.kind === 'subscription') {
        await ensureSubscriptionsEnvelope(db);
        await db.runAsync('UPDATE transactions SET excluded=0, envelopeId=?, pinned=1 WHERE id=?;', [SUBSCRIPTIONS_ENVELOPE_ID, t.id]);
      } else {
        await db.runAsync('UPDATE transactions SET excluded=1, envelopeId=NULL, pinned=1 WHERE id=?;', [t.id]);
      }
    }
    await db.runAsync("INSERT INTO settings (key,value) VALUES ('datafix2','true') ON CONFLICT(key) DO UPDATE SET value='true';");
  }
}

async function addColumnIfMissing(db: SQLite.SQLiteDatabase, table: string, col: string, type: string) {
  try {
    await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${col} ${type};`);
  } catch {
    // column already exists — SQLite throws "duplicate column name"; safe to ignore
  }
}

// Starter data so the app is alive on first run — every row is editable/replaceable.
async function seedIfEmpty(db: SQLite.SQLiteDatabase) {
  // Once the user has completed onboarding they manage their own data — never
  // re-seed demo rows (this is what makes onboarding's "wipe" stick).
  const ob = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='onboarded';");
  if (ob?.value === 'true') return;

  const catCount = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM categories;');
  if ((catCount?.n ?? 0) === 0) {
    const cats: Array<[string, string, number, number]> = [
      ['groceries', 'Groceries', 600, 0],
      ['dining', 'Dining out', 300, 1],
      ['transport', 'Transportation', 200, 2],
      ['shopping', 'Shopping', 250, 3],
      ['entertainment', 'Entertainment', 150, 4],
      ['health', 'Health/Personal', 120, 5],
    ];
    for (const [id, name, limit, sort] of cats) {
      await db.runAsync('INSERT INTO categories (id,name,monthlyLimit,sort) VALUES (?,?,?,?);', [id, name, limit, sort]);
    }
  }
  const recCount = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM recurring;');
  if ((recCount?.n ?? 0) === 0) {
    const bills: Array<[string, string, number, number]> = [
      ['Rent', 'Housing', 1850, 1],
      ['Car insurance', 'Auto', 142, 5],
      ['Internet', 'Utilities', 70, 8],
      ['Phone', 'Utilities', 60, 12],
      ['Electric', 'Utilities', 95, 15],
      ['Gym', 'Health', 45, 18],
      ['Spotify Duo', 'Subscriptions', 17, 20],
      ['Netflix', 'Subscriptions', 16, 22],
      ['Renters insurance', 'Housing', 14, 25],
    ];
    for (const [name, category, amount, day] of bills) {
      await db.runAsync('INSERT INTO recurring (id,name,category,amount,dayOfMonth) VALUES (?,?,?,?,?);', [
        `rec-${name.toLowerCase().replace(/\W+/g, '-')}`, name, category, amount, day,
      ]);
    }
  }
  const goalCount = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM goals;');
  if ((goalCount?.n ?? 0) === 0) {
    const gs: Array<[string, string, number, number, number, string, string]> = [
      ['emergency', 'Emergency Fund', 25000, 18540, 400, '#1C8C55', 'goal'],
      ['house', 'House Down Payment', 60000, 12300, 900, '#2D6FB8', 'goal'],
      ['roth', 'Roth IRA 2026', 7000, 3250, 300, '#7F77DD', 'goal'],
      ['k401', '401(k)', 0, 41200, 0, '#0F6E42', 'retirement'],
    ];
    for (const [id, name, target, current, monthly, color, kind] of gs) {
      await db.runAsync('INSERT INTO goals (id,name,target,current,monthly,color,kind) VALUES (?,?,?,?,?,?,?);', [
        id, name, target, current, monthly, color, kind,
      ]);
    }
  }
  const incCount = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM income;');
  if ((incCount?.n ?? 0) === 0) {
    const yr = new Date().getFullYear();
    const incomes: Array<[IncomeKind, string, number, string]> = [
      ['bonus', 'Q1 bonus', 6000, `${yr}-03-15`],
      ['1099', '1099 side income', 4200, `${yr}-06-01`],
    ];
    for (const [kind, label, amount, date] of incomes) {
      await db.runAsync('INSERT INTO income (id,kind,label,amount,date) VALUES (?,?,?,?,?);', [
        `inc-${kind}-${date}`, kind, label, amount, date,
      ]);
    }
  }
  const pc = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='paycheck';");
  if (!pc) {
    const defaults: PaycheckConfig = { grossAnnual: 98000, contribPct: 8, matchPct: 4, taxPct: 26 };
    await db.runAsync("INSERT INTO settings (key,value) VALUES ('paycheck',?);", [JSON.stringify(defaults)]);
    await db.runAsync("INSERT INTO settings (key,value) VALUES ('savingsTransfer','800');", []);
  }
}

// ---------- accounts (unchanged API) ----------
export async function getAccounts(): Promise<Account[]> {
  const db = await getDb();
  // User drag order first (unset sorts last), then name. Screen groups by type;
  // global sortOrder preserves each account's relative position within its group.
  return db.getAllAsync<Account>('SELECT * FROM accounts ORDER BY COALESCE(sortOrder, 1000000), name ASC;');
}

/** Persist a user-defined ordering (drag/reorder). ids are in the new order. */
export async function setAccountOrder(ids: string[]) {
  const db = await getDb();
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    for (let i = 0; i < ids.length; i++) {
      await txn.runAsync('UPDATE accounts SET sortOrder=? WHERE id=?;', [i, ids[i]]);
    }
  }), 'setAccountOrder');
}

/** Hide/show an account (e.g. an unfunded account the user doesn't want listed). */
export async function setAccountHidden(id: string, hidden: boolean) {
  const db = await getDb();
  await db.runAsync('UPDATE accounts SET hidden=? WHERE id=?;', [hidden ? 1 : 0, id]);
}

/**
 * Write the synced accounts and reconcile away stale ones.
 *
 * `partial` marks a sync where at least one Plaid item failed. In that case the
 * missing accounts are missing because their item errored — NOT because the user
 * closed them — so pruning is restricted to the items that actually answered
 * (`okItemIds`). Without that scoping, one broken institution would delete its
 * own accounts and every transaction attached to them.
 */
export async function upsertAccounts(
  accounts: PlaidAccount[],
  opts?: { okItemIds?: string[]; partial?: boolean; serverHasItems?: boolean }
) {
  const db = await getDb();
  const partial = opts?.partial ?? false;
  const okItemIds = opts?.okItemIds ?? [];
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    // Re-linking a bank mints a new Plaid item, which renames every account_id
    // even though the real-world accounts are unchanged. institution + mask +
    // subtype identifies the same account across that rename — so carry the old
    // row's identity forward instead of delete-and-recreate. Nickname, color,
    // sort order, hidden AND any goal linked to the account all survive.
    // (Transactions are left alone on purpose: the new item re-pulls them under
    // new ids, so remapping the old rows would double-count once those arrive.)
    // Conservative: only when exactly one old row matches exactly one incoming.
    const existing = await txn.getAllAsync<{ id: string; institution: string | null; mask: string | null; subtype: string | null }>(
      "SELECT id, institution, mask, subtype FROM accounts WHERE source='plaid';"
    );
    const incomingIds = new Set(accounts.map((a) => a.id));
    const claimed = new Set<string>();
    for (const a of accounts) {
      if (incomingIds.has(a.id) && existing.some((e) => e.id === a.id)) continue; // same id — no rename
      const matches = existing.filter((e) =>
        !incomingIds.has(e.id) && !claimed.has(e.id) &&
        e.institution === (a.institution ?? null) &&
        (e.mask ?? '') === (a.mask ?? '') &&
        (e.subtype ?? '') === (a.subtype ?? '')
      );
      if (matches.length !== 1) continue;
      const old = matches[0];
      claimed.add(old.id);
      await txn.runAsync('UPDATE accounts SET id=?, itemId=? WHERE id=?;', [a.id, a.item_id ?? null, old.id]);
      await txn.runAsync('UPDATE goals SET accountId=? WHERE accountId=?;', [a.id, old.id]);
    }

    for (const a of accounts) {
      await txn.runAsync(
        `INSERT INTO accounts (id, name, type, subtype, mask, balance, institution, itemId, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name, type=excluded.type, subtype=excluded.subtype,
           mask=excluded.mask, balance=excluded.balance,
           institution=excluded.institution, itemId=excluded.itemId, source=excluded.source;`,
        [a.id, a.name, a.type ?? null, a.subtype ?? null, a.mask ?? null, a.balance ?? null, a.institution ?? null, a.item_id ?? null, a.source]
      );
    }

    const ids = accounts.map((a) => a.id);
    const ph = ids.map(() => '?').join(',');

    if (partial) {
      // Only reconcile within the items that answered. Rows from a failing item
      // (and rows predating the itemId column, which we can't attribute) are left
      // untouched — stale beats deleted.
      if (!okItemIds.length) return;
      const okPh = okItemIds.map(() => '?').join(',');
      const keep = ids.length ? ` AND id NOT IN (${ph})` : '';
      await txn.runAsync(
        `DELETE FROM accounts WHERE source='plaid' AND itemId IN (${okPh})${keep};`,
        [...okItemIds, ...ids]
      );
      return;
    }

    // Full, healthy sync: drop Plaid accounts no longer returned (removed items,
    // or dupes from a re-auth). Never touches manual accounts.
    if (ids.length) {
      await txn.runAsync(`DELETE FROM accounts WHERE source='plaid' AND id NOT IN (${ph});`, ids);
      // Cascade to bank transactions: drop any whose account was just pruned
      // (orphans left by a removed item or a re-auth) so they don't linger as
      // duplicates. /transactions/sync is cursor-based and only reports removals
      // for items still linked, so the removed item's rows are never cleaned by
      // sync — we do it here. Guarded by ids.length: an empty (possibly transient)
      // /accounts response must NOT wipe txns, since cursor sync won't re-fetch them.
      await txn.runAsync(`DELETE FROM transactions WHERE accountId IS NOT NULL AND accountId NOT IN (${ph});`, ids);
    } else if (opts?.serverHasItems === false) {
      // Only wipe when the SERVER confirms it has no linked items. An empty
      // accounts array otherwise means every item failed, or the token store
      // failed to load — treating that as "the user unlinked everything" and
      // deleting their accounts was catastrophic and unrecoverable.
      await txn.runAsync("DELETE FROM accounts WHERE source='plaid';");
    }
  }), 'upsertAccounts');
}

export async function addManualAccount(name: string, balance: number) {
  const db = await getDb();
  await db.runAsync(`INSERT INTO accounts (id, name, balance, source) VALUES (?, ?, ?, 'manual');`, [
    `manual-${Date.now()}`, name, balance,
  ]);
}

/** User-owned display metadata; deliberately NOT touched by upsertAccounts (Plaid sync),
 *  so a nickname/color survives every re-sync. */
export async function updateAccountMeta(id: string, f: { nickname: string | null; color: string | null }) {
  const db = await getDb();
  await db.runAsync('UPDATE accounts SET nickname=?, color=? WHERE id=?;', [f.nickname, f.color, id]);
}

// ---------- categories / txns ----------
export async function getCategories(): Promise<Category[]> {
  const db = await getDb();
  return db.getAllAsync<Category>('SELECT * FROM categories ORDER BY sort;');
}

export async function setCategoryLimit(id: string, monthlyLimit: number) {
  const db = await getDb();
  await db.runAsync('UPDATE categories SET monthlyLimit=? WHERE id=?;', [monthlyLimit, id]);
}

export async function addCategory(name: string, monthlyLimit: number, color?: string | null) {
  const db = await getDb();
  const maxSort = await db.getFirstAsync<{ m: number | null }>('SELECT MAX(sort) m FROM categories;');
  await db.runAsync('INSERT INTO categories (id,name,monthlyLimit,sort,color) VALUES (?,?,?,?,?);', [
    `cat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name, monthlyLimit, (maxSort?.m ?? -1) + 1, color ?? null,
  ]);
}

export async function updateCategory(id: string, f: { name: string; monthlyLimit: number; color?: string | null }) {
  const db = await getDb();
  await db.runAsync('UPDATE categories SET name=?, monthlyLimit=?, color=COALESCE(?,color) WHERE id=?;', [f.name, f.monthlyLimit, f.color ?? null, id]);
}

/** Deleting an envelope also removes its transactions (they'd be orphaned). */
export async function deleteCategory(id: string) {
  const db = await getDb();
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    await txn.runAsync('DELETE FROM txns WHERE categoryId=?;', [id]);
    // Release synced spend back to the categorizer. Leaving envelopeId pointing
    // at a deleted envelope stranded it permanently: recategorize only fills
    // rows where envelopeId IS NULL, so that money counted toward nothing and
    // showed up in no envelope ever again. Unpinning lets a rule or suggestion
    // re-home it; any txn_rule for the payee still applies first.
    await txn.runAsync('UPDATE transactions SET envelopeId=NULL, pinned=0 WHERE envelopeId=?;', [id]);
    // A rule pointing at the dead envelope would re-strand every future match.
    await txn.runAsync('UPDATE txn_rules SET envelopeId=NULL WHERE envelopeId=?;', [id]);
    await txn.runAsync('DELETE FROM categories WHERE id=?;', [id]);
  }), 'deleteCategory');
  await recategorize();
}

export async function addTxn(categoryId: string, amount: number, note?: string) {
  const db = await getDb();
  // date('now','localtime') — bare date() is UTC, which stamped an evening
  // expense with tomorrow and could drop it outside the period it was added in.
  await db.runAsync("INSERT INTO txns (id,categoryId,amount,note,date) VALUES (?,?,?,?,date('now','localtime'));", [
    `txn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, categoryId, amount, note ?? null,
  ]);
}

/** Spent per category for the current month. */
export async function getMonthSpend(period: BudgetPeriod): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ categoryId: string; total: number }>(
    `SELECT categoryId, SUM(amount) total FROM txns
     WHERE date BETWEEN ? AND ? GROUP BY categoryId;`,
    [period.start, period.end]
  );
  return Object.fromEntries(rows.map((r) => [r.categoryId, r.total]));
}

export async function getRecentTxns(limit = 20): Promise<Txn[]> {
  const db = await getDb();
  return db.getAllAsync<Txn>('SELECT * FROM txns ORDER BY date DESC, id DESC LIMIT ?;', [limit]);
}

// ---------- recurring bills (CRUD) ----------
export async function getRecurring(): Promise<Recurring[]> {
  const db = await getDb();
  return db.getAllAsync<Recurring>('SELECT * FROM recurring ORDER BY dayOfMonth;');
}

export async function addRecurring(
  name: string, category: string, amount: number, dayOfMonth: number,
  cadence: 'monthly' | 'yearly' = 'monthly', month: number | null = null, kind: 'bill' | 'subscription' = 'bill'
) {
  const db = await getDb();
  await db.runAsync('INSERT INTO recurring (id,name,category,amount,dayOfMonth,cadence,month,kind) VALUES (?,?,?,?,?,?,?,?);', [
    `rec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name, category, amount, dayOfMonth, cadence, month, kind,
  ]);
}

export async function updateRecurring(
  id: string,
  f: { name: string; category: string; amount: number; dayOfMonth: number; cadence?: 'monthly' | 'yearly'; month?: number | null; kind?: 'bill' | 'subscription' }
) {
  const db = await getDb();
  await db.runAsync('UPDATE recurring SET name=?, category=?, amount=?, dayOfMonth=?, cadence=COALESCE(?,cadence), month=?, kind=COALESCE(?,kind) WHERE id=?;', [
    f.name, f.category, f.amount, f.dayOfMonth, f.cadence ?? null, f.month ?? null, f.kind ?? null, id,
  ]);
}

export async function deleteRecurring(id: string) {
  const db = await getDb();
  await db.runAsync('DELETE FROM recurring WHERE id=?;', [id]);
}

/** Promote a synced transaction into a recurring bill or subscription: create (or
 *  update, if one with the same name exists) a recurring entry from it. The
 *  transaction's own date sets the due day (and month, for yearly).
 *  Kind decides where the money shows: a bill (need) is excluded from spend
 *  entirely; a subscription (want) is budgeted spend in the Subscriptions envelope. */
export async function markTransactionRecurring(txnId: string, kind: 'bill' | 'subscription', cadence: 'monthly' | 'yearly') {
  const db = await getDb();
  const t = await db.getFirstAsync<BankTxn>('SELECT * FROM transactions WHERE id=?;', [txnId]);
  if (!t) return;
  const [, m, d] = t.date.split('-').map(Number);
  const name = (t.merchant || t.name || 'Recurring').trim();
  const amount = Math.abs(t.amount);
  const month = cadence === 'yearly' ? m : null;
  const category = kind === 'subscription' ? 'Subscription' : 'Bill';
  const all = await db.getAllAsync<{ id: string; name: string }>('SELECT id, name FROM recurring;');
  const existing = all.find((r) => sameMerchant(r.name, name)) ?? null;
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    if (existing) {
      await txn.runAsync('UPDATE recurring SET amount=?, dayOfMonth=?, cadence=?, month=?, kind=?, sourceKey=? WHERE id=?;', [amount, d, cadence, month, kind, normName(name), existing.id]);
    } else {
      await txn.runAsync('INSERT INTO recurring (id,name,category,amount,dayOfMonth,cadence,month,kind,sourceKey) VALUES (?,?,?,?,?,?,?,?,?);', [
        `rec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name, category, amount, d, cadence, month, kind, normName(name),
      ]);
    }
    if (kind === 'subscription') {
      await ensureSubscriptionsEnvelope(txn);
      await txn.runAsync('UPDATE transactions SET excluded=0, envelopeId=?, pinned=1 WHERE id=?;', [SUBSCRIPTIONS_ENVELOPE_ID, txnId]);
      await putTxnRule(txn, name, SUBSCRIPTIONS_ENVELOPE_ID, false);
    } else {
      await txn.runAsync('UPDATE transactions SET excluded=1, envelopeId=NULL, pinned=1 WHERE id=?;', [txnId]);
      await putTxnRule(txn, name, null, true); // bills never count as discretionary spend
    }
  }), 'markTransactionRecurring');
}

/** Remove the recurring entry that matches a transaction's merchant, if any
 *  (used when a txn is re-categorized away from recurring). No-op if none. */
export async function unmarkTransactionRecurring(txnId: string) {
  const db = await getDb();
  const t = await db.getFirstAsync<BankTxn>('SELECT * FROM transactions WHERE id=?;', [txnId]);
  if (!t) return;
  const name = (t.merchant || t.name || '').trim();
  if (!name) return;
  const all = await db.getAllAsync<{ id: string; name: string }>('SELECT id, name FROM recurring;');
  for (const r of all) {
    if (sameMerchant(r.name, name)) await db.runAsync('DELETE FROM recurring WHERE id=?;', [r.id]);
  }
}

export interface EnvelopeTxn {
  id: string;
  name: string;
  amount: number;      // positive = spend
  date: string;
  source: 'bank' | 'manual';
  accountId: string | null;
  pending: number;     // 0/1
  budgetMonth: string | null; // set = counted toward a month other than its date
}

/** Every transaction assigned to an envelope — synced bank spend (excluded ones
 *  filtered out) plus manual quick-add expenses — newest first. Powers the
 *  envelope drill-down screen. */
export async function getEnvelopeTransactions(categoryId: string): Promise<EnvelopeTxn[]> {
  const db = await getDb();
  const bank = await db.getAllAsync<BankTxn>(
    'SELECT * FROM transactions WHERE envelopeId=? AND excluded=0 ORDER BY date DESC, id DESC;',
    [categoryId]
  );
  const manual = await db.getAllAsync<Txn>(
    'SELECT * FROM txns WHERE categoryId=? ORDER BY date DESC, id DESC;',
    [categoryId]
  );
  const rows: EnvelopeTxn[] = [
    ...bank.map((t) => ({ id: t.id, name: t.merchant || t.name || 'Transaction', amount: t.amount, date: t.date, source: 'bank' as const, accountId: t.accountId, pending: t.pending, budgetMonth: t.budgetMonth ?? null })),
    ...manual.map((t) => ({ id: t.id, name: t.note || 'Manual expense', amount: t.amount, date: t.date, source: 'manual' as const, accountId: null, pending: 0, budgetMonth: null })),
  ];
  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return rows;
}

// ---------- goals (CRUD) ----------
export async function getGoals(): Promise<Goal[]> {
  const db = await getDb();
  return db.getAllAsync<Goal>('SELECT * FROM goals;');
}

export async function addGoal(f: { name: string; target: number; current: number; monthly: number; color: string; accountId?: string | null; contributionKey?: string | null; targetDate?: string | null; trackMode?: 'balance' | 'contributions' }) {
  const db = await getDb();
  await db.runAsync(
    "INSERT INTO goals (id,name,target,current,monthly,color,kind,accountId,contributionKey,targetDate,trackMode) VALUES (?,?,?,?,?,?,'goal',?,?,?,?);",
    [`goal-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, f.name, f.target, f.current, f.monthly, f.color, f.accountId ?? null, f.contributionKey ?? null, f.targetDate ?? null, f.trackMode ?? 'balance']
  );
}

export async function updateGoal(id: string, f: { name: string; target: number; current: number; monthly: number; color?: string; accountId?: string | null; contributionKey?: string | null; targetDate?: string | null; trackMode?: 'balance' | 'contributions' }) {
  const db = await getDb();
  await db.runAsync('UPDATE goals SET name=?, target=?, current=?, monthly=?, color=COALESCE(?,color), accountId=?, contributionKey=?, targetDate=?, trackMode=COALESCE(?,trackMode) WHERE id=?;', [
    f.name, f.target, f.current, f.monthly, f.color ?? null, f.accountId ?? null, f.contributionKey ?? null, f.targetDate ?? null, f.trackMode ?? null, id,
  ]);
}

export async function deleteGoal(id: string) {
  const db = await getDb();
  await db.runAsync("DELETE FROM goals WHERE id=? AND kind='goal';", [id]); // never delete the 401(k) row
}

// ---------- income (bonuses / 1099 / other) ----------
export async function getIncome(): Promise<Income[]> {
  const db = await getDb();
  return db.getAllAsync<Income>('SELECT * FROM income ORDER BY date DESC;');
}

export async function addIncome(f: { kind: IncomeKind; label: string; amount: number; date: string }) {
  const db = await getDb();
  await db.runAsync('INSERT INTO income (id,kind,label,amount,date) VALUES (?,?,?,?,?);', [
    `inc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, f.kind, f.label, f.amount, f.date,
  ]);
}

export async function deleteIncome(id: string) {
  const db = await getDb();
  await db.runAsync('DELETE FROM income WHERE id=?;', [id]);
}

export async function getPaycheckConfig(): Promise<PaycheckConfig> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='paycheck';");
  return row ? (JSON.parse(row.value) as PaycheckConfig) : { grossAnnual: 98000, contribPct: 8, matchPct: 4, taxPct: 26 };
}

export async function setPaycheckConfig(cfg: PaycheckConfig) {
  const db = await getDb();
  await db.runAsync("UPDATE settings SET value=? WHERE key='paycheck';", [JSON.stringify(cfg)]);
}

export async function getSavingsTransfer(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='savingsTransfer';");
  return Number(row?.value ?? 0);
}

export const categoryColor = (id: string) =>
  categoryPalette[id] ?? { c: '#5A51C8', track: '#EEEDFE', tx: '#3C3489' };

// ---------- synced bank transactions ----------
export interface BankTxn {
  id: string;
  accountId: string | null;
  name: string;
  merchant: string;
  amount: number;        // Plaid sign: + = spend
  date: string;
  pending: number;       // 0/1
  pendingTxId: string | null;
  pfc: string | null;
  pfcDetailed: string | null;
  envelopeId: string | null;
  excluded: number;      // 0/1 — user marked it a bill/necessity (not discretionary spend)
  pinned: number;        // 0/1 — user set the category by hand; auto-recategorize skips it
  isTransfer: number;    // 0/1 — movement between the user's own accounts; NOT a bill
  budgetMonth: string | null; // 'YYYY-MM' override for which month it counts toward
}

// Shape the server's /transactions/sync returns for each added/modified txn.
export interface RawTxn {
  id: string;
  account_id: string | null;
  name: string;
  merchant: string;
  amount: number;
  date: string;
  pending: boolean;
  pending_transaction_id: string | null;
  pfc: string | null;
  pfc_detailed: string | null;
}

/** Apply a Plaid sync delta. Handles pending→posted reconciliation: when a posted
 *  txn arrives it deletes the pending row it supersedes, so the final amount (incl.
 *  tips) replaces the pending one — never a duplicate. A user's manual envelope
 *  choice is preserved across re-syncs via COALESCE. */
/** Seed the standard "normal credit-card" envelopes once, if the user has none,
 *  so transactions have somewhere to land. Respects custom envelopes (won't seed
 *  if any exist) and never resurrects after (flag). */
export async function ensureStandardEnvelopes() {
  const db = await getDb();
  const seeded = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='stdEnvSeeded';");
  if (seeded?.value === 'true') return;
  const cnt = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM categories;');
  if ((cnt?.n ?? 0) === 0) {
    for (let i = 0; i < STANDARD_ENVELOPES.length; i++) {
      const e = STANDARD_ENVELOPES[i];
      await db.runAsync('INSERT INTO categories (id,name,monthlyLimit,sort) VALUES (?,?,?,?);', [e.id, e.name, e.monthlyLimit, i]);
    }
  }
  // Only claim seeding if envelopes actually exist now. wipeDemoData deletes
  // every category without clearing this flag, which could leave the user with
  // zero envelopes and no code path able to recreate them.
  const n = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) n FROM categories;');
  if ((n?.n ?? 0) > 0) await putSetting('stdEnvSeeded', 'true');
}

/**
 * Recompute envelope assignment for every transaction the user hasn't pinned.
 *
 * Three layers, highest priority first:
 *   1. A rule for the payee — the user already decided this one; it also carries
 *      their decisions across a re-link, when every row comes back unpinned.
 *   2. Detected self-transfer (name pattern, own-institution name, or an
 *      equal-and-opposite counterpart in another of their accounts) — excluded,
 *      because Plaid regularly tags these as ordinary spending.
 *   3. Plaid's category, as before.
 *
 * Pinned rows are left exactly as the user set them.
 */
export async function recategorize() {
  const db = await getDb();
  const envelopes = await getCategories();
  const rules = await getTxnRules();

  type Row = {
    id: string; accountId: string | null; name: string | null; merchant: string | null;
    amount: number; date: string; pfc: string | null; pfcDetailed: string | null;
    envelopeId: string | null; excluded: number; isTransfer: number;
  };
  // Pairing looks at ALL transactions — a pinned row is still a valid
  // counterpart for an unpinned one.
  const all = await db.getAllAsync<Row>(
    'SELECT id, accountId, name, merchant, amount, date, pfc, pfcDetailed, envelopeId, excluded, isTransfer FROM transactions;'
  );
  const rows = await db.getAllAsync<Row>(
    'SELECT id, accountId, name, merchant, amount, date, pfc, pfcDetailed, envelopeId, excluded, isTransfer FROM transactions WHERE pinned=0;'
  );
  const pinnedRows = await db.getAllAsync<Row>(
    'SELECT id, accountId, name, merchant, amount, date, pfc, pfcDetailed, envelopeId, excluded, isTransfer FROM transactions WHERE pinned=1;'
  );

  const institutions = (await db.getAllAsync<{ institution: string | null }>(
    "SELECT DISTINCT institution FROM accounts WHERE institution IS NOT NULL AND source='plaid';"
  )).map((r) => r.institution!).filter(Boolean);
  const paired = findSelfTransferPairs(all);

  // Takes the transaction handle explicitly. withExclusiveTransactionAsync runs
  // on a SEPARATE connection (expo-sqlite sets useNewConnection:true), so a
  // write issued through the outer `db` while the transaction holds the lock
  // fails with "database is locked" and rolls the whole pass back.
  //
  // isTransfer is cleared here too. A rule is the user saying where this payee's
  // money goes, which by definition is not an internal move — leaving the flag
  // set left every other transaction from that payee greyed out and labelled
  // "Transfer" in the list, and hid them from recurring-charge detection.
  const apply = async (h: SQLite.SQLiteDatabase, id: string, envelopeId: string | null, excluded: number) =>
    h.runAsync('UPDATE transactions SET envelopeId=?, excluded=?, isTransfer=0 WHERE id=?;', [envelopeId, excluded, id]);

  const isTransferRow = (r: Row): boolean =>
    paired.has(r.id) || looksLikeTransfer(r, institutions) || isTransferPfc(r.pfc);

  /** Not spend, and not a bill. `excluded` is deliberately cleared: setting it
   *  made the transactions list render self-transfers as "Bill", since that
   *  screen treats excluded=1 as the user calling it one. envelopeId=NULL by
   *  itself already keeps the row out of every budget total. */
  const markTransfer = (h: SQLite.SQLiteDatabase, id: string) =>
    h.runAsync('UPDATE transactions SET envelopeId=NULL, excluded=0, isTransfer=1 WHERE id=?;', [id]);

  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    // --- unpinned rows: full categorization ---
    for (const r of rows) {
      const rule = ruleFor(payeeOf(r), rules);
      if (rule) {
        if (r.envelopeId !== rule.envelopeId || r.excluded !== rule.excluded || r.isTransfer !== 0) {
          await apply(txn, r.id, rule.envelopeId, rule.excluded);
        }
        continue;
      }

      if (isTransferRow(r)) {
        if (r.envelopeId !== null || r.excluded !== 0 || r.isTransfer !== 1) await markTransfer(txn, r.id);
        continue;
      }

      if (r.isTransfer !== 0) await txn.runAsync('UPDATE transactions SET isTransfer=0 WHERE id=?;', [r.id]);

      if (!isSpendPfc(r.pfc)) {
        if (r.envelopeId !== null) await txn.runAsync('UPDATE transactions SET envelopeId=NULL WHERE id=?;', [r.id]);
      } else if (r.envelopeId === null) {
        const env = suggestEnvelope(r.pfc, r.pfcDetailed, envelopes);
        if (env) await txn.runAsync('UPDATE transactions SET envelopeId=? WHERE id=?;', [env, r.id]);
      }
    }

    // --- pinned rows: ONLY provable transfers, nothing else ---
    // A pin means "the user chose this category, don't overwrite it". The bar to
    // override that is PAIRING — an equal-and-opposite counterpart in another of
    // their own accounts — because that is the only evidence that actually
    // proves the money never left their control.
    //
    // Name and pfc heuristics are explicitly NOT enough here. Zelle rent to a
    // roommate matches /zelle/ and a mortgage is tagged LOAN_PAYMENTS, so using
    // them wiped real, hand-categorized spending out of its envelope on the very
    // next sync — and re-categorizing it just started the cycle again.
    for (const r of pinnedRows) {
      if (paired.has(r.id)) {
        if (r.envelopeId !== null || r.excluded !== 0 || r.isTransfer !== 1) await markTransfer(txn, r.id);
        continue;
      }
      // No counterpart, so the pin stands — and a pin IS the user saying this is
      // not an internal move. The flag has to come back off with it. Skipping
      // these rows entirely left isTransfer=1 set forever on anything Plaid had
      // mis-tagged: a Klarna payment (LOAN_PAYMENTS, which TRANSFER_PFC counts
      // as a transfer) filed into Shopping by hand still rendered greyed out,
      // and stayed invisible to charge detection, with no way to clear it.
      //
      // Clearing the flag is not enough on its own, though. A row whose
      // envelopeId was nulled BEFORE that fix — or by any earlier pass — never
      // gets it back, because pinned rows skip the rule loop above, and the
      // list greys anything non-spend that has no envelope. So a pin with
      // nothing left on it is healed from the payee rule, which is the user's
      // own recorded choice rather than a heuristic.
      //
      // Deliberately only when there is nothing to lose (no envelope, not
      // excluded): re-applying the rule to a pin that still HAS an envelope
      // would silently move a row the user set by hand, whenever a later
      // categorization of the same payee rewrote the rule.
      const pinnedRule = ruleFor(payeeOf(r), rules);
      if (r.envelopeId === null && r.excluded === 0 && pinnedRule?.envelopeId != null) {
        await apply(txn, r.id, pinnedRule.envelopeId, pinnedRule.excluded);
        continue;
      }
      if (r.isTransfer !== 0) await txn.runAsync('UPDATE transactions SET isTransfer=0 WHERE id=?;', [r.id]);
    }
  }), 'recategorize');
}

export async function applyTxnSync(data: { added: RawTxn[]; modified: RawTxn[]; removed: string[] }) {
  const db = await getDb();
  await ensureStandardEnvelopes();
  const envelopes = await getCategories();
  const carriedBudgetMonth = new Map<string, string>();
  const carriedPin = new Map<string, { envelopeId: string | null; excluded: number }>();
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    // Adds/modifies first, removals last. The server flattens every has_more
    // page into one pair of arrays, so a transaction that was added and then
    // removed inside the same delivered delta appears in both. Deleting first
    // let the insert resurrect it permanently.
    for (const t of [...data.added, ...data.modified]) {
      if (t.pending_transaction_id) {
        // The posted row replaces the pending one under a NEW id, so anything the
        // user set on the pending row is lost unless it is carried across.
        //
        // The pin AND what the user filed it under both travel with it. The old
        // note here said envelopeId/excluded get rebuilt from txn_rules — that is
        // only true while a rule matches the posted row's payee, and a rule is a
        // fan-out mechanism for the payee's OTHER transactions. Making it the sole
        // custodian of THIS row's own state means a categorization survives only
        // by side effect. A hand-filed Klarna payment had envelopeId='shopping'
        // and pinned=1 and no 'klarna' rule at all, so the moment it posted it
        // came back as an uncategorized LOAN_PAYMENTS row — greyed, labelled
        // "Card Payment", with the user's decision gone and nothing to restore it
        // from. Carry the decision itself, not a proxy for it.
        const prev = await txn.getFirstAsync<{
          budgetMonth: string | null; pinned: number; envelopeId: string | null; excluded: number;
        }>(
          'SELECT budgetMonth, pinned, envelopeId, excluded FROM transactions WHERE id=?;',
          [t.pending_transaction_id]
        );
        if (prev?.budgetMonth) carriedBudgetMonth.set(t.id, prev.budgetMonth);
        if (prev?.pinned) carriedPin.set(t.id, { envelopeId: prev.envelopeId, excluded: prev.excluded });
        await txn.runAsync('DELETE FROM transactions WHERE id=?;', [t.pending_transaction_id]);
      }
      const suggested = suggestEnvelope(t.pfc, t.pfc_detailed, envelopes);
      await txn.runAsync(
        `INSERT INTO transactions (id,accountId,name,merchant,amount,date,pending,pendingTxId,pfc,pfcDetailed,envelopeId)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET
           accountId=excluded.accountId, name=excluded.name, merchant=excluded.merchant,
           amount=excluded.amount, date=excluded.date, pending=excluded.pending,
           pendingTxId=excluded.pendingTxId, pfc=excluded.pfc, pfcDetailed=excluded.pfcDetailed,
           envelopeId=COALESCE(transactions.envelopeId, excluded.envelopeId);`,
        [t.id, t.account_id, t.name, t.merchant, t.amount, t.date, t.pending ? 1 : 0,
         t.pending_transaction_id, t.pfc, t.pfc_detailed, suggested]
      );
      const carried = carriedBudgetMonth.get(t.id);
      if (carried) await txn.runAsync('UPDATE transactions SET budgetMonth=? WHERE id=?;', [carried, t.id]);
      // Restored after the insert, so it beats the suggested envelope the upsert
      // just computed from the pfc — which for a BNPL payment is none at all.
      const pin = carriedPin.get(t.id);
      if (pin) {
        await txn.runAsync('UPDATE transactions SET pinned=1, envelopeId=?, excluded=? WHERE id=?;',
          [pin.envelopeId, pin.excluded, t.id]);
      }
    }

    // Removals last — see the note above.
    for (const id of data.removed) {
      await txn.runAsync('DELETE FROM transactions WHERE id=?;', [id]);
    }
  }), 'applyTxnSync');
  await recategorize();
}

/** Deposits over the last N months — the history paycheck detection reads, and
 *  the source for contribution-mode goals.
 *
 *  14 months, not 8: a contributions goal sums the CURRENT CALENDAR YEAR, so in
 *  December an 8-month window would silently drop January through April and
 *  under-report the year's contributions. Also deliberately separate from
 *  getBankTxns, whose 40-row cap is far too short to show a monthly pattern. */
export async function getIncomeTxns(months = 14): Promise<BankTxn[]> {
  const db = await getDb();
  const n = Math.max(1, Math.min(24, Math.trunc(months))); // interpolated below — keep it an int
  return db.getAllAsync<BankTxn>(
    `SELECT * FROM transactions WHERE amount < 0 AND date >= date('now', 'localtime', '-${n} months') ORDER BY date;`
  );
}

/** Outflows over the last N months — the history recurring-charge detection
 *  reads. Like getIncomeTxns, deliberately separate from getBankTxns, whose
 *  40-row cap can't show a monthly rhythm. */
export async function getChargeTxns(months = 14): Promise<BankTxn[]> {
  const db = await getDb();
  const n = Math.max(1, Math.min(36, Math.trunc(months))); // interpolated below — keep it an int
  return db.getAllAsync<BankTxn>(
    `SELECT * FROM transactions WHERE amount > 0 AND isTransfer = 0 AND date >= date('now', 'localtime', '-${n} months') ORDER BY date;`
  );
}

/** Every transaction in the window, both directions, nothing filtered out.
 *  Self-transfer pairing needs BOTH sides: getChargeTxns excludes rows already
 *  flagged isTransfer, which removes the very outflows a deposit must pair
 *  against, so pairing against it silently matches nothing. */
export async function getTxnsForPairing(months = 14): Promise<BankTxn[]> {
  const db = await getDb();
  const n = Math.max(1, Math.min(36, Math.trunc(months))); // interpolated below — keep it an int
  return db.getAllAsync<BankTxn>(
    `SELECT * FROM transactions WHERE date >= date('now', 'localtime', '-${n} months') ORDER BY date;`
  );
}

/**
 * The account's balance at the START of the period: today's balance minus every
 * flow that has happened since.
 *
 * Measured, not inferred. The ledger used to back-compute this from the
 * projection, which produced a number that could go negative while the account
 * had never been overdrawn — it wasn't a balance at all, just an algebraic
 * leftover. Anchoring on a real starting balance also means the projection
 * stops double-counting: everything in the period is applied exactly once, to a
 * figure from before any of it happened.
 */
export async function getPeriodStartBalance(accountId: string, periodStart: string): Promise<number | null> {
  const db = await getDb();
  const acct = await db.getFirstAsync<{ balance: number | null }>(
    'SELECT balance FROM accounts WHERE id=?;', [accountId]
  );
  if (!acct) return null;
  // Plaid sign: + = money OUT. Net effect on the balance is the negation.
  const row = await db.getFirstAsync<{ net: number | null }>(
    `SELECT COALESCE(SUM(-amount), 0) net FROM transactions
     WHERE accountId=? AND date >= ? AND date <= date('now', 'localtime');`,
    [accountId, periodStart]
  );
  return Math.round(((acct.balance ?? 0) - (row?.net ?? 0)) * 100) / 100;
}

export async function getBankTxns(limit = 40): Promise<BankTxn[]> {
  const db = await getDb();
  return db.getAllAsync<BankTxn>('SELECT * FROM transactions ORDER BY pending DESC, date DESC, id DESC LIMIT ?;', [limit]);
}

/** Every synced transaction on one account (pending first) — powers the
 *  card/account drill-down. */
export async function getAccountTransactions(accountId: string, limit = 80): Promise<BankTxn[]> {
  const db = await getDb();
  return db.getAllAsync<BankTxn>(
    'SELECT * FROM transactions WHERE accountId=? ORDER BY pending DESC, date DESC, id DESC LIMIT ?;',
    [accountId, limit]
  );
}

/**
 * Drop pending rows the bank has clearly resolved without telling us.
 *
 * A card authorisation posts or falls off within days. Plaid reports the
 * resolution either as a posted transaction carrying pending_transaction_id, or
 * as an id in the sync `removed` array — but the sync cursor advances server-
 * side the moment a delta is fetched, so any delta the app failed to store is
 * gone for good and its removals never arrive. That leaves a pending charge
 * pinned to the top of the list forever, showing money that isn't owed.
 *
 * 14 days is well past any real authorisation hold, so anything older is an
 * orphan. Cheap, self-healing, and only ever deletes rows still marked pending.
 */
export async function pruneStalePending(days = 14): Promise<number> {
  const db = await getDb();
  const n = Math.max(1, Math.min(120, Math.trunc(days))); // interpolated below — keep it an int
  const stale = await db.getAllAsync<{ id: string }>(
    `SELECT id FROM transactions WHERE pending=1 AND date < date('now', 'localtime', '-${n} days');`
  );
  if (stale.length === 0) return 0;
  const ph = stale.map(() => '?').join(',');
  await db.runAsync(`DELETE FROM transactions WHERE id IN (${ph});`, stale.map((r) => r.id));
  return stale.length;
}

/** The month a transaction counts toward: its override, else its own date. */
export const effectiveMonth = (t: { budgetMonth?: string | null; date: string }): string =>
  t.budgetMonth ?? t.date.slice(0, 7);

/** Shift a transaction into a different budget month (or back to its own date
 *  with null). A budget month effectively starts at payday, so a purchase made
 *  after the paycheck lands but before the 1st belongs to the NEW month. */
export async function setTxnBudgetMonth(id: string, month: string | null) {
  const db = await getDb();
  await db.runAsync('UPDATE transactions SET budgetMonth=? WHERE id=?;', [month, id]);
}

// User assigns a spending envelope by hand → pin it, and it's spend (not a bill).
// Also records a rule so the same payee lands there next time, and after a re-link.
export async function setTxnEnvelope(id: string, envelopeId: string | null) {
  const db = await getDb();
  const t = await db.getFirstAsync<BankTxn>('SELECT * FROM transactions WHERE id=?;', [id]);
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    await txn.runAsync('UPDATE transactions SET envelopeId=?, excluded=0, pinned=1 WHERE id=?;', [envelopeId, id]);
    if (t) await putTxnRule(txn, payeeOf(t), envelopeId, false);
  }), 'setTxnEnvelope');
  await recategorize(); // fan the new rule out to this payee's other transactions
}

// User marks a transaction as a bill/necessity (or unmarks it). When excluded it
// leaves every spending envelope and never counts toward discretionary spend.
export async function setTxnExcluded(id: string, excluded: boolean) {
  const db = await getDb();
  const t = await db.getFirstAsync<BankTxn>('SELECT * FROM transactions WHERE id=?;', [id]);
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    if (excluded) {
      await txn.runAsync('UPDATE transactions SET excluded=1, envelopeId=NULL, pinned=1 WHERE id=?;', [id]);
    } else {
      await txn.runAsync('UPDATE transactions SET excluded=0, pinned=1 WHERE id=?;', [id]);
    }
    // Un-excluding is an explicit "this IS spend" — recorded so the transfer
    // heuristics below don't just re-exclude it on the next sync.
    if (t) await putTxnRule(txn, payeeOf(t), excluded ? null : (t.envelopeId ?? null), excluded);
  }), 'setTxnExcluded');
  await recategorize();
}

/** Average monthly spend per envelope over the last ~6 months of synced
 *  transactions (spend only). Drives the Budget Planner's suggestions. */
export async function getAvgMonthlySpendByCategory(): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ envelopeId: string; month: string; amount: number }>(
    `SELECT envelopeId, COALESCE(budgetMonth, strftime('%Y-%m', date)) month, amount FROM transactions
     WHERE envelopeId IS NOT NULL AND excluded=0 AND amount > 0 AND date >= date('now', 'localtime', '-6 months');`
  );
  if (rows.length === 0) return {};
  const months = new Set(rows.map((r) => r.month));
  const span = Math.max(1, months.size);
  const totals: Record<string, number> = {};
  for (const r of rows) totals[r.envelopeId] = (totals[r.envelopeId] ?? 0) + r.amount;
  const avg: Record<string, number> = {};
  for (const [k, v] of Object.entries(totals)) avg[k] = v / span;
  return avg;
}

/** Batch-set envelope budgets (used when applying a strategy). */
export async function setCategoryLimits(limits: Record<string, number>) {
  const db = await getDb();
  await serializeWrite(() => db.withExclusiveTransactionAsync(async (txn) => {
    for (const [id, limit] of Object.entries(limits)) {
      await txn.runAsync('UPDATE categories SET monthlyLimit=? WHERE id=?;', [limit, id]);
    }
  }), 'setCategoryLimits');
}

/** Spend per envelope from synced transactions this month (spend = amount > 0). */
export async function getSyncedSpendByCategory(period: BudgetPeriod): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = await db.getAllAsync<{ envelopeId: string; total: number }>(
    `SELECT envelopeId, SUM(amount) total FROM transactions
     WHERE envelopeId IS NOT NULL AND excluded=0 AND amount > 0
       AND ( (budgetMonth IS NOT NULL AND budgetMonth = ?)
          OR (budgetMonth IS NULL AND date BETWEEN ? AND ?) )
     GROUP BY envelopeId;`,
    [period.key, period.start, period.end]
  );
  return Object.fromEntries(rows.map((r) => [r.envelopeId, r.total]));
}

// ---------- profile / onboarding ----------
async function putSetting(key: string, value: string) {
  const db = await getDb();
  await db.runAsync(
    'INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value;',
    [key, value]
  );
}

export async function isOnboarded(): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='onboarded';");
  return row?.value === 'true';
}

export async function setOnboarded(v: boolean) {
  await putSetting('onboarded', v ? 'true' : 'false');
}

export async function getProfile(): Promise<Profile | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>("SELECT value FROM settings WHERE key='profile';");
  return row ? (JSON.parse(row.value) as Profile) : null;
}

export async function setProfile(p: Profile) {
  await putSetting('profile', JSON.stringify(p));
}

/** Clear all user-facing demo data. Called when onboarding finishes. */
export async function wipeDemoData() {
  const db = await getDb();
  await db.execAsync(`
    DELETE FROM categories;
    DELETE FROM txns;
    DELETE FROM recurring;
    DELETE FROM goals;
    DELETE FROM income;
    DELETE FROM accounts;
    UPDATE settings SET value='0' WHERE key='savingsTransfer';
  `);
}
