import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeProfile } from './profile.ts';
import type { Profile } from '../db';

const TODAY = new Date(2026, 6, 31); // 2026-07-31

const profile = (o: Partial<Profile>): Profile => ({
  filingStatus: 'single', state: 'FL', stateRatePct: 0,
  hasW2: true, w2MonthlyGross: 6000, w2StartMonth: 1,
  has1099: false, income1099YTD: 0, income1099MonthlyOngoing: 0,
  taxSetAside: 0, payCadence: 'quarterly', taxOverride: null, ...o,
});

test('withholding is annualized like payroll — the start month cannot change the rate', () => {
  // ADP withholds as if monthly × 12 runs all year. A job started in July used
  // to compute its rate on 6 months of income — lower brackets, so the app
  // promised more take-home than any real paycheck delivered.
  const jan = summarizeProfile(profile({ w2StartMonth: 1 }), TODAY);
  const jul = summarizeProfile(profile({ w2StartMonth: 7 }), TODAY);
  assert.equal(jan.w2NetMonthly.toFixed(2), jul.w2NetMonthly.toFixed(2));
});

test('take-home tracks the ADP figure for a $6k/mo single filer in a no-tax state', () => {
  // ADP's actual statement: gross 6000.00, take-home 4906.83 (withheld 1093.17).
  // The model has no W-4 detail so it won't match to the cent — but it must be
  // in the neighborhood, and it must not EXCEED gross minus baseline FICA+fed.
  const s = summarizeProfile(profile({}), TODAY);
  const withheld = 6000 - s.w2NetMonthly;
  assert.ok(Math.abs(withheld - 1093.17) < 100,
    `modelled withholding ${withheld.toFixed(2)} should be within $100 of ADP's 1093.17`);
});

test('partial-year gross still drives the annual totals', () => {
  const s = summarizeProfile(profile({ w2StartMonth: 7 }), TODAY);
  assert.equal(s.w2AnnualGross, 6000 * 6, 'Jul-Dec = 6 months of gross');
});

test('1099 stacking still uses real (partial-year) W2 income', () => {
  // The marginal rate on 1099 income depends on actual taxable income, which
  // for a mid-year start IS the partial-year figure — annualizing here would
  // overstate the bracket the 1099 lands in.
  const midYear = summarizeProfile(profile({ w2StartMonth: 7, has1099: true, income1099YTD: 10000, income1099MonthlyOngoing: 2000 }), TODAY);
  const fullYear = summarizeProfile(profile({ w2StartMonth: 1, has1099: true, income1099YTD: 10000, income1099MonthlyOngoing: 2000 }), TODAY);
  assert.ok(midYear.estimate.federalOn1099 < fullYear.estimate.federalOn1099,
    'less W2 income underneath → the 1099 fills lower brackets');
});

test('no W2 means no W2 net', () => {
  const s = summarizeProfile(profile({ hasW2: false, w2MonthlyGross: 0 }), TODAY);
  assert.equal(s.w2NetMonthly, 0);
});
