import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeTransfer, findSelfTransferPairs, findSelfTransferPairsDetailed } from './transfers.ts';
import type { TransferCandidate } from './transfers.ts';

const t = (o: Partial<TransferCandidate>): TransferCandidate => ({
  id: 'x', accountId: 'a1', name: null, merchant: null, amount: 100, date: '2026-07-10', ...o,
});

const INST = ['Capital One', 'Chase', 'Robinhood', 'Citibank Online'];

test('name patterns catch money movement', () => {
  assert.ok(looksLikeTransfer(t({ name: 'Zelle payment to Sam 4471' }), INST));
  assert.ok(looksLikeTransfer(t({ name: 'ZELLE TO JOHN DOE' }), INST));
  assert.ok(looksLikeTransfer(t({ name: 'Online Transfer to SAV 8891' }), INST));
  assert.ok(looksLikeTransfer(t({ name: 'TRANSFER TO ACCOUNT ...1234' }), INST));
  assert.ok(looksLikeTransfer(t({ name: 'WIRE TRANSFER OUT' }), INST));
});

test('a transaction naming one of your own banks is a self-transfer', () => {
  assert.ok(looksLikeTransfer(t({ name: 'WITHDRAWAL CAPITAL ONE 360' }), INST));
  assert.ok(looksLikeTransfer(t({ name: 'ROBINHOOD DEBIT' }), INST));
  // ...but only when we actually know the user's institutions.
  assert.equal(looksLikeTransfer(t({ name: 'WITHDRAWAL CAPITAL ONE' }), []), false);
});

test('real spending is left alone', () => {
  assert.equal(looksLikeTransfer(t({ name: 'TRADER JOES #451', merchant: 'Trader Joes' }), INST), false);
  assert.equal(looksLikeTransfer(t({ name: 'CHIPOTLE 1882' }), INST), false);
  // Venmo/Cash App are payment rails for genuine purchases as often as not —
  // matching them by name would wipe real spending out of the budget.
  assert.equal(looksLikeTransfer(t({ name: 'VENMO PAYMENT', merchant: 'Venmo' }), INST), false);
  assert.equal(looksLikeTransfer(t({ name: 'CASH APP*COFFEE' }), INST), false);
});

test('equal-and-opposite across two accounts pairs up', () => {
  const paired = findSelfTransferPairs([
    t({ id: 'out', accountId: 'checking', amount: 500, date: '2026-07-10', name: 'WITHDRAWAL' }),
    t({ id: 'in', accountId: 'savings', amount: -500, date: '2026-07-11', name: 'DEPOSIT' }),
    t({ id: 'unrelated', accountId: 'checking', amount: 500, date: '2026-07-25', name: 'RENT' }),
  ]);
  assert.deepEqual([...paired].sort(), ['in', 'out']);
});

test('pairing requires two different accounts, opposite signs, equal amounts, close dates', () => {
  const same = findSelfTransferPairs([
    t({ id: 'a', accountId: 'checking', amount: 200, date: '2026-07-10' }),
    t({ id: 'b', accountId: 'checking', amount: -200, date: '2026-07-10' }),
  ]);
  assert.deepEqual([...same], [], 'same account cannot transfer to itself');

  const far = findSelfTransferPairs([
    t({ id: 'a', accountId: 'checking', amount: 200, date: '2026-07-01' }),
    t({ id: 'b', accountId: 'savings', amount: -200, date: '2026-07-20' }),
  ]);
  assert.deepEqual([...far], [], 'outside the window');

  const sameSign = findSelfTransferPairs([
    t({ id: 'a', accountId: 'checking', amount: 200, date: '2026-07-10' }),
    t({ id: 'b', accountId: 'savings', amount: 200, date: '2026-07-10' }),
  ]);
  assert.deepEqual([...sameSign], [], 'two outflows are not a transfer');

  const offBy1c = findSelfTransferPairs([
    t({ id: 'a', accountId: 'checking', amount: 200, date: '2026-07-10' }),
    t({ id: 'b', accountId: 'savings', amount: -200.01, date: '2026-07-10' }),
  ]);
  assert.deepEqual([...offBy1c], [], 'amounts must match exactly');
});

test('one outflow claims only one counterpart', () => {
  const paired = findSelfTransferPairs([
    t({ id: 'out1', accountId: 'c', amount: 50, date: '2026-07-10' }),
    t({ id: 'in1', accountId: 's', amount: -50, date: '2026-07-10' }),
    t({ id: 'in2', accountId: 's', amount: -50, date: '2026-07-11' }),
  ]);
  assert.deepEqual([...paired].sort(), ['in1', 'out1']);
});

test('detailed pairing reports which account funded which', () => {
  const pairs = findSelfTransferPairsDetailed([
    t({ id: 'out', accountId: 'checking', amount: 471, date: '2026-07-31', name: 'Withdrawal to Vacation' }),
    t({ id: 'in', accountId: 'vacation', amount: -471, date: '2026-07-31', name: 'Deposit from Checking' }),
  ]);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].outAccountId, 'checking', 'funded from checking');
  assert.equal(pairs[0].inAccountId, 'vacation');
  assert.equal(pairs[0].amount, 471);
});

test('a payroll deposit has no funding account and so forms no pair', () => {
  // The $1,500 ACH into the brokerage: real external money, no counterpart.
  const pairs = findSelfTransferPairsDetailed([
    t({ id: 'ach', accountId: 'brokerage', amount: -1500, date: '2026-07-31', name: 'ACH deposit of $1500' }),
  ]);
  assert.deepEqual(pairs, []);
});

test('brokerage to Roth pairs with itself, not with the incoming payroll', () => {
  // All three are $1,500 on the same day — only the internal move may pair.
  const pairs = findSelfTransferPairsDetailed([
    t({ id: 'ach', accountId: 'brokerage', amount: -1500, date: '2026-07-31', name: 'ACH deposit' }),
    t({ id: 'out', accountId: 'brokerage', amount: 1500, date: '2026-07-31', name: 'Contribution to Roth' }),
    t({ id: 'roth', accountId: 'roth', amount: -1500, date: '2026-07-31', name: 'Contribution from Brokerage' }),
  ]);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].outAccountId, 'brokerage');
  assert.equal(pairs[0].inAccountId, 'roth');
  assert.equal(pairs[0].inId, 'roth', 'the ACH deposit is left alone');
});

test('an institution name must match on a word boundary, not a substring', () => {
  // Normalizing strips spaces, so a bare substring check made "Ally" match
  // RALLY HOUSE and "Discover" match DISCOVERY PLUS — real shopping silently
  // reclassified as a self-transfer and dropped out of the budget.
  assert.equal(looksLikeTransfer(t({ name: 'RALLY HOUSE #12' }), ['Ally']), false);
  assert.equal(looksLikeTransfer(t({ name: 'DISCOVERY PLUS', merchant: 'Discovery+' }), ['Discover']), false);
  assert.equal(looksLikeTransfer(t({ name: 'TALLY TECHNOLOGIES' }), ['Ally']), false);
  // Genuine mentions still match.
  assert.ok(looksLikeTransfer(t({ name: 'ALLY BANK TRANSFER' }), ['Ally']));
  assert.ok(looksLikeTransfer(t({ name: 'WITHDRAWAL CAPITAL ONE 360' }), ['Capital One']));
});
