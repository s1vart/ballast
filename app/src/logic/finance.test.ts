import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectEndOfMonth, monthTrajectory, billsForMonth, projectableBills } from './finance.ts';
import type { ProjectionInput, Recurring } from './finance.ts';
import type { IncomeEvent } from './payday.ts';

const rent: Recurring = {
  id: '1', name: 'Rent', category: 'Housing', kind: 'bill',
  amount: 1500, dayOfMonth: 1, cadence: 'monthly', month: null, sourceKey: null,
};

const base: ProjectionInput = {
  startingBalance: 5000, netMonthly: 4906.83, bills: 1500, variableBudget: 1800, savingsTransfer: 500,
};

const round = (n: number) => Math.round(n * 100) / 100;

test('the projection tracks the date instead of ignoring it', () => {
  // The old formula (startingBalance + netMonthly - bills - variableBudget -
  // savingsTransfer) returned the same number on every day of the month, because
  // it never looked at `today`. It double-counted a paycheck already sitting in
  // the balance.
  const results = [1, 15, 31].map((d) => round(projectEndOfMonth(base, [rent], 31, d)));
  assert.equal(new Set(results).size, 3, 'a different answer on each day');
  assert.ok(results[0] < results[1] && results[1] < results[2],
    'later in the month means less spending left to happen');
});

test('the projected balance equals the end of the chart', () => {
  for (const day of [1, 10, 20, 31]) {
    const traj = monthTrajectory(base, [rent], 31, day);
    assert.equal(
      round(projectEndOfMonth(base, [rent], 31, day)),
      round(traj[traj.length - 1].balance),
      `day ${day}: the number and the chart must agree`
    );
  }
});

test('today is the anchor — the balance is never re-derived', () => {
  const traj = monthTrajectory(base, [rent], 31, 17);
  assert.equal(traj[16].balance, base.startingBalance, 'balance(today) === startingBalance');
});

test('a paycheck already received is not added again', () => {
  // Paid on the 1st, and today is the 20th: the money is already in the balance.
  const received: IncomeEvent[] = [{ day: 1, amount: 3200, observed: true }];
  const withPay = projectEndOfMonth(base, [rent], 31, 20, received);
  const noPay = projectEndOfMonth(base, [rent], 31, 20, []);
  assert.equal(round(withPay), round(noPay),
    'a payday in the past cannot change where the month ends');
});

test('a paycheck still to come is added once', () => {
  const upcoming: IncomeEvent[] = [{ day: 28, amount: 3200, observed: false }];
  const withPay = projectEndOfMonth(base, [rent], 31, 20, upcoming);
  const noPay = projectEndOfMonth(base, [rent], 31, 20, []);
  assert.equal(round(withPay - noPay), 3200);
});

test('two paydays in a month both count; a month with none gets none', () => {
  const two: IncomeEvent[] = [
    { day: 1, amount: 3200, observed: true },
    { day: 31, amount: 3200, observed: false },
  ];
  const early = projectEndOfMonth(base, [rent], 31, 15, two);
  const none = projectEndOfMonth(base, [rent], 31, 15, []);
  assert.equal(round(early - none), 3200, 'only the Jul 31 one is still ahead');

  // August 2026: pay landed Jul 31, so nothing arrives all month.
  const august = projectEndOfMonth(base, [rent], 31, 15, []);
  assert.equal(round(august), round(none));
});

test('omitting income keeps the legacy one-paycheck-on-the-1st behaviour', () => {
  const legacy = projectEndOfMonth(base, [rent], 31, 1);
  const explicit = projectEndOfMonth(base, [rent], 31, 1, [{ day: 1, amount: base.netMonthly, observed: true }]);
  assert.equal(round(legacy), round(explicit));
});

// ---------- what the ledger is allowed to subtract ----------

const netflix: Recurring = {
  id: '2', name: 'Netflix', category: 'Subscriptions', kind: 'subscription',
  amount: 15.49, dayOfMonth: 12, cadence: 'monthly', month: null, sourceKey: 'netflix',
};
const insurance: Recurring = {
  id: '3', name: 'Car insurance', category: 'Auto', kind: 'bill',
  amount: 780, dayOfMonth: 3, cadence: 'yearly', month: 6, sourceKey: null,
};

test('subscriptions never reach the projection twice', () => {
  // Netflix's real charge is pinned into the Subscriptions envelope, so it is
  // already inside variableBudget. Subtracting it as a bill as well took the
  // same $15.49 out of checking twice.
  const all = [rent, netflix];
  assert.equal(billsForMonth(all, 8).length, 2, 'the period still COSTS both');
  assert.deepEqual(projectableBills(all, 8).map((b) => b.id), ['1'], 'but the ledger subtracts only the bill');
});

test('a yearly bill is still confined to its own month', () => {
  const all = [rent, netflix, insurance];
  assert.deepEqual(projectableBills(all, 6).map((b) => b.id), ['1', '3'], 'June: rent + insurance');
  assert.deepEqual(projectableBills(all, 7).map((b) => b.id), ['1'], 'July: rent alone');
});
