// Pure money math — no I/O, unit-testable.

import type { IncomeEvent } from './payday';

export interface PaycheckConfig {
  grossAnnual: number;
  contribPct: number; // 401(k) employee %
  matchPct: number;   // employer match %
  taxPct: number;     // effective tax + FICA %, applied after 401(k) deferral
}

export interface PaycheckBreakdown {
  grossMonthly: number;
  contrib: number;
  match: number;
  taxes: number;
  net: number;          // monthly take-home
  annual401k: number;   // employee + match, yearly
}

export function paycheck(cfg: PaycheckConfig): PaycheckBreakdown {
  const grossMonthly = cfg.grossAnnual / 12;
  const contrib = (grossMonthly * cfg.contribPct) / 100;
  const match = (grossMonthly * cfg.matchPct) / 100;
  const taxes = (grossMonthly - contrib) * (cfg.taxPct / 100);
  const net = grossMonthly - contrib - taxes;
  return { grossMonthly, contrib, match, taxes, net, annual401k: (contrib + match) * 12 };
}

export interface Recurring {
  id: string;
  name: string;
  category: string;
  kind: 'bill' | 'subscription'; // bill = necessity/need; subscription = recurring want (Netflix, Prime)
  amount: number;
  dayOfMonth: number;
  cadence: 'monthly' | 'yearly';
  month: number | null; // 1–12: the month a yearly bill is due; null for monthly
  sourceKey: string | null; // normalized merchant; when set, amount/day track real charges
}

/** The recurring bills that actually hit in a given 1-based month: every monthly
 *  bill, plus yearly bills whose due month matches. Keeps projections and the
 *  "Upcoming this month" list from counting a yearly charge in the wrong months. */
export function billsForMonth(bills: Recurring[], month1: number): Recurring[] {
  return bills.filter((b) => b.cadence !== 'yearly' || b.month === month1);
}

/**
 * The subset a cash-flow projection may subtract on its own.
 *
 * Subscriptions are deliberately left out. Their real charges are pinned into
 * the "Subscriptions" envelope (see db.ts), so the money is already inside the
 * variable-budget total — subtracting them here as well took the same Netflix
 * charge out of checking twice, once as a bill and once as envelope spend.
 * Anything that reports what a period COSTS (the Upcoming list, the
 * subscriptions rundown) still wants billsForMonth; only the ledger wants this.
 */
export function projectableBills(bills: Recurring[], month1: number): Recurring[] {
  return billsForMonth(bills, month1).filter((b) => b.kind !== 'subscription');
}

export interface ProjectionInput {
  startingBalance: number;   // checking balance today
  netMonthly: number;        // take-home
  bills: number;             // Σ recurring
  variableBudget: number;    // Σ category limits
  savingsTransfer: number;   // monthly transfer out to goals/savings
}

/**
 * The signature calculation: where the month ends up.
 *
 * Must be derived from the trajectory, not computed independently. The obvious
 * formula — `startingBalance + netMonthly - bills - variableBudget` — is only
 * right on the 1st. `startingBalance` is TODAY's balance, so anything that has
 * already happened this month is baked into it: a paycheck already received gets
 * added a second time, bills already paid get subtracted a second time, and the
 * whole month's variable budget is taken off even though most of it has already
 * been spent. The trajectory anchors on today and only walks the days that are
 * left, so its final point is the one true answer.
 */
export function projectEndOfMonth(
  p: ProjectionInput,
  bills: Recurring[],
  daysInMonth: number,
  today: number,
  income?: IncomeEvent[]
): number {
  const points = monthTrajectory(p, bills, daysInMonth, today, income);
  return points[points.length - 1]?.balance ?? p.startingBalance;
}

export interface TrajectoryPoint {
  day: number;      // 1..daysInMonth
  balance: number;
}

/**
 * Daily balance trajectory for the current month (drives the Home chart).
 * Model: each bill hits its dayOfMonth; variable spend accrues evenly; savings
 * transfer leaves on the 1st. `today` anchors the curve, so
 * balance(today) === startingBalance and only future days are projected.
 *
 * `income` carries the month's real paydays (see logic/payday.ts) — which may be
 * two, or none, depending on where weekends fall. Omit it and the old
 * one-paycheck-on-the-1st assumption applies, which is only right for someone
 * actually paid on the 1st of every month.
 */
export function monthTrajectory(
  p: ProjectionInput,
  bills: Recurring[],
  daysInMonth: number,
  today: number,
  income?: IncomeEvent[]
): TrajectoryPoint[] {
  const dailyVariable = p.variableBudget / daysInMonth;
  const delta = (day: number): number => {
    let d = -dailyVariable;
    if (income) {
      for (const e of income) if (e.day === day) d += e.amount;
    } else if (day === 1) {
      d += p.netMonthly;
    }
    if (day === 1) d -= p.savingsTransfer; // savings sweep on the 1st
    for (const b of bills) if (b.dayOfMonth === day) d -= b.amount;
    return d;
  };
  // Walk backward from today to day 1, then forward to month end.
  const balances = new Array<number>(daysInMonth + 1);
  balances[today] = p.startingBalance;
  for (let day = today - 1; day >= 1; day--) balances[day] = balances[day + 1] - delta(day + 1);
  for (let day = today + 1; day <= daysInMonth; day++) balances[day] = balances[day - 1] + delta(day);
  return Array.from({ length: daysInMonth }, (_, i) => ({ day: i + 1, balance: balances[i + 1] }));
}

/** "12 days to go" etc. */
export function daysLeftInMonth(now: Date): number {
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  return daysInMonth - now.getDate();
}
