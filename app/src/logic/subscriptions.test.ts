import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectRecurringCharges, chargeFor } from './subscriptions.ts';
import type { ChargeTxn } from './subscriptions.ts';

const c = (merchant: string, amount: number, date: string): ChargeTxn => ({ name: merchant, merchant, amount, date });

test('a monthly charge is detected with its current price', () => {
  const [s] = detectRecurringCharges([
    c('Ground News', 59.99, '2026-05-12'),
    c('Ground News', 59.99, '2026-06-12'),
    c('Ground News', 64.99, '2026-07-12'), // price went up
  ]);
  assert.equal(s.label, 'Ground News');
  assert.equal(s.cadence, 'monthly');
  assert.equal(s.amount, 64.99, 'amount is the CURRENT price, not the first one');
  assert.equal(s.typicalAmount, 59.99, 'typical stays median, resistant to a spike');
  assert.equal(s.dayOfMonth, 12);
  assert.equal(s.count, 3);
});

test('a yearly charge is detected as yearly with its month', () => {
  const [s] = detectRecurringCharges([
    c('Venture X Fee', 395, '2025-03-04'),
    c('Venture X Fee', 395, '2026-03-04'),
  ]);
  assert.equal(s.cadence, 'yearly');
  assert.equal(s.month, 3);
  assert.equal(s.dayOfMonth, 4);
});

test('a shop visited monthly is NOT a subscription — the amount has to repeat', () => {
  // The whole point: name repetition alone made Costco look like a subscription.
  assert.deepEqual(detectRecurringCharges([
    c('Costco', 60.55, '2026-05-02'),
    c('Costco', 125.83, '2026-06-19'),
    c('Costco', 37.17, '2026-07-11'),
  ]), []);
  assert.deepEqual(detectRecurringCharges([
    c('Amazon', 22.83, '2026-06-03'),
    c('Amazon', 8.09, '2026-07-14'),
  ]), []);
});

test('the same price recurring IS a subscription, even among varying charges', () => {
  const [s] = detectRecurringCharges([
    c('Spotify', 11.99, '2026-05-08'),
    c('Spotify', 11.99, '2026-06-08'),
    c('Spotify', 23.98, '2026-06-20'), // a one-off double charge doesn't disqualify it
  ]);
  assert.equal(s.label, 'Spotify');
});

test('two charges within 15% read as a price change, beyond that they do not', () => {
  const [rise] = detectRecurringCharges([
    c('Ground News', 59.99, '2026-06-12'),
    c('Ground News', 64.99, '2026-07-12'), // +8%
  ]);
  assert.equal(rise?.label, 'Ground News');

  assert.deepEqual(detectRecurringCharges([
    c('Target', 40, '2026-06-12'),
    c('Target', 95, '2026-07-12'), // +137% — two unrelated shops
  ]), []);
});

test('one purchase is not a subscription', () => {
  assert.deepEqual(detectRecurringCharges([c('Owala', 44.92, '2026-07-02')]), []);
  // Twice in the same month is a shopping habit, not a rhythm.
  assert.deepEqual(detectRecurringCharges([
    c('Costco', 60.55, '2026-07-02'),
    c('Costco', 125.83, '2026-07-19'),
  ]), []);
});

test('refunds and deposits are ignored', () => {
  assert.deepEqual(detectRecurringCharges([
    c('Ground News', -59.99, '2026-05-12'),
    c('Ground News', -59.99, '2026-06-12'),
  ]), []);
});

test('charges are keyed so a linked entry can find them again', () => {
  const list = detectRecurringCharges([
    c('Ground News', 59.99, '2026-05-12'),
    c('Ground News', 59.99, '2026-06-12'),
  ]);
  assert.equal(chargeFor('groundnews', list)?.amount, 59.99);
  assert.equal(chargeFor(null, list), null);
  assert.equal(chargeFor('netflix', list), null, 'a cancelled subscription reports nothing');
});

test('a merchant with a trailing store code still groups together', () => {
  const [s] = detectRecurringCharges([
    c('SPOTIFY P1A2B', 11.99, '2026-05-08'),
    c('SPOTIFY P1A2B', 11.99, '2026-06-08'),
  ]);
  assert.equal(s.count, 2);
  assert.equal(s.dayOfMonth, 8);
});

test('a one-off purchase does not become the subscription price', () => {
  // A $240 order from a merchant you also subscribe to at $11.99 must not
  // redefine the subscription's cost (and therefore its budgeted figure).
  const [s] = detectRecurringCharges([
    c('Spotify', 11.99, '2026-05-08'),
    c('Spotify', 11.99, '2026-06-08'),
    c('Spotify', 240.00, '2026-07-02'),
  ]);
  assert.equal(s.amount, 11.99, 'outlier ignored');
  assert.equal(s.typicalAmount, 11.99);
});

test('a modest price rise IS adopted as the current price', () => {
  const [s] = detectRecurringCharges([
    c('Ground News', 59.99, '2026-05-12'),
    c('Ground News', 59.99, '2026-06-12'),
    c('Ground News', 64.99, '2026-07-12'),
  ]);
  assert.equal(s.amount, 64.99, 'within tolerance → believed');
});
