// Detecting recurring CHARGES (subscriptions, bills) from the transaction feed.
//
// Mirrors logic/recurringTransfers.ts, which lets a goal track a real recurring
// transfer instead of a number the user typed once. Same idea here: a
// subscription linked to its merchant keeps its amount and due day live, so a
// price rise shows up on its own rather than sitting stale until someone
// notices.
//
// Pure functions — no DB, unit-testable.

// Explicit .ts extension: this is a runtime (not type-only) import, and the
// node:test runner resolves ESM strictly. Metro handles the explicit path fine.
import { normName } from './merchants.ts';

export interface ChargeTxn {
  name: string | null;
  merchant: string | null;
  amount: number; // Plaid sign: + = money OUT
  date: string;   // YYYY-MM-DD
}

export interface RecurringCharge {
  key: string;                        // normalized merchant — the stable link id
  label: string;                      // merchant as last seen
  amount: number;                     // most recent charge (what it costs NOW)
  typicalAmount: number;              // median — resistant to a one-off spike
  dayOfMonth: number;                 // most common charge day
  cadence: 'monthly' | 'yearly';
  month: number | null;               // 1-12 for yearly, else null
  lastSeen: string;                   // date of the most recent charge
  count: number;                      // how many charges observed
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const mode = (xs: number[]): number => {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = xs[0], bestN = 0;
  for (const [v, n] of counts) if (n > bestN) { best = v; bestN = n; }
  return best;
};

const monthsBetween = (a: string, b: string): number => {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return Math.abs((by - ay) * 12 + (bm - am));
};

/**
 * Is this merchant charging a consistent price, or just a shop visited often?
 *
 * Name repetition alone is useless — Costco every other week is not a
 * subscription. A real one bills the same amount each period, allowing for the
 * occasional price change. So: the same exact amount must recur, or (for a
 * merchant seen only twice) the two charges must be close enough that one looks
 * like a price adjustment rather than two unrelated purchases.
 */
function amountsAreConsistent(amounts: number[]): boolean {
  const counts = new Map<number, number>();
  for (const a of amounts) counts.set(a, (counts.get(a) ?? 0) + 1);
  if ([...counts.values()].some((n) => n >= 2)) return true;

  if (amounts.length === 2) {
    const [lo, hi] = [...amounts].sort((a, b) => a - b);
    return lo > 0 && hi / lo <= 1.15; // within 15% — a price rise, not a different purchase
  }
  return false;
}

/**
 * Charges that repeat on a monthly or yearly rhythm AT a consistent price.
 *
 * Requires 2+ occurrences in distinct months, same as transfer detection — one
 * charge is a purchase, not a subscription. Monthly is inferred when successive
 * charges are ~1 month apart; yearly when they're ~12.
 */
export function detectRecurringCharges(txns: ChargeTxn[]): RecurringCharge[] {
  const groups = new Map<string, { label: string; amounts: number[]; dates: string[] }>();
  for (const t of txns) {
    if (t.amount <= 0) continue; // money OUT only
    const label = (t.merchant || t.name || '').trim();
    const key = normName(label);
    if (key.length < 3) continue;
    const g = groups.get(key) ?? { label, amounts: [], dates: [] };
    g.amounts.push(t.amount);
    g.dates.push(t.date);
    groups.set(key, g);
  }

  const out: RecurringCharge[] = [];
  for (const [key, g] of groups) {
    const dates = [...g.dates].sort();
    const months = new Set(dates.map((d) => d.slice(0, 7)));
    if (dates.length < 2 || months.size < 2) continue;
    if (!amountsAreConsistent(g.amounts)) continue; // a frequented shop, not a subscription

    // Typical gap between consecutive charges decides the cadence.
    const gaps: number[] = [];
    for (let i = 1; i < dates.length; i++) gaps.push(monthsBetween(dates[i - 1], dates[i]));
    const gap = median(gaps.filter((n) => n > 0));
    const cadence: 'monthly' | 'yearly' = gap >= 6 ? 'yearly' : 'monthly';

    const lastSeen = dates[dates.length - 1];
    // Current price = the latest charge, UNLESS it's an outlier.
    //
    // Two things have to be true at once: a genuine price rise must show up
    // (59.99 -> 64.99 is the number you now pay), but a one-off purchase from a
    // subscription merchant must NOT become the subscription's cost. Magnitude
    // separates them — an adjustment is a nudge, a stray purchase is a leap.
    // Beyond 25% from the typical charge we keep the typical figure and wait for
    // the new price to repeat before believing it.
    const typical = Math.round(median(g.amounts) * 100) / 100;
    const OUTLIER_RATIO = 1.25;
    const latestIdx = [...g.amounts.keys()].sort((a, b) => (g.dates[a] < g.dates[b] ? 1 : -1))[0];
    const latest = g.amounts[latestIdx];
    const isOutlier = typical > 0 &&
      (latest / typical > OUTLIER_RATIO || typical / latest > OUTLIER_RATIO);
    const recurringIdx = isOutlier ? undefined : latestIdx;
    out.push({
      key,
      label: g.label,
      amount: recurringIdx === undefined ? typical : g.amounts[recurringIdx],
      typicalAmount: typical,
      dayOfMonth: mode(dates.map((d) => Number(d.slice(8, 10)))),
      cadence,
      month: cadence === 'yearly' ? Number(lastSeen.slice(5, 7)) : null,
      lastSeen,
      count: dates.length,
    });
  }
  return out.sort((a, b) => b.amount - a.amount);
}

/** The live figures for a recurring entry linked to a merchant, or null when
 *  the link is unset or the merchant has stopped appearing. */
export function chargeFor(key: string | null | undefined, list: RecurringCharge[]): RecurringCharge | null {
  if (!key) return null;
  return list.find((c) => c.key === key) ?? null;
}
