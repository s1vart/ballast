import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nominalDayOf, shiftToBusinessDay, detectPaychecks, predictedPaydays, incomeEventsForMonth, incomeEventsForPeriod, paycheckLegsOn,
  primaryPayAccountId,
} from './payday.ts';
import type { IncomeTxn } from './payday.ts';

const inc = (o: Partial<IncomeTxn>): IncomeTxn => ({
  id: 'x', accountId: 'checking', name: 'ADP PAYROLL DES:PAYROLL', merchant: 'ADP',
  amount: -4906.83, date: '2026-07-01', pfc: 'INCOME', ...o,
});

test('a deposit at the end of a month is next month’s payroll arriving early', () => {
  assert.equal(nominalDayOf('2026-07-31'), 1, 'Jul 31 targets Aug 1');
  assert.equal(nominalDayOf('2026-07-30'), 1, 'Jul 30 on a 31-day month');
  assert.equal(nominalDayOf('2026-07-01'), 1);
  assert.equal(nominalDayOf('2026-07-15'), 15, 'mid-month is taken at face value');
});

test('payroll never lands on a weekend', () => {
  // Aug 1 2026 is a Saturday -> Fri Jul 31.
  assert.equal(shiftToBusinessDay(new Date(2026, 7, 1)).toDateString(), 'Fri Jul 31 2026');
  // Nov 1 2026 is a Sunday -> Fri Oct 30.
  assert.equal(shiftToBusinessDay(new Date(2026, 10, 1)).toDateString(), 'Fri Oct 30 2026');
  // Sep 1 2026 is a Tuesday -> unchanged.
  assert.equal(shiftToBusinessDay(new Date(2026, 8, 1)).toDateString(), 'Tue Sep 01 2026');
});

test('August 2026 has no payday and July has two', () => {
  assert.deepEqual(predictedPaydays(1, 2026, 7), ['2026-07-01', '2026-07-31']);
  assert.deepEqual(predictedPaydays(1, 2026, 8), [], 'August pay arrived Jul 31');
  assert.deepEqual(predictedPaydays(1, 2026, 9), ['2026-09-01']);
});

test('detects the paycheck and its amount from real deposits', () => {
  const [p] = detectPaychecks([
    inc({ id: '1', date: '2026-05-01', amount: -3200 }),
    inc({ id: '2', date: '2026-06-01', amount: -3200 }),
    inc({ id: '3', date: '2026-07-01', amount: -3250 }),
  ], 'checking');
  assert.equal(p.label, 'ADP');
  assert.equal(p.nominalDay, 1);
  assert.equal(p.amount, 3200, 'median, so a one-off bonus does not skew it');
});

test('scoping to one account yields the checking share of a split deposit', () => {
  const txns = [
    // Payroll splits: most to checking, the rest straight to the brokerage.
    inc({ id: '1', date: '2026-05-01', amount: -3200, accountId: 'checking' }),
    inc({ id: '2', date: '2026-06-01', amount: -3200, accountId: 'checking' }),
    inc({ id: '3', date: '2026-05-01', amount: -1700, accountId: 'brokerage' }),
    inc({ id: '4', date: '2026-06-01', amount: -1700, accountId: 'brokerage' }),
  ];
  assert.equal(detectPaychecks(txns, 'checking')[0].amount, 3200);
  assert.equal(detectPaychecks(txns, 'brokerage')[0].amount, 1700);
});

test('one-off deposits are not paychecks', () => {
  assert.deepEqual(detectPaychecks([inc({ id: '1', date: '2026-07-01' })], 'checking'), []);
  // Two deposits in the SAME month is not a monthly pattern either.
  assert.deepEqual(detectPaychecks([
    inc({ id: '1', date: '2026-07-01' }),
    inc({ id: '2', date: '2026-07-14' }),
  ], 'checking'), []);
});

test('outflows and non-income are ignored', () => {
  assert.deepEqual(detectPaychecks([
    inc({ id: '1', date: '2026-05-01', amount: 3200 }),  // money OUT
    inc({ id: '2', date: '2026-06-01', amount: 3200 }),
  ], 'checking'), []);
  assert.deepEqual(detectPaychecks([
    inc({ id: '1', date: '2026-05-01', pfc: 'TRANSFER_IN' }),
    inc({ id: '2', date: '2026-06-01', pfc: 'TRANSFER_IN' }),
  ], 'checking'), []);
});

test('income events use real amounts for what landed, predictions for what has not', () => {
  const history = [
    inc({ id: '1', date: '2026-05-01', amount: -3200 }),
    inc({ id: '2', date: '2026-06-01', amount: -3200 }),
    inc({ id: '3', date: '2026-07-01', amount: -3150 }),
  ];
  const [pattern] = detectPaychecks(history, 'checking');
  const events = incomeEventsForMonth(pattern, history, 'checking', 2026, 7);

  // Jul 1 actually landed (at its real 3150), and Jul 31 is still ahead.
  assert.deepEqual(events, [
    { day: 1, amount: 3150, observed: true },
    { day: 31, amount: 3200, observed: false },
  ]);
});

test('a drifted paycheck is not double-counted as a second one', () => {
  const history = [
    inc({ id: '1', date: '2026-05-01', amount: -3200 }),
    inc({ id: '2', date: '2026-06-01', amount: -3200 }),
    inc({ id: '3', date: '2026-09-02', amount: -3200 }), // landed a day late
  ];
  const [pattern] = detectPaychecks(history, 'checking');
  const events = incomeEventsForMonth(pattern, history, 'checking', 2026, 9);
  assert.deepEqual(events, [{ day: 2, amount: 3200, observed: true }],
    'Sep 1 predicted + Sep 2 observed is one paycheck, not two');
});

test('no detected pattern means no invented income', () => {
  assert.deepEqual(incomeEventsForMonth(null, [], 'checking', 2026, 8), []);
});

test('the pay account is the one payroll lands in, not the first named "checking"', () => {
  // Schwab and Robinhood both ship a "Checking" account; the real one is the
  // one receiving payroll, and it is not necessarily first in the list.
  const txns = [
    inc({ id: '1', date: '2026-05-01', amount: -3200, accountId: 'capone-checking' }),
    inc({ id: '2', date: '2026-06-01', amount: -3200, accountId: 'capone-checking' }),
    // Brokerage side of the split deposit — real, but smaller.
    inc({ id: '3', date: '2026-05-01', amount: -1700, accountId: 'robinhood-checking' }),
    inc({ id: '4', date: '2026-06-01', amount: -1700, accountId: 'robinhood-checking' }),
    // A one-off into a placeholder account is not a pattern at all.
    inc({ id: '5', date: '2026-06-14', amount: -50, accountId: 'schwab-checking' }),
  ];
  assert.equal(primaryPayAccountId(txns), 'capone-checking');
});

test('no payroll history means no pay account to pick', () => {
  assert.equal(primaryPayAccountId([]), null);
  assert.equal(primaryPayAccountId([inc({ id: '1', date: '2026-07-01' })]), null);
});

test('a period opening on an early paycheck reports that paycheck as its income', () => {
  // August 2026: pay landed Fri Jul 31 because Aug 1 was a Saturday. Keyed to
  // the calendar month this returned [] and the ledger showed $0 take-home.
  const history = [
    inc({ id: '1', date: '2026-06-01', amount: -2406.83 }),
    inc({ id: '2', date: '2026-07-01', amount: -2406.83 }),
    inc({ id: '3', date: '2026-07-31', amount: -2406.83 }), // August's pay, early
  ];
  const [pattern] = detectPaychecks(history, 'checking');
  const period = { start: '2026-07-31', end: '2026-08-31', key: '2026-08' };
  const events = incomeEventsForPeriod(pattern, history, 'checking', period);

  assert.equal(events.length, 1, 'exactly one paycheck in this period');
  assert.equal(events[0].amount, 2406.83);
  assert.equal(events[0].observed, true);
  assert.equal(events[0].day, 1, 'dated before the period month → reported as day 1');
});

test('a period whose paycheck has not arrived yet still predicts it', () => {
  const history = [
    inc({ id: '1', date: '2026-05-01', amount: -2406.83 }),
    inc({ id: '2', date: '2026-06-01', amount: -2406.83 }),
  ];
  const [pattern] = detectPaychecks(history, 'checking');
  const events = incomeEventsForPeriod(pattern, history, 'checking',
    { start: '2026-09-01', end: '2026-09-30', key: '2026-09' });
  assert.equal(events.length, 1);
  assert.equal(events[0].observed, false, 'predicted, not observed');
  assert.equal(events[0].day, 1);
});

test('a split paycheck is summed across every account it lands in', () => {
  // The real case: $4,906.83 take-home arriving as three separate deposits.
  // Scoped to checking alone it read $2,406.83.
  const txns = [
    inc({ id: '1', date: '2026-07-31', amount: -2406.83, accountId: 'checking', merchant: 'WEKIVA SOFTWARE' }),
    inc({ id: '2', date: '2026-07-31', amount: -1000, accountId: 'emergency', merchant: 'WEKIVA SOFTWARE' }),
    inc({ id: '3', date: '2026-07-31', amount: -1500, accountId: 'brokerage', merchant: 'ACH deposit of $1500 into Robinhood' }),
    // Must NOT count:
    inc({ id: '4', date: '2026-07-31', amount: -471, accountId: 'vacation', merchant: 'Deposit from Checking', }),
    inc({ id: '5', date: '2026-07-31', amount: -364.88, accountId: 'chasecard', merchant: 'Payment Thank You-Mobile' }),
    inc({ id: '6', date: '2026-07-31', amount: -24.45, accountId: 'brokerage', merchant: 'Credit card cashback rewards' }),
    inc({ id: '7', date: '2026-08-04', amount: -900, accountId: 'checking', merchant: 'WEKIVA SOFTWARE' }), // other day
  ];
  const internal = new Set(['4']);
  const { total, legs } = paycheckLegsOn(['2026-07-31'], txns, {
    isTransfer: (t) => internal.has(t.id),
    isLiability: (id) => id === 'chasecard',
  });
  assert.equal(total, 4906.83, 'matches the ADP take-home exactly');
  assert.equal(legs.length, 3);
  assert.deepEqual(legs.map((l) => l.accountId), ['checking', 'brokerage', 'emergency'], 'largest first');
});

test('a brokerage leg that settles a day off the payday still counts', () => {
  // Robinhood reports through Plaid's investments product, which stamps the
  // brokerage's own settlement date — one day after payroll left here. Both
  // Capital One legs share the paydays' clock and land exactly on it.
  const txns = [
    inc({ id: '1', date: '2026-09-01', amount: -2406.83, accountId: 'capone-checking', merchant: 'WEKIVA SOFTWARE' }),
    inc({ id: '2', date: '2026-09-01', amount: -1000, accountId: 'capone-savings', merchant: 'WEKIVA SOFTWARE' }),
    inc({ id: '3', date: '2026-09-02', amount: -1500, accountId: 'robinhood', merchant: 'ACH Deposit' }),
  ];
  const apart = (id: string | null) => id === 'robinhood';

  const strict = paycheckLegsOn(['2026-09-01'], txns);
  assert.equal(strict.total, 3406.83, 'exact-date matching sees only the two Capital One legs');

  const { total, legs } = paycheckLegsOn(['2026-09-01'], txns, { settlesApart: apart });
  assert.equal(total, 4906.83, 'the whole paycheck, brokerage leg included');
  assert.deepEqual(legs.map((l) => l.accountId), ['capone-checking', 'robinhood', 'capone-savings']);
});

test('the settlement window is symmetric but only for off-clock accounts', () => {
  const early = inc({ id: '1', date: '2026-08-30', amount: -1500, accountId: 'robinhood', merchant: 'ACH Deposit' });
  const late = inc({ id: '2', date: '2026-09-03', amount: -1500, accountId: 'robinhood', merchant: 'ACH Deposit' });
  const stray = inc({ id: '3', date: '2026-09-04', amount: -1500, accountId: 'robinhood', merchant: 'ACH Deposit' });
  const apart = (id: string | null) => id === 'robinhood';
  assert.equal(paycheckLegsOn(['2026-09-01'], [early], { settlesApart: apart }).total, 1500, 'two days early');
  assert.equal(paycheckLegsOn(['2026-09-01'], [late], { settlesApart: apart }).total, 1500, 'two days late');
  assert.equal(paycheckLegsOn(['2026-09-01'], [stray], { settlesApart: apart }).total, 0, 'three days out is a different deposit');

  // A checking account shares the paydays' own clock, so it gets no slack — a
  // deposit on another day there is a different deposit, not a late settlement.
  const checkingLate = inc({ id: '3', date: '2026-09-02', amount: -900, accountId: 'checking' });
  assert.equal(paycheckLegsOn(['2026-09-01'], [checkingLate], { settlesApart: apart }).total, 0);
});

test('the window does not let an off-clock leg dodge the other exclusions', () => {
  const apart = () => true;
  const internal = new Set(['1']);
  const txns = [
    inc({ id: '1', date: '2026-09-02', amount: -471, accountId: 'vacation', merchant: 'Deposit from Checking' }),
    inc({ id: '2', date: '2026-09-02', amount: -364.88, accountId: 'chasecard', merchant: 'Payment Thank You-Mobile' }),
    inc({ id: '3', date: '2026-09-02', amount: -24.45, accountId: 'robinhood', merchant: 'Credit card cashback rewards' }),
  ];
  const { total } = paycheckLegsOn(['2026-09-01'], txns, {
    settlesApart: apart,
    isTransfer: (t) => internal.has(t.id),
    isLiability: (id) => id === 'chasecard',
  });
  assert.equal(total, 0, 'self-transfer, card payment and rewards stay out');
});

test('no paydays or no qualifying inflows totals zero', () => {
  assert.equal(paycheckLegsOn([], [inc({ id: '1', date: '2026-07-31', amount: -100 })]).total, 0);
  assert.equal(paycheckLegsOn(['2026-07-31'], [
    inc({ id: '1', date: '2026-07-31', amount: -2.1, merchant: 'Monthly Interest Paid' }),
  ]).total, 0, 'interest is not a paycheck');
});

test('semi-monthly payroll does not collapse to a day it never pays on', () => {
  // Alternating 15th and 1st: the median lands on 8, a day no paycheck ever
  // arrives, so every period predicted a phantom deposit.
  const history = [
    inc({ id: '1', date: '2026-05-01', amount: -1500 }),
    inc({ id: '2', date: '2026-05-15', amount: -1500 }),
    inc({ id: '3', date: '2026-06-01', amount: -1500 }),
    inc({ id: '4', date: '2026-06-15', amount: -1500 }),
    inc({ id: '5', date: '2026-07-15', amount: -1500 }),
  ];
  const [p] = detectPaychecks(history, 'checking');
  assert.ok(p.nominalDay === 1 || p.nominalDay === 15,
    `nominalDay ${p.nominalDay} must be a day payroll actually lands on`);
});
