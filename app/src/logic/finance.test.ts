import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectEndOfMonth, monthTrajectory, billsForMonth, projectableBills, budgetStanding } from './finance.ts';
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

// ---------- where the variable budget stands ----------

const envelopes = [
  { id: 'g', name: 'Groceries', monthlyLimit: 600 },
  { id: 'd', name: 'Dining', monthlyLimit: 250 },
  { id: 'gas', name: 'Gas', monthlyLimit: 400 },
];
const spend = { g: 900, d: 350, gas: 134 };

test('over budget is netted across the pool, not summed per envelope', () => {
  const st = budgetStanding(envelopes, spend);
  assert.equal(st.budget, 1250);
  assert.equal(st.spent, 1384);
  assert.equal(st.grossOver, 400, 'Groceries 300 + Dining 100, ignoring room elsewhere');
  assert.equal(st.unusedRoom, 266, 'Gas still has 266 unspent');
  // The number both screens print. Summing the overages instead reported 400
  // on the ledger while the Budgets tab said 134 — same words, two answers.
  assert.equal(st.netOver, 134);
  assert.equal(st.netOver, st.spent - st.budget, 'identical to the Budgets tab formula');
  assert.equal(st.grossOver - st.unusedRoom, st.netOver, 'the two views reconcile');
});

test('the ledger books max(budget, spent) once the overage is added', () => {
  const st = budgetStanding(envelopes, spend);
  assert.equal(st.budget + st.netOver, Math.max(st.budget, st.spent));
});

test('coming in under budget never credits the projection back', () => {
  // Dining is over by 100, but the pool as a whole is well under.
  const st = budgetStanding(envelopes, { g: 100, d: 350, gas: 50 });
  assert.ok(st.grossOver > 0, 'an envelope IS over');
  assert.equal(st.netOver, 0, 'yet nothing is booked — underspend is not money back');
});

test('deleted envelopes cannot inflate the spend total', () => {
  // A leftover bucket for an envelope the user removed used to be summed, and
  // the headline stopped matching the grid rendered beneath it.
  const st = budgetStanding(envelopes, { ...spend, deletedBucket: 5000 });
  assert.equal(st.spent, 1384);
});
