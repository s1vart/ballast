import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeTransfer, findSelfTransferPairs, findSelfTransferPairsDetailed, namesOwnAccount } from './transfers.ts';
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

// The user's real Capital One layout: checking plus three named savings pots.
const OWN = [
  { id: 'chk', names: ['Checking'], mask: '5897' },
  { id: 'vac', names: ['Vacation'], mask: '3016' },
  { id: 'tax', names: ['Tax'], mask: '8786' },
  { id: 'emg', names: ['Emergency Fund', 'Backup'], mask: '6540' },
  { id: 'card', names: ['Venture X'], mask: '0905' },
];

test('a row that names another of your own accounts in transfer words is a self-transfer', () => {
  // Plaid filed this one as TRAVEL; the bank's own description says otherwise.
  assert.ok(namesOwnAccount(t({ accountId: 'chk', name: 'Withdrawal to Vacation ***********' }), OWN));
  assert.ok(namesOwnAccount(t({ accountId: 'vac', name: 'Deposit from Checking ***********', amount: -471 }), OWN));
  // Plaid called this a tax refund. It came out of the user's own "Tax" savings.
  assert.ok(namesOwnAccount(t({ accountId: 'chk', name: 'Deposit from Tax ***********', amount: -276.25 }), OWN));
  // A nickname counts, so a renamed pot still resolves.
  assert.ok(namesOwnAccount(t({ accountId: 'chk', name: 'Withdrawal to Backup ***********' }), OWN));
  // Last-four works when the bank prints a mask instead of a name.
  assert.ok(namesOwnAccount(t({ accountId: 'chk', name: 'Online Transfer to SAV ...3016' }), OWN));
  assert.ok(namesOwnAccount(t({ accountId: 'chk', name: 'TRANSFER FROM CHK XXXX8786' }), OWN));
});

test('naming an account is not enough without the move phrase', () => {
  // Real spending whose merchant happens to contain an account name.
  assert.equal(namesOwnAccount(t({ accountId: 'card', name: 'VACATION RENTALS INC' }), OWN), false);
  assert.equal(namesOwnAccount(t({ accountId: 'card', name: 'TAX SERVICE LLC' }), OWN), false);
  assert.equal(namesOwnAccount(t({ accountId: 'card', name: 'Payment to Vacation Express' }), OWN), false);
  // "Vacation" inside a longer word.
  assert.equal(namesOwnAccount(t({ accountId: 'chk', name: 'Withdrawal to Vacationville Resort' }), OWN), false);
  // Money to someone else, described with the same verbs.
  assert.equal(namesOwnAccount(t({ accountId: 'chk', name: 'Transfer to Patrick Shepherd' }), OWN), false);
  // An account can't name itself — a lone "Checking" saying "Deposit from Checking".
  assert.equal(namesOwnAccount(t({ accountId: 'chk', name: 'Deposit from Checking' }), [OWN[0]]), false);
  // Nothing to match against.
  assert.equal(namesOwnAccount(t({ accountId: 'chk', name: 'Withdrawal to Vacation' }), []), false);
});

test('a credit-card purchase never pairs as the sending side of a transfer', () => {
  const liabilityIds = new Set(['card']);
  // The real false match: a $9.19 card purchase and a $9.19 deposit into checking a day later.
  const none = findSelfTransferPairs([
    t({ id: 'buy', accountId: 'card', amount: 9.19, date: '2026-05-23', name: 'ELAEN K BUSAN CO., LTD.' }),
    t({ id: 'dep', accountId: 'chk', amount: -9.19, date: '2026-05-22', name: 'ARAN GAIN' }),
  ], 3, { liabilityIds });
  assert.deepEqual([...none], []);
  // Paying the card FROM checking still pairs: the card is the receiving side.
  const pay = findSelfTransferPairs([
    t({ id: 'out', accountId: 'chk', amount: 92.48, date: '2026-07-03', name: 'CHASE CREDIT CRD' }),
    t({ id: 'in', accountId: 'card', amount: -92.48, date: '2026-07-02', name: 'Payment Thank You-Mobile' }),
  ], 3, { liabilityIds });
  assert.deepEqual([...pay].sort(), ['in', 'out']);
  // Without the account list the old behaviour stands.
  const legacy = findSelfTransferPairs([
    t({ id: 'buy', accountId: 'card', amount: 9.19, date: '2026-05-23' }),
    t({ id: 'dep', accountId: 'chk', amount: -9.19, date: '2026-05-22' }),
  ]);
  assert.deepEqual([...legacy].sort(), ['buy', 'dep']);
  // The detailed variant applies the same rule.
  const detailed = findSelfTransferPairsDetailed([
    t({ id: 'buy', accountId: 'card', amount: 9.19, date: '2026-05-23' }),
    t({ id: 'dep', accountId: 'chk', amount: -9.19, date: '2026-05-22' }),
  ], 3, { liabilityIds });
  assert.deepEqual(detailed, []);
});

test('a debit reversed in its own account does not claim a deposit elsewhere', () => {
  // September 2026: payroll put $1,500 straight into the brokerage on the 1st.
  // On the 2nd, checking shows $1,500 out to Robinhood and $1,500 back from
  // Robinhood — a pull that was returned. The brokerage deposit is the
  // employer's money, not checking's, and take-home has to keep it.
  const rows = [
    t({ id: 'payroll-leg', accountId: 'brokerage', amount: -1500, date: '2026-09-01', name: 'ACH deposit of $1500 into Robinhood Brokerage account ending in 2899 - TRANSFER' }),
    t({ id: 'pull', accountId: 'chk', amount: 1500, date: '2026-09-02', name: 'Robinhood', merchant: 'Robinhood' }),
    t({ id: 'returned', accountId: 'chk', amount: -1500, date: '2026-09-02', name: 'Robinhood', merchant: 'Robinhood' }),
  ];
  assert.deepEqual([...findSelfTransferPairs(rows, 3)], []);
  assert.deepEqual(findSelfTransferPairsDetailed(rows, 3), []);
  // Under different payees the two checking rows are two separate events, not
  // a reversal, and the ordinary cross-account pairing still applies.
  const distinct = findSelfTransferPairs([
    t({ id: 'in', accountId: 'savings', amount: -1500, date: '2026-09-01', name: 'Deposit from Checking' }),
    t({ id: 'out', accountId: 'chk', amount: 1500, date: '2026-09-02', name: 'Withdrawal to Savings' }),
    t({ id: 'refund', accountId: 'chk', amount: -1500, date: '2026-09-02', name: 'ACME REFUND' }),
  ], 3);
  assert.deepEqual([...distinct].sort(), ['in', 'out']);
  // Beyond the window it is not a reversal either.
  const late = findSelfTransferPairs([
    t({ id: 'dep', accountId: 'brokerage', amount: -1500, date: '2026-09-01', name: 'ACH deposit' }),
    t({ id: 'pull', accountId: 'chk', amount: 1500, date: '2026-09-02', name: 'Robinhood' }),
    t({ id: 'back', accountId: 'chk', amount: -1500, date: '2026-09-20', name: 'Robinhood' }),
  ], 3);
  assert.deepEqual([...late].sort(), ['dep', 'pull']);
});
