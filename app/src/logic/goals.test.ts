import { test } from 'node:test';
import assert from 'node:assert/strict';
import { monthlyDepositsInto, goalMonthly, goalCurrent, requiredMonthly, monthsUntil, resolveGoalAccountId } from './goals.ts';
import type { DepositTxn } from './goals.ts';
import type { Goal } from '../db.ts';
import { isRetirement } from '../types.ts';

const TODAY = new Date(2026, 6, 31); // 2026-07-31

const dep = (accountId: string, amount: number, date: string): DepositTxn => ({ accountId, amount, date });

const goal = (o: Partial<Goal>): Goal => ({
  id: 'g', name: 'Vacation', target: 5000, current: 0, monthly: 100, color: '#000',
  kind: 'goal', accountId: null, contributionKey: null, targetDate: null, trackMode: 'balance', ...o,
});

test('measures the monthly rate from real deposits into the account', () => {
  const txns = [
    dep('vac', -400, '2026-05-02'),
    dep('vac', -400, '2026-06-02'),
    dep('other', -9999, '2026-06-02'), // a different account must not count
  ];
  assert.equal(monthlyDepositsInto('vac', txns, TODAY), 400);
});

test('sums multiple deposits within the same month', () => {
  assert.equal(monthlyDepositsInto('vac', [
    dep('vac', -200, '2026-05-02'),
    dep('vac', -250, '2026-05-20'),
    dep('vac', -450, '2026-06-02'),
  ], TODAY), 450);
});

test('the in-progress month does not drag the rate down', () => {
  // July is incomplete — counting its partial $50 would halve the real rate.
  assert.equal(monthlyDepositsInto('vac', [
    dep('vac', -400, '2026-05-02'),
    dep('vac', -400, '2026-06-02'),
    dep('vac', -50, '2026-07-29'),
  ], TODAY), 400);
});

test('falls back to the current month when it is all there is', () => {
  assert.equal(monthlyDepositsInto('vac', [dep('vac', -325, '2026-07-05')], TODAY), 325);
});

test('interest and dividend drip is not a contribution', () => {
  // The regression that made every goal read pennies: savings interest and
  // brokerage dividends land monthly and drowned out the real transfers.
  const txns = [
    { accountId: 'vac', amount: -2.1, date: '2026-05-28', name: 'Interest Paid' },
    { accountId: 'vac', amount: -2.3, date: '2026-06-28', name: 'Interest Paid' },
    { accountId: 'vac', amount: -400, date: '2026-05-02', name: 'Deposit from Checking' },
    { accountId: 'vac', amount: -400, date: '2026-06-02', name: 'Deposit from Checking' },
  ];
  assert.equal(monthlyDepositsInto('vac', txns, TODAY), 400, 'interest excluded from the rate');

  const onlyNoise = [
    { accountId: 'roth', amount: -0.7, date: '2026-06-09', name: 'Cash dividend of $0.70 from TSM - DIVIDEND' },
    { accountId: 'roth', amount: -0.01, date: '2026-05-15', name: 'Cash dividend of $0.01 from GOOG - DIVIDEND' },
  ];
  assert.equal(monthlyDepositsInto('roth', onlyNoise, TODAY), null, 'nothing real to measure → fall back');
});

test('sale proceeds are not a contribution', () => {
  // Selling a position lands cash IN the account, but the money was already
  // there — as stock. Counting it made a Roth goal report the sale as a
  // monthly contribution.
  const txns = [
    { accountId: 'roth', amount: -328.32, date: '2026-05-29', name: 'sell 266.926405 shares of Surf Air Mobility for $1.23 each - SOLD' },
    { accountId: 'roth', amount: -500, date: '2026-05-03', name: 'ACH Deposit' },
    { accountId: 'roth', amount: -500, date: '2026-06-03', name: 'ACH Deposit' },
  ];
  assert.equal(monthlyDepositsInto('roth', txns, TODAY), 500, 'only the real deposits count');
});

test('an empty month is a real $0, not a gap to skip', () => {
  // One deposit in May, nothing in June: the rate must decay, not freeze at 400.
  const txns = [dep('vac', -400, '2026-05-02')];
  assert.equal(monthlyDepositsInto('vac', txns, TODAY), 200, 'median of [400, 0]');
});

test('withdrawals and unknown accounts report nothing', () => {
  assert.equal(monthlyDepositsInto('vac', [dep('vac', 400, '2026-06-02')], TODAY), null, 'outflow is not a deposit');
  assert.equal(monthlyDepositsInto('vac', [], TODAY), null);
  assert.equal(monthlyDepositsInto('nope', [dep('vac', -400, '2026-06-02')], TODAY), null);
});

test('a typed amount always wins — measurement must not shadow an edit', () => {
  // The regression: editing "Amount / month" to 1000 saved correctly, then the
  // measured 400 replaced it on screen, so saving looked broken.
  const txns = [dep('vac', -400, '2026-05-02'), dep('vac', -400, '2026-06-02')];
  const typed = goal({ accountId: 'vac', contributionKey: null, targetDate: null, monthly: 1000 });
  assert.equal(goalMonthly(typed, 0, [], TODAY, txns), 1000);
});

test('in auto mode a linked account beats the payee-matching heuristic', () => {
  const txns = [dep('vac', -400, '2026-05-02'), dep('vac', -400, '2026-06-02')];
  const g = goal({ accountId: 'vac', contributionKey: 'sometransfer', monthly: 100 });
  const transfers = [{ key: 'sometransfer', label: 'X', monthly: 100, count: 2 }];
  assert.equal(goalMonthly(g, 0, transfers, TODAY, txns), 400);
});

test('auto mode with nothing to measure falls back to the named transfer', () => {
  const g = goal({ accountId: 'vac', contributionKey: 'sometransfer', monthly: 100 });
  const transfers = [{ key: 'sometransfer', label: 'X', monthly: 250, count: 2 }];
  assert.equal(goalMonthly(g, 0, transfers, TODAY, []), 250);
  assert.equal(goalMonthly(goal({ accountId: 'vac' }), 0, [], TODAY, []), 100, 'no key at all → typed amount');
});

test('a target date still outranks everything', () => {
  const g = goal({ accountId: 'vac', targetDate: '2026-12-01', target: 1200 });
  const txns = [dep('vac', -400, '2026-05-02'), dep('vac', -400, '2026-06-02')];
  assert.equal(goalMonthly(g, 0, [], TODAY, txns), requiredMonthly(1200, 0, '2026-12-01', TODAY));
  assert.equal(monthsUntil('2026-12-01', TODAY), 5);
});

test('an unlinked goal resolves its account by name', () => {
  const accounts = [
    { id: 'rothId', name: 'Robinhood Roth IRA' },
    { id: 'chk', name: 'Checking' },
  ];
  assert.equal(resolveGoalAccountId({ accountId: null, name: 'Roth IRA' }, accounts), 'rothId');
  assert.equal(resolveGoalAccountId({ accountId: 'explicit', name: 'Roth IRA' }, accounts), 'explicit',
    'an explicit link always wins');
  assert.equal(resolveGoalAccountId({ accountId: null, name: 'Boat' }, accounts), null);
});

test('contribution mode counts what you put IN this tax year, not the balance', () => {
  // A Roth's cap is on contributions. Market growth and last year's balance are
  // not progress toward the $7,500 limit.
  const accounts = [{ id: 'roth', name: 'Robinhood Roth IRA', balance: 2619.81 }] as never[];
  const g = goal({ name: 'Roth IRA', accountId: 'roth', trackMode: 'contributions', target: 7500 });
  const deposits = [
    { accountId: 'roth', amount: -1500, date: '2026-07-31', name: 'Contribution from Brokerage' },
    { accountId: 'roth', amount: -1500, date: '2026-06-30', name: 'Contribution from Brokerage' },
    { accountId: 'roth', amount: -900, date: '2025-11-02', name: 'Contribution' },      // prior tax year
    { accountId: 'roth', amount: -0.99, date: '2026-06-30', name: 'Cash dividend of $0.99 from VOO' },
    { accountId: 'roth', amount: -328.32, date: '2026-05-29', name: 'sell 266 shares of X - SOLD' },
  ];
  assert.equal(goalCurrent(g, accounts, deposits, TODAY), 3000,
    'two real contributions this year; dividend, sale and last year excluded');

  const asBalance = goal({ name: 'Roth IRA', accountId: 'roth', trackMode: 'balance' });
  assert.equal(goalCurrent(asBalance, accounts, deposits, TODAY), 2619.81, 'balance mode is unchanged');
});

test('contribution mode is bounded to the CALENDAR year, both ends', () => {
  const accounts = [{ id: 'roth', name: 'Roth', balance: 99999 }] as never[];
  const g = goal({ name: 'Roth', accountId: 'roth', trackMode: 'contributions', target: 7500 });
  const deposits = [
    { accountId: 'roth', amount: -2000, date: '2025-12-31', name: 'Contribution' }, // last year
    { accountId: 'roth', amount: -1000, date: '2026-01-01', name: 'Contribution' }, // first day
    { accountId: 'roth', amount: -1500, date: '2026-07-31', name: 'Contribution' },
    { accountId: 'roth', amount: -3000, date: '2027-01-01', name: 'Contribution' }, // next year
  ];
  assert.equal(goalCurrent(g, accounts, deposits, new Date(2026, 6, 31)), 2500,
    'Jan 1 counts, Dec 31 of last year does not, next year does not');
});

test('the trackMode backfill finds an IRA goal that was never explicitly linked', () => {
  // The migration resolves a goal's account exactly the way goalCurrent does,
  // then asks whether it is a retirement account. An earlier version joined on
  // goals.accountId instead, which skipped every goal that had none — including
  // the seeded "Roth IRA", i.e. precisely the goal it was written to fix.
  const accounts = [
    { id: 'chk', name: 'Checking', type: 'depository', subtype: 'checking' },
    { id: 'rothId', name: 'Robinhood Roth IRA', type: 'investment', subtype: 'ira' },
    { id: 'brk', name: 'Robinhood Individual', type: 'investment', subtype: 'brokerage' },
  ] as never[];
  const pick = (name: string) => {
    const id = resolveGoalAccountId({ accountId: null, name }, accounts);
    const a = accounts.find((x: { id: string }) => x.id === id) ?? null;
    return a && isRetirement(a) ? id : null;
  };
  assert.equal(pick('Roth IRA'), 'rothId', 'unlinked, resolved by name, and a retirement account');
  assert.equal(pick('Robinhood Individual'), null, 'a taxable brokerage keeps measuring balance');
  assert.equal(pick('Checking'), null, 'so does cash');
});
