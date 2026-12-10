import type { Goal } from '../db';
import type { Account } from '../types';
// Explicit .ts on the value import: node:test resolves ESM strictly, and its
// type-stripping can't tell a type from a value inside one import clause — so
// the type comes in separately via `import type`, which erases cleanly.
import { contributionFor } from './recurringTransfers.ts';
import { isRetirement } from '../types.ts';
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
  const account = accountId ? accounts.find((a) => a.id === accountId) ?? null : null;
  if (goalTrackMode(goal, account) === 'contributions') {
    if (!accountId) return goal.current;
    const year = String(today.getFullYear());
    let sum = 0;
    for (const t of deposits) {
      if (t.accountId !== accountId || t.amount >= 0) continue;
      if (!t.date.startsWith(year)) continue;
      if (!isContribution(t, true)) continue; // totalling what went in: rewards count
      sum += Math.abs(t.amount);
    }
    return Math.round(sum * 100) / 100;
  }
  if (accountId) return account?.balance ?? 0;
  return goal.current;
}

/**
 * What "saved so far" means for this goal, decided by the account it tracks.
 *
 * A retirement account is ALWAYS measured by contributions. This used to be a
 * stored per-goal flag, defaulting to 'balance', kept right by a startup
 * migration and an editor toggle. Three times the Roth goal ended up showing
 * the account's balance anyway — a stored copy of a fact that is fully implied
 * by the account can drift, and every drift looked like a fresh regression.
 * The IRA limit is on contributions; there is no reading of a Roth goal where
 * its balance is the right number, so there is nothing left to store or toggle.
 * The stored flag only matters for everything else (e.g. a taxable brokerage
 * the user wants to measure by deposits).
 */
export function goalTrackMode(
  goal: Pick<Goal, 'trackMode'>,
  account: Account | null | undefined
): 'balance' | 'contributions' {
  if (account && isRetirement(account)) return 'contributions';
  return goal.trackMode === 'contributions' ? 'contributions' : 'balance';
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
  pfcDetailed?: string | null; // investments: "<TYPE>_<SUBTYPE>", e.g. CASH_DEPOSIT
}

// The question is never what a row is CALLED, it is where the money came from.
// Money the account generated on its own is not a contribution; money that
// arrived from outside it is — whatever it is named.
//
// Plaid answers that directly on investment rows via "<TYPE>_<SUBTYPE>", so that
// is consulted first and outranks the name. Getting this from the name alone was
// wrong in a way that quietly cost real money: a Robinhood card sweeps its cash
// back straight into the Roth, those rows are named like rewards, and the name
// filter below threw every one of them away. They are contributions — they count
// against the annual limit exactly like a $1,500 transfer does — so a Roth
// reporting $1,549 of a real $3,149.13 looked like room to spare that wasn't
// there. Over-contributing to an IRA is a 6% penalty per year it stays in.
const YIELD_CODE_RE = /DIVIDEND|INTEREST|CAPITAL_GAIN|REINVEST|\bSELL\b/;
const FUNDING_CODE_RE = /CONTRIBUTION|DEPOSIT|TRANSFER/;

// Fallbacks for rows with no structured type — manual entries, and anything that
// arrived through transactions/sync rather than the investments product. Split in
// two because the two halves are not equally true. Interest, dividends and sale
// proceeds are the account working, always. Cash back is not: it only looks like
// noise when it lands in a CHECKING account, where it is incidental. Swept into a
// Roth it is a deliberate deposit against a capped annual number, so measuring
// contributions must count it — which is why that half is opt-in per caller
// rather than baked into one regex that cannot tell the two cases apart.
// "Contribution" is a regulated word on a retirement account, not a marketing
// one — nothing that isn't a contribution gets labelled with it. So when it
// appears it settles the question outright, ahead of every other term. Robinhood
// labels the card's points sweep "...Rewards Contribution", and matching `reward`
// first threw away a row that had already told us exactly what it was.
const FUNDING_NAME_RE = /\bcontributions?\b/i;
const YIELD_NAME_RE = /interest|dividend|\bshares?\b/i;
const REWARD_NAME_RE = /cash ?back|reward/i;

/** Did this inflow come from OUTSIDE the account?
 *
 *  Plaid's structured type decides whenever it is present. The name is a last
 *  resort, and `rewardsAreFunding` says which way to read a reward there: true
 *  when we are totalling contributions (a swept reward is one), false when we
 *  are estimating a recurring monthly rate (a sporadic reward is not). */
export function isContribution(t: DepositTxn, rewardsAreFunding = false): boolean {
  const code = (t.pfcDetailed ?? '').toUpperCase();
  if (code) {
    if (YIELD_CODE_RE.test(code)) return false;  // the account working
    if (FUNDING_CODE_RE.test(code)) return true; // money arriving, whatever it's called
  }
  const text = `${t.name ?? ''} ${t.merchant ?? ''}`;
  if (FUNDING_NAME_RE.test(text)) return true; // it said so; believe it
  if (YIELD_NAME_RE.test(text)) return false;
  return rewardsAreFunding || !REWARD_NAME_RE.test(text);
}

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
    if (!isContribution(t)) continue;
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
