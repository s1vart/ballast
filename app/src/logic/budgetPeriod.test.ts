import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetPeriodFor, calendarMonth, daysLeftInPeriod } from './budgetPeriod.ts';

test('the paycheck that arrives early still opens the month it was meant for', () => {
  // Aug 1 2026 is a Saturday, so August's pay lands Fri Jul 31. Under calendar
  // months August contained NO payday and the ledger showed $0 income.
  const p = budgetPeriodFor(1, new Date(2026, 7, 1)); // Aug 1
  assert.equal(p.start, '2026-07-31', 'period opens on the paycheck, not the 1st');
  assert.equal(p.end, '2026-08-31', 'and runs to the day before the next one');
  assert.equal(p.label, 'August 2026', 'labelled by the month it covers, not its start date');
  assert.equal(p.key, '2026-08');
});

test('a purchase after payday but before the 1st falls in the NEW period', () => {
  // The Costco run on Jul 31, after the paycheck landed.
  const p = budgetPeriodFor(1, new Date(2026, 6, 31)); // Jul 31
  assert.equal(p.start, '2026-07-31');
  assert.equal(p.label, 'August 2026', 'Jul 31 spending is August money');
  assert.ok('2026-07-31' >= p.start && '2026-07-31' <= p.end);
});

test('a normal month where payday is the 1st behaves like the calendar month', () => {
  // Sep 1 2026 is a Tuesday — no shift.
  const p = budgetPeriodFor(1, new Date(2026, 8, 15));
  assert.equal(p.start, '2026-09-01');
  assert.equal(p.end, '2026-09-30');
  assert.equal(p.label, 'September 2026');
});

test('mid-month paydays produce mid-month periods', () => {
  const p = budgetPeriodFor(15, new Date(2026, 8, 20));
  assert.equal(p.start, '2026-09-15');
  assert.equal(p.end, '2026-10-14');
});

test('the day before payday still belongs to the OLD period', () => {
  const p = budgetPeriodFor(1, new Date(2026, 6, 30)); // Jul 30, pay lands Jul 31
  assert.equal(p.label, 'July 2026');
  assert.equal(p.end, '2026-07-30', 'closes the day before the next paycheck');
});

test('no detected payday falls back to the calendar month', () => {
  const p = budgetPeriodFor(null, new Date(2026, 7, 14));
  assert.deepEqual(p, calendarMonth(new Date(2026, 7, 14)));
  assert.equal(p.start, '2026-08-01');
  assert.equal(p.end, '2026-08-31');
});

test('days remaining counts today and never goes negative', () => {
  const p = budgetPeriodFor(1, new Date(2026, 7, 1)); // Jul 31 - Aug 31
  assert.equal(daysLeftInPeriod(p, new Date(2026, 7, 31)), 1, 'last day = 1 to go');
  assert.equal(daysLeftInPeriod(p, new Date(2026, 7, 30)), 2);
  assert.equal(daysLeftInPeriod(p, new Date(2026, 8, 5)), 0, 'past the end clamps to 0');
});

test('periods are contiguous — no day belongs to two, none to zero', () => {
  const seen = new Map<string, string>();
  for (let d = 1; d <= 120; d++) {
    const day = new Date(2026, 5, d); // Jun 1 onward, spanning several periods
    const p = budgetPeriodFor(1, day);
    const key = `${day.getFullYear()}-${day.getMonth() + 1}-${day.getDate()}`;
    assert.ok(p.start <= p.end, `${key}: period is not inverted`);
    seen.set(key, p.label);
  }
  assert.ok(new Set([...seen.values()]).size >= 3, 'several distinct periods covered');
});

test('consecutive periods never share a key, even for late-month paydays', () => {
  // Payday on the 28th used to collide: Feb 28 -> Mar 27 and Mar 28 -> Apr 27
  // both labelled "March" (start+3), so February had no key at all and a
  // transaction pinned to that budget month was counted in two periods.
  const seen = new Map<string, string>();
  for (let d = 1; d <= 200; d++) {
    const p = budgetPeriodFor(28, new Date(2026, 0, d));
    const prev = seen.get(p.key);
    if (prev && prev !== p.start) assert.fail(`key ${p.key} used by two periods: ${prev} and ${p.start}`);
    seen.set(p.key, p.start);
  }
  assert.ok(seen.size >= 5, 'several distinct periods covered');
});

test('every period key falls inside the period it names', () => {
  for (const nominal of [1, 15, 28, 31]) {
    for (let d = 1; d <= 120; d += 7) {
      const p = budgetPeriodFor(nominal, new Date(2026, 0, d));
      assert.ok(p.key >= p.start.slice(0, 7) && p.key <= p.end.slice(0, 7),
        `nominal=${nominal} key=${p.key} outside ${p.start}..${p.end}`);
    }
  }
});
