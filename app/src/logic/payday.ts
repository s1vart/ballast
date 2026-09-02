// Figuring out when the user actually gets paid, from what actually landed.
//
// Modeling payday as "day 1 of every calendar month" is wrong in a way that
// matters. When the 1st falls on a weekend, payroll lands on the preceding
// business day — which is in the PREVIOUS calendar month. August 2026 is the
// clean example: Aug 1 is a Saturday, so August's pay arrives Fri Jul 31 and
// September's arrives Sep 1. Calendar August contains zero paycheck deposits,
// and July contains two. Any fixed "one paycheck per month" model gets both
// months wrong.
//
// So: detect real deposits from the transaction feed, and only predict forward
// for paydays that haven't happened yet. Detecting also solves split direct
// deposits for free — if payroll splits between checking and a brokerage, the
// deposit we observe in checking IS the checking portion, with no configuration.
//
// Pure functions — no DB, unit-testable.

export interface IncomeTxn {
  id: string;
  accountId: string | null;
  name: string | null;
  merchant: string | null;
  amount: number;  // Plaid sign: + = money OUT, - = money IN
  date: string;    // YYYY-MM-DD
  pfc: string | null;
}

export interface IncomeEvent {
  day: number;      // day-of-month within the month being projected
  amount: number;   // positive = money arriving
  observed: boolean; // true = already landed, false = predicted
}

export interface PaycheckPattern {
  key: string;        // normalized payer
  label: string;      // payer as last seen
  amount: number;     // median deposit — the amount reaching THIS account
  nominalDay: number; // day-of-month payroll targets
  dates: string[];    // every observed deposit date, ascending
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

const parse = (iso: string): Date => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d); // local midnight — avoids UTC date-shifting
};

const iso = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export const daysInMonth = (year: number, month1: number): number =>
  new Date(year, month1, 0).getDate();

/** Most frequent value; ties break toward the earlier day. */
function mode(xs: number[]): number {
  const counts = new Map<number, number>();
  for (const x of xs) counts.set(x, (counts.get(x) ?? 0) + 1);
  let best = xs[0], bestN = 0;
  for (const [v, n] of [...counts].sort((a, b) => a[0] - b[0])) if (n > bestN) { best = v; bestN = n; }
  return best;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * The day-of-month payroll is aiming at, given one actual deposit date.
 *
 * A deposit in the last few days of a month is almost certainly the NEXT
 * month's payroll arriving early because the 1st landed on a weekend — so it
 * reports as day 1, not day 30/31. Without this, a Jul 31 deposit would drag
 * the inferred payday from "the 1st" toward "the end of the month".
 */
export function nominalDayOf(dateISO: string): number {
  const d = parse(dateISO);
  const dim = daysInMonth(d.getFullYear(), d.getMonth() + 1);
  return d.getDate() >= dim - 2 ? 1 : d.getDate();
}

/** Payroll never lands on a weekend: Saturday pays Friday, Sunday pays Friday. */
export function shiftToBusinessDay(d: Date): Date {
  const out = new Date(d);
  if (out.getDay() === 6) out.setDate(out.getDate() - 1); // Sat -> Fri
  else if (out.getDay() === 0) out.setDate(out.getDate() - 2); // Sun -> Fri
  return out;
}

/**
 * Recurring deposits into one account, grouped by payer.
 *
 * `accountId` scopes this to a single account on purpose — pass the checking
 * account and the detected amount is the checking share of a split deposit.
 */
export function detectPaychecks(txns: IncomeTxn[], accountId: string | null): PaycheckPattern[] {
  const groups = new Map<string, { label: string; amounts: number[]; dates: string[] }>();
  for (const t of txns) {
    if (t.amount >= 0) continue;                       // money OUT — not income
    if (accountId && t.accountId !== accountId) continue;
    if (t.pfc && t.pfc !== 'INCOME') continue;         // untagged is fine; wrongly tagged is not
    const label = (t.merchant || t.name || '').trim();
    const key = norm(label);
    if (key.length < 3) continue;
    const g = groups.get(key) ?? { label, amounts: [], dates: [] };
    g.amounts.push(Math.abs(t.amount));
    g.dates.push(t.date);
    groups.set(key, g);
  }

  const out: PaycheckPattern[] = [];
  for (const [key, g] of groups) {
    const months = new Set(g.dates.map((d) => d.slice(0, 7)));
    if (g.amounts.length < 2 || months.size < 2) continue; // one-offs aren't a paycheck
    out.push({
      key,
      label: g.label,
      amount: Math.round(median(g.amounts) * 100) / 100,
      // MODE, not median. Semi-monthly payroll alternates 15 and 1, and the
      // median of that lands on 8 — a day no paycheck ever arrives, producing a
      // phantom prediction every period. The mode picks a day that actually
      // occurs. (Semi-monthly still reports only its dominant day; the observed
      // deposits carry the rest, so nothing is invented.)
      nominalDay: mode(g.dates.map(nominalDayOf)),
      dates: [...g.dates].sort(),
    });
  }
  return out.sort((a, b) => b.amount - a.amount);
}

/**
 * Which account payroll actually lands in.
 *
 * "The first account whose subtype contains 'checking'" is not good enough once
 * a brokerage is linked — Schwab and Robinhood both ship a checking account, so
 * the pick becomes a coin flip between the real one and a $0 placeholder. Since
 * that account anchors the whole projection, choose the one that demonstrably
 * receives the biggest recurring deposit instead of guessing by name.
 *
 * Returns null when no account shows a paycheck pattern; caller should fall back.
 */
export function primaryPayAccountId(txns: IncomeTxn[]): string | null {
  const ids = [...new Set(txns.map((t) => t.accountId).filter((x): x is string => !!x))];
  let best: { id: string; amount: number } | null = null;
  for (const id of ids) {
    const p = detectPaychecks(txns, id)[0];
    if (p && (!best || p.amount > best.amount)) best = { id, amount: p.amount };
  }
  return best?.id ?? null;
}

/**
 * The dates a given nominal payday actually produces inside one calendar month.
 *
 * Checks this month's target AND next month's, because next month's can shift
 * back across the boundary. Returns [] for a month whose pay all landed early —
 * which is the correct answer, not a bug.
 */
export function predictedPaydays(nominalDay: number, year: number, month1: number): string[] {
  const hits: string[] = [];
  for (const offset of [0, 1]) {
    const y = month1 + offset > 12 ? year + 1 : year;
    const m = ((month1 + offset - 1) % 12) + 1;
    const day = Math.min(nominalDay, daysInMonth(y, m));
    const shifted = shiftToBusinessDay(new Date(y, m - 1, day));
    if (shifted.getFullYear() === year && shifted.getMonth() + 1 === month1) hits.push(iso(shifted));
  }
  return hits;
}

export interface PaycheckLeg {
  accountId: string | null;
  amount: number;  // positive = money arriving
  label: string;
}

// Money the account generated rather than money that arrived from outside.
const LEG_NOISE_RE = /interest|dividend|cash ?back|reward|\bshares?\b|\bsold\b/i;

const legDayDiff = (a: string, b: string): number =>
  Math.abs(parse(a).getTime() - parse(b).getTime()) / 86_400_000;

/**
 * Every leg of the paycheck on the given paydays, across ALL accounts.
 *
 * Payroll can split: some to checking, some to savings, some straight into a
 * brokerage. Scoping detection to the checking account (which the projection
 * needs, since only that part is spendable) therefore understates real
 * take-home — here it reported $2,406.83 against an actual $4,906.83.
 *
 * Excluded: internal transfers between the user's own accounts, inflows to
 * credit cards (those are card payments, not income), and interest/dividend
 * drip. What's left is money that genuinely entered from outside.
 *
 * `settlesApart` marks accounts whose transactions are dated by a DIFFERENT
 * reporting system than the one the paydays came from — in practice a
 * brokerage, which reports through Plaid's investments product rather than
 * transactions/sync and stamps its own settlement date. Requiring those to
 * match a payday exactly is a coin flip on whether the brokerage settled the
 * same day: the $1,500 Robinhood leg of a $4,906.83 paycheck vanished from
 * take-home whenever it landed a day late, while both Capital One legs — same
 * product, same clock — matched every time. Those accounts get a few days'
 * tolerance; everything sharing the paydays' own clock still needs an exact hit.
 */
export function paycheckLegsOn(
  dates: string[],
  txns: IncomeTxn[],
  opts: {
    isTransfer?: (t: IncomeTxn) => boolean;
    isLiability?: (accountId: string | null) => boolean;
    settlesApart?: (accountId: string | null) => boolean;
    windowDays?: number;
  } = {}
): { total: number; legs: PaycheckLeg[] } {
  const days = new Set(dates);
  const windowDays = opts.windowDays ?? 2;
  // Symmetric on purpose: a brokerage can stamp the deposit either side of the
  // day payroll left, depending on when its ACH batch settles.
  const onPayday = (t: IncomeTxn): boolean =>
    days.has(t.date) ||
    (!!opts.settlesApart?.(t.accountId) && dates.some((d) => legDayDiff(d, t.date) <= windowDays));

  const legs: PaycheckLeg[] = [];
  for (const t of txns) {
    if (t.amount >= 0 || !onPayday(t)) continue;
    if (opts.isTransfer?.(t)) continue;                       // moved between own accounts
    if (opts.isLiability?.(t.accountId)) continue;            // paying off a card
    const label = (t.merchant || t.name || '').trim();
    if (LEG_NOISE_RE.test(label)) continue;
    legs.push({ accountId: t.accountId, amount: Math.abs(t.amount), label });
  }
  legs.sort((a, b) => b.amount - a.amount);
  return { total: Math.round(legs.reduce((s, l) => s + l.amount, 0) * 100) / 100, legs };
}

/**
 * Income events for a payday-to-payday period.
 *
 * The calendar-month version below can't express August 2026, whose pay landed
 * Jul 31 — it reports no income for a month the user is very much being paid
 * for. A period opens ON its paycheck, so that paycheck is the period's income.
 *
 * `day` is the day-of-month, used by the trajectory chart. An event dated
 * before the period's own month (the early paycheck) is reported as day 1: it
 * has already happened, and the trajectory anchors on today, so it only affects
 * the backward walk — putting it on the 31st would draw it as still to come.
 */
export function incomeEventsForPeriod(
  pattern: PaycheckPattern | null,
  txns: IncomeTxn[],
  accountId: string | null,
  period: { start: string; end: string; key: string }
): IncomeEvent[] {
  if (!pattern) return [];

  const hits = txns
    .filter((t) => t.amount < 0 && t.date >= period.start && t.date <= period.end)
    .filter((t) => !accountId || t.accountId === accountId)
    .filter((t) => norm((t.merchant || t.name || '').trim()) === pattern.key);

  const observed = hits.map((t) => ({
    day: t.date.slice(0, 7) === period.key ? parse(t.date).getDate() : 1,
    amount: Math.abs(t.amount),
    observed: true,
  }));

  // Dedup on DATE, not day-of-month. An early paycheck is reported as day 1
  // (it falls in the previous calendar month) while its prediction carries the
  // real day — 31 — so comparing days treated one paycheck as two.
  const seenDates = hits.map((t) => t.date);
  const daysApart = (a: string, b: string) =>
    Math.abs(parse(a).getTime() - parse(b).getTime()) / 86_400_000;
  // Generate candidates for every month the period TOUCHES, not just the month
  // its key names. A period that opens on an early paycheck starts in the
  // previous calendar month, so keying off period.key alone meant it could
  // never predict its own opening paycheck — precisely the case this function
  // exists to handle.
  const months = new Set([period.start.slice(0, 7), period.key, period.end.slice(0, 7)]);
  const predicted = [...months]
    .flatMap((m) => {
      const [y, mo] = m.split('-').map(Number);
      return predictedPaydays(pattern.nominalDay, y, mo);
    })
    .filter((d, i, a) => a.indexOf(d) === i)
    .filter((d) => d >= period.start && d <= period.end)
    .filter((d) => !seenDates.some((s) => daysApart(s, d) <= 2))
    .map((d) => ({
      day: d.slice(0, 7) === period.key ? parse(d).getDate() : 1,
      amount: pattern.amount,
      observed: false,
    }));

  return [...observed, ...predicted].sort((a, b) => a.day - b.day);
}

/**
 * Income events for one calendar month: what already landed (at its real date
 * and real amount) plus what's still expected.
 *
 * Observed events are kept even though they're already in today's balance — the
 * trajectory anchors on today and walks backward through them to draw the
 * earlier part of the curve. Dropping them would bend the chart's history.
 */
export function incomeEventsForMonth(
  pattern: PaycheckPattern | null,
  txns: IncomeTxn[],
  accountId: string | null,
  year: number,
  month1: number
): IncomeEvent[] {
  if (!pattern) return [];
  const prefix = `${year}-${String(month1).padStart(2, '0')}`;

  const observed = txns
    .filter((t) => t.amount < 0 && t.date.startsWith(prefix))
    .filter((t) => !accountId || t.accountId === accountId)
    .filter((t) => norm((t.merchant || t.name || '').trim()) === pattern.key)
    .map((t) => ({ day: parse(t.date).getDate(), amount: Math.abs(t.amount), observed: true }));

  const seen = new Set(observed.map((e) => e.day));
  const predicted = predictedPaydays(pattern.nominalDay, year, month1)
    .map((d) => parse(d).getDate())
    // A predicted payday within a couple of days of one we actually saw is the
    // same paycheck, drifted — not a second one.
    .filter((day) => ![...seen].some((s) => Math.abs(s - day) <= 2))
    .map((day) => ({ day, amount: pattern.amount, observed: false }));

  return [...observed, ...predicted].sort((a, b) => a.day - b.day);
}
