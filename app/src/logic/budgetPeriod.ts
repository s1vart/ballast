// A budget period runs payday-to-payday, not 1st-to-31st.
//
// The calendar month is the wrong frame for a budget. Money arrives on payday
// and is spent until the next one, so a purchase made after the paycheck lands
// on Jul 31 comes out of August's money, not July's. Worse, a calendar month
// can contain zero paydays (August 2026: pay landed Fri Jul 31 because Aug 1
// was a Saturday, and the next lands Sep 1), which made the paycheck ledger
// show $0 income for a month the user is very much being paid for.
//
// Periods are labelled by the month they predominantly cover, so the Jul 31 →
// Aug 31 period reads as "August".
//
// Pure functions — no DB, unit-testable.

import { predictedPaydays, daysInMonth } from './payday.ts';

export interface BudgetPeriod {
  start: string; // YYYY-MM-DD, inclusive — the payday that opens the period
  end: string;   // YYYY-MM-DD, inclusive — the day before the next payday
  key: string;   // 'YYYY-MM' — stable id, matches the label's month
  label: string; // 'August 2026'
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const iso = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const parse = (s: string): Date => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};

const addDays = (s: string, n: number): string => {
  const d = parse(s);
  d.setDate(d.getDate() + n);
  return iso(d);
};

/** Every payday from `spanMonths` before to `spanMonths` after today, ascending. */
function paydaysAround(nominalDay: number, today: Date, spanMonths = 3): string[] {
  const out: string[] = [];
  for (let off = -spanMonths; off <= spanMonths; off++) {
    const d = new Date(today.getFullYear(), today.getMonth() + off, 1);
    out.push(...predictedPaydays(nominalDay, d.getFullYear(), d.getMonth() + 1));
  }
  return [...new Set(out)].sort();
}

/**
 * The period a date falls in, given the payday rhythm.
 *
 * Labelled by the month covering `start + 3 days`: a paycheck arriving a day or
 * two early (weekend/holiday shift) still opens the month it was meant for,
 * rather than labelling Jul 31 → Aug 31 as "July".
 *
 * `nominalDay` of 1 with no detected pattern degenerates to the calendar month,
 * which is the correct fallback for someone with no synced income yet.
 */
export function budgetPeriodFor(nominalDay: number | null, today: Date): BudgetPeriod {
  if (nominalDay === null) return calendarMonth(today);

  const paydays = paydaysAround(nominalDay, today);
  const t = iso(today);
  const start = [...paydays].reverse().find((p) => p <= t);
  const next = paydays.find((p) => p > t);
  if (!start || !next) return calendarMonth(today);

  const end = addDays(next, -1);
  // Label by the period's MIDPOINT, not start+3.
  //
  // start+3 collides: with payday on the 28th, Feb 28 -> Mar 27 labels "March"
  // (Feb 28 + 3 = Mar 3) and Mar 28 -> Apr 27 also labels "March" (Mar 28 + 3 =
  // Mar 31). Two consecutive periods then share one key while February gets no
  // key at all — and since key is the SQL match for budgetMonth, a transaction
  // moved into that month is counted in both periods or in neither.
  //
  // The midpoint is always inside the month the period predominantly covers, so
  // consecutive periods can never collide.
  const span = Math.round((parse(end).getTime() - parse(start).getTime()) / 86_400_000);
  const labelDate = parse(addDays(start, Math.floor(span / 2)));
  return {
    start,
    end,
    key: `${labelDate.getFullYear()}-${String(labelDate.getMonth() + 1).padStart(2, '0')}`,
    label: `${MONTHS[labelDate.getMonth()]} ${labelDate.getFullYear()}`,
  };
}

/** Plain 1st-to-last-day period — the fallback with no known payday. */
export function calendarMonth(today: Date): BudgetPeriod {
  const y = today.getFullYear();
  const m = today.getMonth() + 1;
  return {
    start: `${y}-${String(m).padStart(2, '0')}-01`,
    end: `${y}-${String(m).padStart(2, '0')}-${String(daysInMonth(y, m)).padStart(2, '0')}`,
    key: `${y}-${String(m).padStart(2, '0')}`,
    label: `${MONTHS[m - 1]} ${y}`,
  };
}

/** Days remaining in the period, counting today. Drives "N days to go". */
export function daysLeftInPeriod(period: BudgetPeriod, today: Date): number {
  const end = parse(period.end).getTime();
  const now = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  return Math.max(0, Math.round((end - now) / 86_400_000) + 1);
}
