import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileTaxYear, estimate1099Tax, federalTax, STD_DEDUCTION } from './tax.ts';

// The real case: W2 started in August at $6,000/mo, plus $17,750 of 1099, in
// Florida (no state income tax).
const REAL = {
  filing: 'single' as const,
  stateRatePct: 0,
  w2MonthlyGross: 6000,
  w2MonthsWorked: 5,     // Aug-Dec
  annual1099Net: 17750,
};

test('a mid-year start is over-withheld, and the excess offsets the whole bill', () => {
  const r = reconcileTaxYear(REAL);
  assert.equal(r.w2.gross, 30000);

  // Payroll annualises $6,000/mo to $72,000 and withholds against that.
  const annualisedFed = federalTax(72000 - STD_DEDUCTION.single, 'single');
  assert.equal(r.w2.federalWithheld, Math.round((annualisedFed / 12) * 5 * 100) / 100);

  // Withheld more federal tax than the W2 wages alone could owe.
  const w2Alone = federalTax(30000 - STD_DEDUCTION.single, 'single');
  assert.ok(r.w2.federalWithheld > w2Alone, 'over-withheld');

  // So the reconciliation asks for less than the isolated 1099 estimate.
  const isolated = estimate1099Tax({
    filing: 'single', w2AnnualGross: 30000, annual1099Net: 17750, stateRatePct: 0,
  });
  assert.ok(r.setAsideNeeded < isolated.total,
    `reconciled ${r.setAsideNeeded} should be below the isolated estimate ${isolated.total}`);
  assert.ok(Math.abs(isolated.total - r.setAsideNeeded - 1500) < 60,
    'the difference is the ~$1,500 of excess withholding');
});

test('the pieces sum to the bottom line', () => {
  const r = reconcileTaxYear(REAL);
  assert.equal(
    Math.round((r.combined.federalOwed + r.selfEmployed.seTax + r.combined.stateOwed) * 100) / 100,
    r.combined.totalOwed
  );
  assert.equal(
    Math.round((r.combined.totalOwed - r.combined.totalWithheld) * 100) / 100,
    r.balance
  );
  assert.equal(r.setAsideNeeded, Math.max(0, r.balance));
});

test('self-employment tax is never covered by payroll withholding', () => {
  // Even with a full year of wages and heavy withholding, SE tax stands alone.
  const r = reconcileTaxYear({ ...REAL, w2MonthsWorked: 12 });
  assert.ok(r.selfEmployed.seTax > 2000);
  assert.ok(r.combined.totalOwed >= r.selfEmployed.seTax);
});

test('a full-year W2 with no 1099 comes out roughly square', () => {
  const r = reconcileTaxYear({ ...REAL, w2MonthsWorked: 12, annual1099Net: 0 });
  assert.equal(r.selfEmployed.seTax, 0);
  assert.ok(Math.abs(r.balance) < 1, 'withheld ≈ owed when payroll annualises correctly');
  assert.equal(r.setAsideNeeded, 0);
});

test('over-withholding beyond the total bill reports a refund, not a negative reserve', () => {
  const r = reconcileTaxYear({ ...REAL, w2MonthsWorked: 11, annual1099Net: 0 });
  assert.ok(r.balance < 0, 'expected refund');
  assert.equal(r.setAsideNeeded, 0, 'never reserve a negative amount');
});

test('state tax applies to both income types', () => {
  const noState = reconcileTaxYear(REAL);
  const withState = reconcileTaxYear({ ...REAL, stateRatePct: 5 });
  assert.equal(withState.combined.stateOwed, Math.round((30000 + 17750) * 0.05 * 100) / 100);
  assert.equal(withState.w2.stateWithheld, 30000 * 0.05);
  assert.ok(withState.combined.totalOwed > noState.combined.totalOwed);
});

test('FICA is reported but not reconciled — it is exact on actual wages', () => {
  const r = reconcileTaxYear(REAL);
  assert.equal(r.w2.ficaWithheld, Math.round((30000 * 0.062 + 30000 * 0.0145) * 100) / 100);
  // It must not appear in the owed/withheld comparison.
  assert.equal(
    Math.round((r.combined.federalOwed + r.selfEmployed.seTax + r.combined.stateOwed) * 100) / 100,
    r.combined.totalOwed
  );
});
