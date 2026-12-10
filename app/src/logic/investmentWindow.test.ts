import { test } from 'node:test';
import assert from 'node:assert/strict';
import { staleInvestmentIds, windowStart } from './investmentWindow.ts';

const TODAY = new Date(2026, 9, 5); // 2026-10-05

test('a row the brokerage stopped reporting is stale; reported rows are not', () => {
  const stored = [
    { id: 'old-1500', accountId: 'roth', date: '2026-02-03' },
    { id: 'oct-1500', accountId: 'roth', date: '2026-10-02' },
  ];
  const returned = [{ id: 'oct-1500', account_id: 'roth' }];
  assert.deepEqual(staleInvestmentIds(stored, returned, TODAY), ['old-1500']);
});

test('an account the window returned nothing for is left alone', () => {
  // Failed or not-ready items come back empty; that is not evidence of deletion.
  const stored = [{ id: 'schwab-1', accountId: 'schwab', date: '2026-05-01' }];
  const returned = [{ id: 'x', account_id: 'roth' }];
  assert.deepEqual(staleInvestmentIds(stored, returned, TODAY), []);
});

test('rows older than the fetched window are history, not stale', () => {
  const stored = [
    { id: 'last-year', accountId: 'roth', date: '2025-12-30' },
    { id: 'jan1', accountId: 'roth', date: '2026-01-01' }, // inside the one-day margin
  ];
  const returned = [{ id: 'x', account_id: 'roth' }];
  assert.deepEqual(staleInvestmentIds(stored, returned, TODAY), []);
});

test('the window reaches into last year early in January', () => {
  assert.equal(windowStart(new Date(2027, 0, 10)), '2026-09-11');
  assert.equal(windowStart(TODAY), '2026-01-02');
});
