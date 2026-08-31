import type { Goal } from '../db';
import type { Account } from '../types';
// Explicit .ts on the value import: node:test resolves ESM strictly, and its
// type-stripping can't tell a type from a value inside one import clause — so
// the type comes in separately via `import type`, which erases cleanly.
import { contributionFor } from './recurringTransfers.ts';
import type { RecurringTransfer } from './recurringTransfers';

/** Whole months from `today` to a YYYY-MM(-DD) target, at least 1. */
export function monthsUntil(iso: string, today: Date): number {
  const [y, m] = iso.split('-').map(Number);
  if (!y || !m) return 1;
  const months = (y - today.getFullYear()) * 12 + (m - (today.getMonth() + 1));
  return Math.max(1, months);
}

/** Monthly amount needed to reach `target` from `current` by `iso`. */
export function requiredMonthly(target: number, current: number, iso: string, today: Date): number {
  const remaining = Math.max(0, target - current);
  return Math.ceil(remaining / monthsUntil(iso, today));
}

/**
 * A goal's effective "saved so far".
 *
 * Two modes, because they answer different questions:
 *  - 'balance'       — what the account is worth. Right for an emergency fund.
 *  - 'contributions' — what the user has PUT IN this tax year. Right for a Roth
 *                      IRA, where the $7,500 cap is on contributions: market
 *                      growth and a prior-year balance are not progress toward
 *                      it, and counting them makes a goal look complete when
 *                      the user still has room to contribute.
 *
 * Contribution mode sums external deposits into the account for the calendar
 * (tax) year, excluding growth, dividends and internal reshuffling.
 */
export function goalCurrent(
  goal: Goal,
  accounts: Account[],
  deposits: DepositTxn[] = [],
  today: Date = new Date()
): number {
  const accountId = resolveGoalAccountId(goal, accounts);
  if (goal.trackMode === 'contributions') {
    if (!accountId) return goal.current;
    const year = String(today.getFullYear());
    let sum = 0;
    for (const t of deposits) {
      if (t.accountId !== accountId || t.amount >= 0) continue;
      if (!t.date.startsWith(year)) continue;
      if (NOISE_RE.test(`${t.name ?? ''} ${t.merchant ?? ''}`)) continue;
      sum += Math.abs(t.amount);
    }
    return Math.round(sum * 100) / 100;
  }
  if (accountId) return accounts.find((a) => a.id === accountId)?.balance ?? 0;
  return goal.current;
}

/**
 * The account a goal actually tracks.
 *
 * Falls back to matching the goal's name against the account's when the link is
 * unset — "Roth IRA" resolves to "Robinhood Roth IRA". Without this, an unlinked
 * goal has no evidence about where its money comes from, and the ledger defaults
 * to assuming checking funds it: the Roth kept deducting $1,500 from checking
 * for money that arrives at a brokerage and never passes through it.
 */
export function resolveGoalAccountId(
  goal: { accountId: string | null; name: string },
  accounts: Array<{ id: string; name: string; nickname?: string | null }>
): string | null {
  if (goal.accountId) return goal.accountId;
  const want = goal.name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (want.length < 4) return null;
  const hit = accounts.find((a) => {
    const have = `${a.nickname ?? ''} ${a.name}`.toLowerCase().replace(/[^a-z0-9]/g, '');
    return have.includes(want) || want.includes(have);
  });
  return hit?.id ?? null;
}

export interface DepositTxn {
  accountId: string | null;
  amount: number; // Plaid sign: + = money OUT, - = money IN
  date: string;   // YYYY-MM-DD
  name?: string | null;
  merchant?: string | null;
}

// Inflows that are the account working, not the user contributing. Savings
// accounts drip interest and brokerages drip dividends every single month —
// counting those made a goal's "monthly contribution" read as $2.10 of interest
// instead of the user's actual $400 transfer. "shares" catches trade activity:
// sale proceeds land as an inflow, but selling a position isn't contributing —
// the money was already in the account, as stock.
const NOISE_RE = /interest|dividend|cash ?back|reward|\bshares?\b/i;

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * What the user is actually putting into the goal's account each month.
 *
 * When a goal is linked to an account this beats matching recurring transfers by
 * payee name: the deposits into that account ARE the contributions, with no
 * warm-up period and no dependence on how the bank labels the transfer.
 *
 * Two rules keep the number honest:
 *  - interest/dividend/reward drip is excluded (see NOISE_RE);
 *  - the sample is the last 3 COMPLETE months, zero-filled — a month with no
 *    deposit is a real $0, not a gap to skip. Skipping empty months froze the
 *    rate at whatever the last active month happened to be. Bounded by the
 *    first month a deposit was ever seen, so a freshly linked account isn't
 *    punished for history it never had.
 *
 * Returns null when there's nothing to measure — the caller falls back.
 */
export function monthlyDepositsInto(accountId: string, txns: DepositTxn[], today: Date): number | null {
  const byMonth = new Map<string, number>();
  for (const t of txns) {
    if (t.accountId !== accountId || t.amount >= 0) continue; // inflows only
    if (NOISE_RE.test(`${t.name ?? ''} ${t.merchant ?? ''}`)) continue;
    const m = t.date.slice(0, 7);
    byMonth.set(m, (byMonth.get(m) ?? 0) + Math.abs(t.amount));
  }
  if (byMonth.size === 0) return null;

  const key = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const thisMonth = key(today);
  const firstSeen = [...byMonth.keys()].sort()[0];

  const sample: number[] = [];
  for (let back = 3; back >= 1; back--) {
    const m = key(new Date(today.getFullYear(), today.getMonth() - back, 1));
    if (m < firstSeen || m >= thisMonth) continue;
    sample.push(byMonth.get(m) ?? 0);
  }
  // Only history is the in-progress month (fresh link, first-ever deposit):
  // use what's landed so far rather than reporting nothing.
  if (sample.length === 0) {
    const cur = byMonth.get(thisMonth) ?? 0;
    return cur > 0 ? Math.round(cur * 100) / 100 : null;
  }
  return Math.round(median(sample) * 100) / 100;
}

/**
 * A goal's effective monthly contribution, following the three modes the goal
 * editor actually offers:
 *
 *   targetDate set      -> "by date": the amount needed to arrive on time.
 *   contributionKey set -> "auto": track reality. Real deposits into the linked
 *                          account when there are any, else the named recurring
 *                          transfer that was picked.
 *   neither             -> "amount": the number the user typed. It wins.
 *
 * Measurement must NOT outrank a typed amount. It did briefly, and the effect
 * was that editing the amount saved fine and then appeared to do nothing —
 * the measured figure silently replaced it on screen.
 */
export function goalMonthly(
  goal: Goal,
  current: number,
  transfers: RecurringTransfer[],
  today: Date,
  deposits: DepositTxn[] = []
): number {
  if (goal.targetDate) return requiredMonthly(goal.target, current, goal.targetDate, today);
  if (goal.contributionKey) {
    const acct = goal.accountId; // resolution happens in the caller for display consistency
    if (acct) {
      const measured = monthlyDepositsInto(acct, deposits, today);
      if (measured !== null) return measured;
    }
    return contributionFor(goal.contributionKey, transfers) ?? 0;
  }
  return goal.monthly;
}
