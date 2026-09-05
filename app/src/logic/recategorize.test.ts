import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRecategorize, orphanedRules } from './recategorize.ts';
import type { PlanRow, PlanInput } from './recategorize.ts';

// The user's real accounts, as they sit in the accounts table.
const OWN = [
  { id: 'chk', names: ['Checking'], mask: '5897' },
  { id: 'vac', names: ['Vacation'], mask: '3016' },
  { id: 'tax', names: ['Tax'], mask: '8786' },
  { id: 'emg', names: ['Emergency Fund'], mask: '6540' },
  { id: 'card', names: ['Venture X'], mask: '0905' },
  { id: 'chase', names: ['CREDIT CARD', 'Prime Visa'], mask: '3700' },
];
const ENVELOPES = ['groceries', 'dining', 'transport', 'shopping', 'entertainment', 'other', 'subscriptions']
  .map((id, i) => ({ id, name: id[0].toUpperCase() + id.slice(1), monthlyLimit: 100, sort: i, color: null }));

const row = (o: Partial<PlanRow> & { id: string }): PlanRow => ({
  accountId: 'chk', name: null, merchant: null, amount: 10, date: '2026-09-01', pfc: null, pfcDetailed: null,
  envelopeId: null, excluded: 0, pinned: 0, isTransfer: 0, ...o,
});

const plan = (rows: PlanRow[], extra: Partial<PlanInput> = {}) => planRecategorize({
  rows, rules: [], envelopes: ENVELOPES, institutions: ['Capital One', 'Chase', 'Robinhood'],
  ownAccounts: OWN, liabilityIds: new Set(['card', 'chase']), ...extra,
});

const byId = (ups: ReturnType<typeof planRecategorize>) => Object.fromEntries(ups.map((u) => [u.id, u]));

test('the vacation-fund transfer: paired, and its stray envelope comes off', () => {
  // Exactly the on-device rows: Plaid called the withdrawal TRAVEL, the app had
  // filed it under Other, and the deposit side was already flagged.
  const ups = byId(plan([
    row({ id: 'out', accountId: 'chk', amount: 471, name: 'Withdrawal to Vacation ***********', pfc: 'TRAVEL', envelopeId: 'other', isTransfer: 1 }),
    row({ id: 'in', accountId: 'vac', amount: -471, name: 'Deposit from Checking ***********', pfc: 'TRANSFER_IN', isTransfer: 1 }),
  ]));
  assert.deepEqual(ups.out, { id: 'out', envelopeId: null, excluded: 0, isTransfer: 1, reason: 'paired' });
  assert.equal(ups.in, undefined, 'the deposit side was already right');
});

test('the same withdrawal is a transfer before its deposit side has synced', () => {
  const ups = plan([
    row({ id: 'out', accountId: 'chk', amount: 471, name: 'Withdrawal to Vacation ***********', pfc: 'TRAVEL', envelopeId: 'other' }),
  ]);
  assert.equal(ups.length, 1);
  assert.equal(ups[0].reason, 'names own account');
  assert.equal(ups[0].envelopeId, null);
  assert.equal(ups[0].isTransfer, 1);
});

test('a provable transfer beats a pin and beats a rule', () => {
  const ups = byId(plan([
    row({ id: 'out', accountId: 'chk', amount: 471, name: 'Withdrawal to Vacation ***********', pfc: 'TRAVEL', envelopeId: 'shopping', pinned: 1 }),
    row({ id: 'in', accountId: 'vac', amount: -471, name: 'Deposit from Checking ***********', pfc: 'TRANSFER_IN', isTransfer: 1 }),
  ], { rules: [{ key: 'withdrawaltovacation', envelopeId: 'shopping', excluded: 0 }] }));
  assert.equal(ups.out.envelopeId, null);
  assert.equal(ups.out.isTransfer, 1);
});

test('a pin keeps its envelope and only loses the transfer flag', () => {
  // Klarna: LOAN_PAYMENTS, filed under Shopping by hand, flag never cleared.
  const ups = plan([
    row({ id: 'k', accountId: 'card', amount: 88.35, name: 'Klarna', merchant: 'Klarna', pfc: 'LOAN_PAYMENTS', envelopeId: 'shopping', pinned: 1, isTransfer: 1 }),
  ], { rules: [{ key: 'klarna', envelopeId: 'shopping', excluded: 0 }] });
  assert.deepEqual(ups, [{ id: 'k', envelopeId: 'shopping', excluded: 0, isTransfer: 0, reason: 'pinned' }]);
});

test('a pinned row with no envelope is never healed from the rule', () => {
  // The bug that turned a self-transfer into Shopping. No counterpart here and
  // no own-account name, so it is not provable — and it stays exactly as pinned.
  const ups = plan([
    row({ id: 'p', accountId: 'chk', amount: 60, name: 'Some Payee', merchant: 'Some Payee', pinned: 1, isTransfer: 1 }),
  ], { rules: [{ key: 'somepayee', envelopeId: 'shopping', excluded: 0 }] });
  assert.deepEqual(ups, [{ id: 'p', envelopeId: null, excluded: 0, isTransfer: 0, reason: 'pinned' }]);
});

test('a card purchase no longer pairs with a coincidental deposit', () => {
  // $9.19 on the credit card, $9.19 into checking the day before — both had
  // been flagged as an internal move while keeping their envelopes.
  const ups = byId(plan([
    row({ id: 'buy', accountId: 'card', amount: 9.19, date: '2026-05-23', name: 'ELAEN K BUSAN CO., LTD.', pfc: 'GENERAL_MERCHANDISE', envelopeId: 'shopping', isTransfer: 1 }),
    row({ id: 'dep', accountId: 'chk', amount: -9.19, date: '2026-05-22', name: 'ARAN GAIN', pfc: 'OTHER', envelopeId: 'other', isTransfer: 1 }),
  ]));
  assert.deepEqual(ups.buy, { id: 'buy', envelopeId: 'shopping', excluded: 0, isTransfer: 0, reason: 'spend' });
  assert.deepEqual(ups.dep, { id: 'dep', envelopeId: 'other', excluded: 0, isTransfer: 0, reason: 'spend' });
});

test('paying a card from checking is a transfer on both sides', () => {
  const ups = byId(plan([
    row({ id: 'out', accountId: 'chk', amount: 92.48, date: '2026-07-03', name: 'CHASE CREDIT CRD', pfc: 'LOAN_PAYMENTS', isTransfer: 1 }),
    row({ id: 'in', accountId: 'chase', amount: -92.48, date: '2026-07-02', name: 'Payment Thank You-Mobile', pfc: 'LOAN_DISBURSEMENTS', envelopeId: 'other', isTransfer: 1 }),
  ]));
  assert.equal(ups.out, undefined);
  assert.deepEqual(ups.in, { id: 'in', envelopeId: null, excluded: 0, isTransfer: 1, reason: 'paired' });
});

test('"Deposit from Tax" is a move from the Tax savings pot, not a tax refund', () => {
  const ups = plan([
    row({ id: 'd', accountId: 'chk', amount: -276.25, date: '2026-06-01', name: 'Deposit from Tax ***********', pfc: 'INCOME', pfcDetailed: 'INCOME_TAX_REFUND' }),
  ]);
  assert.equal(ups.length, 1);
  assert.equal(ups[0].isTransfer, 1);
  assert.equal(ups[0].reason, 'names own account');
});

test('rules still file unpinned rows, above the heuristics', () => {
  const ups = byId(plan([
    // Zelle-style payment to a person the user marked as a bill.
    row({ id: 'z', accountId: 'chk', amount: 148, name: 'Patrick Shepherd', merchant: 'Patrick Shepherd', pfc: 'TRANSFER_OUT', isTransfer: 1 }),
    // Ordinary rule.
    row({ id: 'w', accountId: 'card', amount: 42, name: 'WALMART #123', merchant: 'Walmart', pfc: 'GENERAL_MERCHANDISE', envelopeId: 'shopping' }),
  ], { rules: [
    { key: 'patrickshepherd', envelopeId: null, excluded: 1 },
    { key: 'walmart', envelopeId: 'groceries', excluded: 0 },
  ] }));
  assert.deepEqual(ups.z, { id: 'z', envelopeId: null, excluded: 1, isTransfer: 0, reason: 'rule' });
  assert.deepEqual(ups.w, { id: 'w', envelopeId: 'groceries', excluded: 0, isTransfer: 0, reason: 'rule' });
});

test('heuristic transfers, non-spend, and plain spend behave as before', () => {
  const ups = byId(plan([
    row({ id: 'rh', accountId: 'chk', amount: 571.34, name: 'Robinhood', merchant: 'Robinhood', pfc: 'TRANSFER_OUT' }),
    row({ id: 'pay', accountId: 'chk', amount: -2406.83, name: 'WEKIVA SOFTWARE', pfc: 'INCOME', envelopeId: 'other' }),
    row({ id: 'trip', accountId: 'card', amount: 120, name: 'DELTA AIR', pfc: 'TRAVEL' }),
    row({ id: 'kept', accountId: 'card', amount: 12, name: 'CHIPOTLE', pfc: 'FOOD_AND_DRINK', envelopeId: 'groceries' }),
  ]));
  assert.equal(ups.rh.reason, 'looks like transfer');
  assert.deepEqual(ups.pay, { id: 'pay', envelopeId: null, excluded: 0, isTransfer: 0, reason: 'non-spend' });
  assert.equal(ups.trip.envelopeId, 'other', 'no Travel envelope exists, so it lands in Other');
  assert.equal(ups.kept, undefined, 'an envelope a spend row already has is left alone');
});

test('the plan is idempotent', () => {
  const rows = [
    row({ id: 'out', accountId: 'chk', amount: 471, name: 'Withdrawal to Vacation ***********', pfc: 'TRAVEL', envelopeId: 'other' }),
    row({ id: 'in', accountId: 'vac', amount: -471, name: 'Deposit from Checking ***********', pfc: 'TRANSFER_IN' }),
    row({ id: 'k', accountId: 'card', amount: 88.35, name: 'Klarna', pfc: 'LOAN_PAYMENTS', envelopeId: 'shopping', pinned: 1, isTransfer: 1 }),
    row({ id: 'trip', accountId: 'card', amount: 120, name: 'DELTA AIR', pfc: 'TRAVEL' }),
  ];
  const first = plan(rows);
  assert.ok(first.length > 0);
  const applied = rows.map((r) => {
    const u = first.find((x) => x.id === r.id);
    return u ? { ...r, envelopeId: u.envelopeId, excluded: u.excluded, isTransfer: u.isTransfer } : r;
  });
  assert.deepEqual(plan(applied), []);
});

test('a rule that every hand-filed row of its payee contradicts was the one-off', () => {
  const amazon = (o: Partial<PlanRow> & { id: string }) =>
    row({ merchant: 'Amazon', name: 'Amazon.com*5Q9GE06D0', pfc: 'GENERAL_MERCHANDISE', ...o });
  const rows = [
    amazon({ id: 'food', envelopeId: 'groceries', pinned: 1 }),   // filed by hand, later
    amazon({ id: 'a1', envelopeId: 'health' }),                   // fanned out by the rule
    amazon({ id: 'a2', envelopeId: 'health' }),
    amazon({ id: 'kept', envelopeId: 'shopping' }),               // never touched by the rule
    row({ id: 'prime', merchant: 'Amazon Prime', envelopeId: 'subscriptions', pinned: 1 }), // a different merchant
    row({ id: 'c1', merchant: 'Costco', envelopeId: 'groceries', pinned: 1 }),
    row({ id: 'c2', merchant: 'Costco', envelopeId: 'shopping', pinned: 1 }),
    row({ id: 'c3', merchant: 'Costco', envelopeId: 'groceries' }),
    row({ id: 'w1', merchant: 'Walmart', envelopeId: 'groceries' }),
    row({ id: 'p1', merchant: 'Patrick Shepherd', pfc: 'TRANSFER_OUT', envelopeId: null, excluded: 0, pinned: 1 }),
    row({ id: 'p2', merchant: 'Patrick Shepherd', pfc: 'TRANSFER_OUT', envelopeId: null, excluded: 1 }),
  ];
  const orphans = orphanedRules(rows, [
    { key: 'amazon', envelopeId: 'health', excluded: 0 },
    { key: 'costco', envelopeId: 'groceries', excluded: 0 },   // one pin agrees, one dissents: stays
    { key: 'walmart', envelopeId: 'groceries', excluded: 0 },  // no pins: nothing contradicts it
    { key: 'patrickshepherd', envelopeId: null, excluded: 1 }, // the pin is non-spend too: stays
  ]);
  assert.deepEqual(orphans.map((o) => o.key), ['amazon']);
  assert.deepEqual([...orphans[0].filedIds].sort(), ['a1', 'a2']);
});

test('a pinned row the transfer detector overruled is not evidence about a rule', () => {
  const orphans = orphanedRules([
    row({ id: 'x', merchant: 'Robinhood', pfc: 'TRANSFER_OUT', envelopeId: null, pinned: 1, isTransfer: 1 }),
    row({ id: 'y', merchant: 'Robinhood', envelopeId: 'shopping' }),
  ], [{ key: 'robinhood', envelopeId: 'shopping', excluded: 0 }]);
  assert.deepEqual(orphans, []);
});
