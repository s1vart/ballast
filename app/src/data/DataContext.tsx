import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { AppState } from 'react-native';
import type { Account } from '../types';
import { isCash, isLiability, isInvestment, displayName } from '../types';
import * as db from '../db';
import {
  paycheck, projectEndOfMonth, monthTrajectory, daysLeftInMonth, projectableBills,
  PaycheckConfig, PaycheckBreakdown, Recurring, TrajectoryPoint,
} from '../logic/finance';
import { TaxEstimate, reconcileTaxYear, TaxYearReconciliation } from '../logic/tax';
import { summarizeProfile } from '../logic/profile';
import { detectRecurringTransfers, RecurringTransfer } from '../logic/recurringTransfers';
import { detectRecurringCharges, chargeFor, RecurringCharge } from '../logic/subscriptions';
import { detectPaychecks, incomeEventsForPeriod, paycheckLegsOn, primaryPayAccountId, IncomeEvent, PaycheckPattern, PaycheckLeg } from '../logic/payday';
import { budgetPeriodFor, daysLeftInPeriod, BudgetPeriod } from '../logic/budgetPeriod';
import { normName } from '../logic/merchants';
import { findSelfTransferPairs, findSelfTransferPairsDetailed } from '../logic/transfers';
import { goalCurrent, goalMonthly, monthlyDepositsInto, resolveGoalAccountId } from '../logic/goals';
import { fetchPlaidAccounts, fetchTxnSync, fetchInvestmentTxns, commitTxnSync, forceRefresh, SyncError, ItemStatus } from '../api';
import { connectBank, repairBank } from '../plaidLink';

export interface TaxSummary {
  w2AnnualGross: number;
  annual1099Net: number;
  estimate: TaxEstimate;
  annualTax: number;      // estimate.total, or the user's override
  overridden: boolean;
  targetToDate: number;   // how much should be set aside by now (prorated by 1099 earned)
  setAside: number;
  gap: number;            // setAside - targetToDate (positive = ahead, negative = behind)
  nextQuarterly: { label: string; due: Date } | null;
}

export interface BallastData {
  loading: boolean;
  onboarded: boolean;
  profile: db.Profile | null;
  accounts: Account[];
  categories: db.Category[];
  spentByCategory: Record<string, number>;
  avgSpendByCategory: Record<string, number>;
  transactions: db.BankTxn[];
  pendingByAccount: Record<string, number>;
  recurring: Recurring[];
  goals: db.Goal[];
  recurringTransfers: RecurringTransfer[];
  detectedCharges: RecurringCharge[]; // repeating charges found in the feed — candidates to track
  depositTxns: db.BankTxn[];          // inflows across accounts — what goal contributions are measured from
  ignoreCharge: (key: string, label: string) => Promise<void>; // dismiss a wrong 'repeating charge' suggestion
  setTransactionBudgetMonth: (id: string, month: string | null) => Promise<void>; // count it toward another month
  income: db.Income[];
  paycheckConfig: PaycheckConfig;
  breakdown: PaycheckBreakdown;
  savingsTransfer: number;
  // derived
  totalCash: number;    // depository accounts only (excludes card/loan debt)
  cardDebt: number;     // sum of credit/loan balances owed
  investmentsTotal: number; // brokerage + retirement value (asset, not cash)
  netWorth: number;     // totalCash + investments - cardDebt
  checkingBalance: number;
  monthlyNetIncome: number;
  goalContributions: number; // Σ monthly contributions across goals — money leaving checking
  goalContributionRows: Array<{ id: string; label: string; amount: number }>; // per-goal, for the breakdown
  projection: number;
  trajectory: TrajectoryPoint[];
  period: BudgetPeriod;               // the current payday-to-payday budget window
  periodStartBalance: number | null;  // measured checking balance when the period opened
  payPattern: PaycheckPattern | null; // detected paycheck (amount = the share landing in checking)
  paycheckTotal: number;              // FULL take-home this period, summed across every account it split into
  paycheckLegs: PaycheckLeg[];        // where each part of it landed
  incomeEvents: IncomeEvent[];        // this month's paydays: observed + still expected
  daysLeft: number;
  projectedAnnualIncome: number;
  tax: TaxSummary | null;
  taxYear: TaxYearReconciliation | null; // full-year reconciliation by income type
  today: Date;
  // actions
  refresh: () => Promise<void>;
  completeOnboarding: (profile: db.Profile, startingAccounts: Array<{ name: string; balance: number }>) => Promise<void>;
  updateProfile: (patch: Partial<db.Profile>) => Promise<void>;
  addExpense: (categoryId: string, amount: number, note?: string) => Promise<void>;
  addAccount: (name: string, balance: number) => Promise<void>;
  updateAccountMeta: (id: string, f: { nickname: string | null; color: string | null }) => Promise<void>;
  reorderAccounts: (ids: string[]) => Promise<void>;
  setAccountHidden: (id: string, hidden: boolean) => Promise<void>;
  updatePaycheck: (cfg: PaycheckConfig) => Promise<void>;
  setCategoryLimit: (id: string, limit: number) => Promise<void>;
  setBudgets: (limits: Record<string, number>) => Promise<void>;
  addCategory: (name: string, limit: number, color?: string | null) => Promise<void>;
  updateCategory: (id: string, f: { name: string; monthlyLimit: number; color?: string | null }) => Promise<void>;
  deleteCategory: (id: string) => Promise<void>;
  syncTransactions: () => Promise<number>;
  lastSyncedAt: number | null; // epoch ms of the last successful pull (auto or manual)
  syncErrors: SyncError[];     // institutions that failed on the last sync (empty = all healthy)
  itemStatuses: ItemStatus[];  // per-institution freshness — a bank can be error-free AND stale
  serverUnreachable: boolean;  // the whole backend is down/off-VPN, distinct from a per-bank failure
  reassignTransaction: (id: string, envelopeId: string | null, forPayee?: boolean) => Promise<void>; // forPayee: also a rule for the payee's other rows
  setTransactionExcluded: (id: string, excluded: boolean, forPayee?: boolean) => Promise<void>;
  syncBank: () => Promise<number>;
  linkBank: () => Promise<{ institution: string | null; count: number }>;
  repairItem: (itemId: string, accountSelection: boolean) => Promise<void>; // in-place re-auth, keeps ids + categorizations
  restartOnboarding: () => Promise<void>;
  addRecurring: (name: string, category: string, amount: number, dayOfMonth: number, cadence?: 'monthly' | 'yearly', month?: number | null, kind?: 'bill' | 'subscription') => Promise<void>;
  updateRecurring: (id: string, f: { name: string; category: string; amount: number; dayOfMonth: number; cadence?: 'monthly' | 'yearly'; month?: number | null; kind?: 'bill' | 'subscription' }) => Promise<void>;
  deleteRecurring: (id: string) => Promise<void>;
  markTransactionRecurring: (id: string, kind: 'bill' | 'subscription', cadence: 'monthly' | 'yearly') => Promise<void>;
  getEnvelopeTransactions: (categoryId: string) => Promise<db.EnvelopeTxn[]>;
  getAccountTransactions: (accountId: string) => Promise<db.BankTxn[]>;
  getMonthCharges: (month: string) => Promise<db.BankTxn[]>; // 'YYYY-MM'
  getTxnMonths: () => Promise<string[]>;
  addGoal: (f: { name: string; target: number; current: number; monthly: number; color: string; accountId?: string | null; contributionKey?: string | null; targetDate?: string | null; trackMode?: 'balance' | 'contributions' }) => Promise<void>;
  updateGoal: (id: string, f: { name: string; target: number; current: number; monthly: number; color?: string; accountId?: string | null; contributionKey?: string | null; targetDate?: string | null; trackMode?: 'balance' | 'contributions' }) => Promise<void>;
  deleteGoal: (id: string) => Promise<void>;
  addIncome: (f: { kind: db.IncomeKind; label: string; amount: number; date: string }) => Promise<void>;
  deleteIncome: (id: string) => Promise<void>;
}

const Ctx = createContext<BallastData | null>(null);

export function DataProvider({ children }: { children: React.ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [onboarded, setOnboarded] = useState(false);
  const [profile, setProfileState] = useState<db.Profile | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<db.Category[]>([]);
  const [spentByCategory, setSpent] = useState<Record<string, number>>({});
  const [recurring, setRecurring] = useState<Recurring[]>([]);
  const [goals, setGoals] = useState<db.Goal[]>([]);
  const [income, setIncome] = useState<db.Income[]>([]);
  const [paycheckConfig, setPc] = useState<PaycheckConfig>({ grossAnnual: 98000, contribPct: 8, matchPct: 4, taxPct: 26 });
  const [savingsTransfer, setTransfer] = useState(0);
  const [transactions, setTransactions] = useState<db.BankTxn[]>([]);
  const [incomeTxns, setIncomeTxns] = useState<db.BankTxn[]>([]);
  const [chargeTxns, setChargeTxns] = useState<db.BankTxn[]>([]);
  const [pairingTxns, setPairingTxns] = useState<db.BankTxn[]>([]);
  const [periodStartBalance, setPeriodStartBalance] = useState<number | null>(null);
  const [ignoredCharges, setIgnoredCharges] = useState<Array<{ key: string; label: string }>>([]);
  const [avgSpendByCategory, setAvgSpend] = useState<Record<string, number>>({});
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [syncErrors, setSyncErrors] = useState<SyncError[]>([]);
  const [itemStatuses, setItemStatuses] = useState<ItemStatus[]>([]);
  const [serverUnreachable, setServerUnreachable] = useState(false);
  const [period, setPeriod] = useState<BudgetPeriod>(() => budgetPeriodFor(null, new Date()));

  const refresh = useCallback(async () => {
    // Two phases on purpose: the budget period runs payday-to-payday, so the
    // spend queries can't be issued until the paycheck rhythm is known.
    const incomeTxns = await db.getIncomeTxns();
    const payAcct = primaryPayAccountId(incomeTxns);
    const detected = detectPaychecks(incomeTxns, payAcct)[0] ?? null;
    const period = budgetPeriodFor(detected?.nominalDay ?? null, new Date());

    const [ob, prof, acc, cats, spent, syncedSpend, avgSpend, rec, gls, inc, txns, pc, tr, chargeTxns, ignored, pairing] = await Promise.all([
      db.isOnboarded(), db.getProfile(), db.getAccounts(), db.getCategories(), db.getMonthSpend(period), db.getSyncedSpendByCategory(period), db.getAvgMonthlySpendByCategory(),
      db.getRecurring(), db.getGoals(), db.getIncome(), db.getBankTxns(), db.getPaycheckConfig(), db.getSavingsTransfer(), db.getChargeTxns(), db.getIgnoredCharges(), db.getTxnsForPairing(),
    ]);
    setPeriod(period);
    // Needs the period, so it can't join the parallel batch above.
    const payAcctForStart = primaryPayAccountId(incomeTxns);
    setPeriodStartBalance(payAcctForStart ? await db.getPeriodStartBalance(payAcctForStart, period.start) : null);
    // Envelope spend = manual expenses + categorized synced transactions.
    const merged: Record<string, number> = { ...spent };
    for (const [k, v] of Object.entries(syncedSpend)) merged[k] = (merged[k] ?? 0) + v;
    setOnboarded(ob); setProfileState(prof);
    setAccounts(acc); setCategories(cats); setSpent(merged); setAvgSpend(avgSpend); setTransactions(txns); setIncomeTxns(incomeTxns); setChargeTxns(chargeTxns); setIgnoredCharges(ignored); setPairingTxns(pairing);
    setRecurring(rec); setGoals(gls); setIncome(inc); setPc(pc); setTransfer(tr);
    setLoading(false);
  }, []);

  // Pull balances + transactions from the Pi (best-effort; server may be offline
  // or Tailscale off). Reachable from anywhere the phone has Tailscale on.
  const syncAll = useCallback(async (): Promise<boolean> => {
    let step = 'start';
    try {
      step = 'fetchAccounts';
      const remote = await fetchPlaidAccounts();  // free accountsGet balances
      step = 'upsertAccounts';
      await db.upsertAccounts(remote.accounts, {
        okItemIds: remote.okItems,
        partial: remote.errors.length > 0,
        serverHasItems: remote.items.length > 0,
      });
      step = 'fetchTxnSync';
      const d = await fetchTxnSync();             // cursor-based txn delta
      step = 'applyTxnSync';
      await db.applyTxnSync(d);
      step = 'commit';
      // Only now is the delta safely on disk, so it's safe for the server to
      // forget it. If applyTxnSync threw, we never get here and the same delta
      // arrives again next sync — which is how the removal of that phantom
      // pending charge should have reached us the first time.
      if (Object.keys(d.cursors).length > 0) await commitTxnSync(d.cursors);
      // Brokerage activity comes from a different Plaid product, so it needs its
      // own call — without it a direct deposit into a brokerage moves the
      // balance but never appears as a transaction. Best-effort: a brokerage
      // that can't report must not fail the whole sync.
      let investErrors: SyncError[] = [];
      try {
        step = 'fetchInvestments';
        const inv = await fetchInvestmentTxns();
        step = 'applyInvestments';
        await db.applyTxnSync(inv);
        step = 'pruneInvestments';
        const pruned = await db.pruneInvestmentWindow(inv.added);
        if (pruned > 0) console.log('[ballast sync] dropped', pruned, 'brokerage row(s) no longer reported');
        investErrors = inv.errors;
      } catch (e) {
        // Best-effort still means visible. Logging to the console and moving on
        // is indistinguishable from having no brokerage activity at all, which
        // is how a Roth showed a live balance with nothing behind it and no
        // indication anything had failed.
        investErrors = [{
          item_id: 'investments', institution: 'Brokerage', code: 'INVESTMENTS_UNAVAILABLE',
          message: String(e).slice(0, 140), needsRelink: false,
        }];
      }
      step = 'refresh';
      await refresh();
      setLastSyncedAt(Date.now());
      // Balance and transaction failures are the same underlying broken item —
      // dedupe by item so the banner names each institution once.
      const byItem = new Map<string, SyncError>();
      for (const e of [...remote.errors, ...d.errors, ...investErrors]) byItem.set(e.item_id, e);
      setSyncErrors([...byItem.values()]);
      setItemStatuses(remote.items);
      setServerUnreachable(false);
      return true;
    } catch (e) {
      // Reaching nothing at all is a different failure from one bad bank; don't
      // let it clear (or masquerade as) per-institution errors.
      console.log('[ballast sync] skipped at step:', step, '::', String(e).slice(0, 200));
      setServerUnreachable(true);
      return false;
    }
  }, [refresh]);

  // First load + auto-sync with retry — on a cold start the Tailscale VPN often
  // isn't up yet, so the first attempt fails; retry on a short backoff until one
  // lands (then stop). Without this the user had to hit Sync manually.
  useEffect(() => {
    let alive = true;
    (async () => {
      // Recategorize before the first paint, not just after a sync. A schema
      // migration that adds a derived column (isTransfer) would otherwise stay
      // unpopulated for as long as the server is unreachable, showing stale
      // categories with no clue why.
      // Sweep orphaned pendings before the first paint. Their resolution can be
      // lost permanently when a sync delta fails to store (the server cursor
      // has already advanced), so nothing else will ever clear them.
      try {
        const n = await db.pruneStalePending();
        if (n > 0) console.log('[ballast] pruned', n, 'stale pending row(s)');
      } catch { /* first run / empty db */ }
      try {
        await db.recategorize();
      } catch (e) {
        // Not "first run": the tables exist by now. A categorizer that throws
        // leaves every row wherever the last pass put it, and a silent catch
        // makes that look like a healthy screen. Say so where sync errors show.
        setSyncErrors((prev) => [...prev.filter((x) => x.item_id !== 'categorize'), {
          item_id: 'categorize', institution: 'Categorizer', code: 'RECATEGORIZE_FAILED',
          message: String(e).slice(0, 140), needsRelink: false,
        }]);
      }
      await refresh();
      let forced = false;
      for (const delay of [0, 2500, 5000, 10000, 20000, 30000]) {
        if (!alive) return;
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (!alive) return;
        // Ask the banks for new data BEFORE reading Plaid's copy of it. Every
        // other call in the app reads that cache, so without this a launch could
        // only ever show what Plaid last pulled on its own schedule — the reason
        // the app looked stale until a manual sync that was, in fact, no fresher.
        //
        // Once per launch, never on the 90s poll: it costs money per item. The
        // server throttles it per item on top, and skips any item a webhook has
        // already reported. A failure here is not fatal — the sync below still
        // returns the cached data, which is what we had before.
        if (!forced) {
          try {
            await forceRefresh();
            forced = true;
          } catch (e) {
            // A server that predates /refresh answers 404, which is NOT the same
            // as being unreachable — it means every number below is Plaid's cache
            // and the deploy is behind the app. Swallowing that reproduces exactly
            // the invisible failure this whole change set exists to remove.
            const stale = /\b404\b/.test(String(e));
            if (stale) {
              forced = true; // retrying a 404 five more times helps nobody
              setSyncErrors((prev) => [...prev.filter((x) => x.item_id !== 'server'), {
                item_id: 'server', institution: 'Ballast server', code: 'SERVER_OUTDATED',
                message: 'Server has no /refresh — redeploy it. Showing cached data.',
                needsRelink: false,
              }]);
            }
          }
        }
        if (await syncAll()) return; // first successful sync wins
      }
    })();
    return () => { alive = false; };
  }, [refresh, syncAll]);

  // Auto-sync: whenever the app comes to the foreground (throttled), plus a light
  // poll while it stays open — so charges appear without a manual Sync tap.
  useEffect(() => {
    let last = 0;
    const maybeSync = () => {
      const now = Date.now();
      if (now - last > 15000) { last = now; syncAll(); }
    };
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') maybeSync(); });
    const id = setInterval(() => { if (AppState.currentState === 'active') maybeSync(); }, 90000);
    return () => { sub.remove(); clearInterval(id); };
  }, [syncAll]);

  const completeOnboarding = useCallback(async (p: db.Profile, startingAccounts: Array<{ name: string; balance: number }>) => {
    await db.wipeDemoData();
    for (const a of startingAccounts) await db.addManualAccount(a.name, a.balance);
    await db.setProfile(p);
    await db.setOnboarded(true);
    await refresh();
  }, [refresh]);

  const updateProfile = useCallback(async (patch: Partial<db.Profile>) => {
    const current = await db.getProfile();
    if (!current) return;
    await db.setProfile({ ...current, ...patch });
    await refresh();
  }, [refresh]);

  const addExpense = useCallback(async (categoryId: string, amount: number, note?: string) => { await db.addTxn(categoryId, amount, note); await refresh(); }, [refresh]);
  const addAccount = useCallback(async (name: string, balance: number) => { await db.addManualAccount(name, balance); await refresh(); }, [refresh]);
  const updateAccountMeta = useCallback(async (id: string, f: { nickname: string | null; color: string | null }) => { await db.updateAccountMeta(id, f); await refresh(); }, [refresh]);
  const reorderAccounts = useCallback(async (ids: string[]) => { await db.setAccountOrder(ids); await refresh(); }, [refresh]);
  const setAccountHidden = useCallback(async (id: string, hidden: boolean) => { await db.setAccountHidden(id, hidden); await refresh(); }, [refresh]);
  const updatePaycheck = useCallback(async (cfg: PaycheckConfig) => { setPc(cfg); await db.setPaycheckConfig(cfg); }, []);
  const setCategoryLimit = useCallback(async (id: string, limit: number) => { await db.setCategoryLimit(id, limit); await refresh(); }, [refresh]);
  const setBudgets = useCallback(async (limits: Record<string, number>) => { await db.setCategoryLimits(limits); await refresh(); }, [refresh]);
  const syncBank = useCallback(async () => {
    // An explicit tap means "get me the real number now", so this bypasses the
    // server's per-item throttle. Plaid's own rate limit still applies and comes
    // back as a skip, not an error.
    try { await forceRefresh(true); } catch { /* fall through to the cached read */ }
    const r = await fetchPlaidAccounts();
    await db.upsertAccounts(r.accounts, { okItemIds: r.okItems, partial: r.errors.length > 0, serverHasItems: r.items.length > 0 });
    await refresh();
    setSyncErrors(r.errors);
    setItemStatuses(r.items);
    setServerUnreachable(false);
    return r.accounts.length;
  }, [refresh]);
  const addCategory = useCallback(async (name: string, limit: number, color?: string | null) => { await db.addCategory(name, limit, color); await refresh(); }, [refresh]);
  const updateCategory = useCallback(async (id: string, f: { name: string; monthlyLimit: number; color?: string | null }) => { await db.updateCategory(id, f); await refresh(); }, [refresh]);
  const deleteCategory = useCallback(async (id: string) => { await db.deleteCategory(id); await refresh(); }, [refresh]);
  const syncTransactions = useCallback(async () => {
    const d = await fetchTxnSync();
    await db.applyTxnSync(d);
    // Commit, or this path's cursor never advances and the same delta is
    // re-delivered forever while the uncommitted window keeps widening.
    if (Object.keys(d.cursors).length > 0) await commitTxnSync(d.cursors);
    await refresh();
    setLastSyncedAt(Date.now());
    setSyncErrors(d.errors);
    return d.added.length + d.modified.length;
  }, [refresh]);
  const reassignTransaction = useCallback(async (id: string, envelopeId: string | null, forPayee = false) => { await db.setTxnEnvelope(id, envelopeId, forPayee); await refresh(); }, [refresh]);
  const setTransactionExcluded = useCallback(async (id: string, excluded: boolean, forPayee = false) => { await db.setTxnExcluded(id, excluded, forPayee); await refresh(); }, [refresh]);
  const linkBank = useCallback(async () => {
    const { institution } = await connectBank();          // opens Plaid Link natively
    const remote = await fetchPlaidAccounts();            // pull balances for all linked items
    await db.upsertAccounts(remote.accounts, { okItemIds: remote.okItems, partial: remote.errors.length > 0, serverHasItems: remote.items.length > 0 });
    try {
      const d = await fetchTxnSync();
      await db.applyTxnSync(d);
      if (Object.keys(d.cursors).length > 0) await commitTxnSync(d.cursors);
    } catch { /* transactions may lag right after link */ }
    await refresh();
    setSyncErrors(remote.errors);                         // a fresh link may have just cleared one
    setServerUnreachable(false);
    return { institution, count: remote.accounts.length };
  }, [refresh]);
  const repairItem = useCallback(async (itemId: string, accountSelection: boolean) => {
    await repairBank(itemId, accountSelection);  // same item — no exchange, no id churn
    await syncAll();                             // clears the error if the repair took
  }, [syncAll]);
  const ignoreCharge = useCallback(async (key: string, label: string) => { await db.ignoreCharge(key, label); await refresh(); }, [refresh]);
  const setTransactionBudgetMonth = useCallback(async (id: string, month: string | null) => { await db.setTxnBudgetMonth(id, month); await refresh(); }, [refresh]);
  const restartOnboarding = useCallback(async () => {
    await db.setOnboarded(false);                          // data stays until the new setup finishes (which wipes)
    await refresh();
  }, [refresh]);
  const addRecurring = useCallback(async (name: string, category: string, amount: number, dayOfMonth: number, cadence: 'monthly' | 'yearly' = 'monthly', month: number | null = null, kind: 'bill' | 'subscription' = 'bill') => { await db.addRecurring(name, category, amount, dayOfMonth, cadence, month, kind); await refresh(); }, [refresh]);
  const updateRecurring = useCallback(async (id: string, f: { name: string; category: string; amount: number; dayOfMonth: number; cadence?: 'monthly' | 'yearly'; month?: number | null; kind?: 'bill' | 'subscription' }) => { await db.updateRecurring(id, f); await refresh(); }, [refresh]);
  const deleteRecurring = useCallback(async (id: string) => { await db.deleteRecurring(id); await refresh(); }, [refresh]);
  const markTransactionRecurring = useCallback(async (id: string, kind: 'bill' | 'subscription', cadence: 'monthly' | 'yearly') => { await db.markTransactionRecurring(id, kind, cadence); await refresh(); }, [refresh]);
  const getEnvelopeTransactions = useCallback((categoryId: string) => db.getEnvelopeTransactions(categoryId), []);
  const getAccountTransactions = useCallback((accountId: string) => db.getAccountTransactions(accountId), []);
  const getMonthCharges = useCallback((month: string) => db.getMonthCharges(month), []);
  const getTxnMonths = useCallback(() => db.getTxnMonths(), []);
  const addGoal = useCallback(async (f: { name: string; target: number; current: number; monthly: number; color: string; accountId?: string | null; contributionKey?: string | null; targetDate?: string | null; trackMode?: 'balance' | 'contributions' }) => { await db.addGoal(f); await refresh(); }, [refresh]);
  const updateGoal = useCallback(async (id: string, f: { name: string; target: number; current: number; monthly: number; color?: string; accountId?: string | null; contributionKey?: string | null; targetDate?: string | null; trackMode?: 'balance' | 'contributions' }) => { await db.updateGoal(id, f); await refresh(); }, [refresh]);
  const deleteGoal = useCallback(async (id: string) => { await db.deleteGoal(id); await refresh(); }, [refresh]);
  const addIncome = useCallback(async (f: { kind: db.IncomeKind; label: string; amount: number; date: string }) => { await db.addIncome(f); await refresh(); }, [refresh]);
  const deleteIncome = useCallback(async (id: string) => { await db.deleteIncome(id); await refresh(); }, [refresh]);

  const value = useMemo<BallastData>(() => {
    const breakdown = paycheck(paycheckConfig);
    // Cash = depository/manual only; credit-card & loan balances are debt, not cash.
    const totalCash = accounts.filter(isCash).reduce((s, a) => s + (a.balance ?? 0), 0);
    // Pending charges per account (signed): some banks (e.g. Chase) exclude pending
    // from the reported balance, so we fold it in ourselves for cards.
    const pendingByAccount: Record<string, number> = {};
    for (const t of transactions) if (t.pending && t.accountId) pendingByAccount[t.accountId] = (pendingByAccount[t.accountId] ?? 0) + t.amount;
    const recurringTransfers = detectRecurringTransfers(transactions);
    const cardDebt = accounts.filter(isLiability).reduce((s, a) => s + (a.balance ?? 0) + (pendingByAccount[a.id] ?? 0), 0);
    const investmentsTotal = accounts.filter(isInvestment).reduce((s, a) => s + (a.balance ?? 0), 0);
    const netWorth = totalCash + investmentsTotal - cardDebt;
    // Prefer the account payroll actually lands in. Brokerages (Schwab,
    // Robinhood) each expose their own "Checking", so picking the first match by
    // subtype can anchor the entire projection on a $0 placeholder. Fall back to
    // the largest checking balance when there's no payroll history yet.
    const payAccountId = primaryPayAccountId(incomeTxns);
    const checking =
      accounts.find((a) => a.id === payAccountId) ??
      accounts
        .filter((a) => (a.subtype ?? '').includes('checking'))
        .sort((a, b) => (b.balance ?? 0) - (a.balance ?? 0))[0];
    const checkingBalance = checking?.balance ?? totalCash;
    const variableBudget = categories.reduce((s, c) => s + c.monthlyLimit, 0);
    const today = new Date();
    const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    // Only the bills that actually hit this month (monthly + yearly due now) count
    // toward this month's projection and daily trajectory.
    // A subscription linked to its merchant reports what it ACTUALLY costs now,
    // so a price rise shows up on its own instead of sitting stale at whatever
    // was captured the day it was added. Same idea as a goal tracking a real
    // recurring transfer. Unlinked entries keep their stored values.
    const ignoredKeys = new Set(ignoredCharges.map((i) => i.key));
    const detectedCharges = detectRecurringCharges(chargeTxns).filter((c) => !ignoredKeys.has(c.key));
    const recurringLive = recurring.map((r) => {
      const live = chargeFor(r.sourceKey, detectedCharges);
      return live
        ? { ...r, amount: live.amount, dayOfMonth: live.dayOfMonth, cadence: live.cadence, month: live.month }
        : r;
    });

    // Bills only — a subscription's charges already sit in the Subscriptions
    // envelope, so counting them here too subtracted them from checking twice.
    const billsThisMonth = projectableBills(recurringLive, today.getMonth() + 1);
    const bills = billsThisMonth.reduce((s, b) => s + b.amount, 0);

    // Paydays taken from what actually landed in checking, rather than assumed.
    // Scoping to the checking account means a split direct deposit reports only
    // the share that reaches checking — the brokerage slice was never spendable.
    const payPattern = detectPaychecks(incomeTxns, checking?.id ?? null)[0] ?? null;
    // Keyed to the PERIOD, not the calendar month: August's period opens with
    // the Jul 31 paycheck, so that paycheck IS August's income.
    const incomeEvents = incomeEventsForPeriod(payPattern, incomeTxns, checking?.id ?? null, period);

    // The events above are the CHECKING slice — that's what the projection needs,
    // since only that part is spendable from checking. Real take-home is the
    // whole paycheck, which can split across several accounts (checking +
    // savings + straight into a brokerage), so it's summed separately.
    const liabilityIds = new Set(accounts.filter(isLiability).map((a) => a.id));
    const payDates = incomeTxns
      .filter((t) => t.date >= period.start && t.date <= period.end && t.accountId === (checking?.id ?? null))
      .filter((t) => payPattern && normName(t.merchant || t.name || '') === payPattern.key)
      .map((t) => t.date);
    // Exclusion uses PAIRING, not the stored isTransfer flag. That flag is set
    // for anything Plaid tags TRANSFER_*, which includes money arriving from
    // outside — a payroll deposit into a brokerage is TRANSFER_IN but is not an
    // internal move. Having a matching counterpart in another of the user's own
    // accounts is the actual test, and it's what kept the $1,500 leg out.
    const selfMoved = findSelfTransferPairs(pairingTxns, 3, { liabilityIds });
    // Brokerage rows arrive through Plaid's investments product, which stamps
    // the brokerage's own settlement date rather than the date payroll left.
    // Demanding an exact match against a payday taken from transactions/sync
    // therefore dropped the $1,500 Robinhood leg any period the two clocks
    // disagreed, while both Capital One legs — same product — always matched.
    const investmentIds = new Set(accounts.filter(isInvestment).map((a) => a.id));
    const { total: paycheckTotal, legs: paycheckLegs } = paycheckLegsOn([...new Set(payDates)], incomeTxns, {
      isTransfer: (t) => selfMoved.has((t as db.BankTxn).id),
      isLiability: (id) => !!id && liabilityIds.has(id),
      settlesApart: (id) => !!id && investmentIds.has(id),
    });
    // Fall back to the profile's flat monthly figure only when there's NO
    // detected pattern at all (fresh install, no synced income). Keyed off the
    // pattern, not the event count: a detected pattern with zero events this
    // month means "no payday lands this month" — August 2026, whose pay arrived
    // Jul 31. Falling back there would invent a full paycheck on day 1 that's
    // already sitting in the balance.
    const incomeForModel = payPattern ? incomeEvents : undefined;

    // --- income + taxes from the profile (falls back to the legacy paycheck demo pre-onboarding) ---
    let monthlyNetIncome = breakdown.net;
    let tax: TaxSummary | null = null;

    if (profile) {
      const s = summarizeProfile(profile, today);
      monthlyNetIncome = s.monthlyNetIncome;
      // The amount to reserve is the RECONCILED figure, which credits the
      // over-withholding a mid-year start produces. summarizeProfile's estimate
      // isolates the extra tax the 1099 creates and assumes payroll covers the
      // W2 side — true for a full year, but it overstated the reserve by ~$1,500
      // here, and disagreed on screen with the reconciliation right below it.
      const reconciled = reconcileTaxYear({
        filing: profile.filingStatus,
        stateRatePct: profile.stateRatePct,
        w2MonthlyGross: profile.hasW2 ? profile.w2MonthlyGross : 0,
        w2MonthsWorked: profile.hasW2 ? Math.max(0, Math.min(12, 13 - profile.w2StartMonth)) : 0,
        annual1099Net: s.annual1099Net,
      });
      const annualTax = profile.taxOverride != null ? profile.taxOverride : reconciled.setAsideNeeded;
      // Prorate the same way as before: by how much of the year's 1099 income
      // has actually been earned.
      const share = s.annual1099Net > 0 ? Math.min(1, Math.max(0, profile.income1099YTD / s.annual1099Net)) : 0;
      tax = {
        w2AnnualGross: s.w2AnnualGross, annual1099Net: s.annual1099Net, estimate: s.estimate,
        annualTax, overridden: s.overridden,
        targetToDate: Math.round(annualTax * share * 100) / 100,
        setAside: s.setAside, gap: Math.round((s.setAside - annualTax * share) * 100) / 100,
        nextQuarterly: s.nextQuarterly,
      };
    }

    // Goal contributions are money that leaves checking every month, so the
    // projection (and the Paycheck breakdown) must subtract them alongside the
    // legacy savings-transfer setting. Uses the same resolution as the Goals
    // screen: target-date math > detected auto transfer > manual amount.
    // One row per funded goal, labeled by its linked account when it has one
    // (else the goal's own name), so the breakdown never prints name+account twice.
    // The ledger tracks CHECKING. A goal funded straight from payroll — the
    // $1,000 into Emergency Fund, the $1,500 landing at Robinhood — never takes
    // money out of checking, so deducting it here invents an outflow that does
    // not exist. Only the part arriving as a transfer FROM checking counts.
    // (The Goals screen still shows each goal's full contribution; that's the
    // goal's progress, a different question from what leaves checking.)
    const detailedPairs = findSelfTransferPairsDetailed(pairingTxns, 3, { liabilityIds });

    /**
     * Is this goal's money coming from somewhere other than checking?
     *
     * Two ways it can be: payroll deposits straight into the goal's account
     * (Emergency Fund gets its $1,000 direct), or another account feeds it
     * (the Roth is funded from the brokerage, which payroll fed). Either way
     * nothing leaves checking, so the ledger must not deduct it.
     */
    const fundedOutsideChecking = (goalAccountId: string | null): boolean => {
      if (!goalAccountId || !checking?.id) return false;
      if (paycheckLegs.some((l) => l.accountId === goalAccountId)) return true;
      const feeds = detailedPairs.filter((pr) => pr.inAccountId === goalAccountId);
      return feeds.length > 0 && feeds.every((pr) => pr.outAccountId !== checking.id);
    };

    // Deduct the amount the user PLANNED, not a measurement of past transfers.
    // This is a forward projection: measuring history turned a one-off $600
    // top-up into a standing monthly commitment and reported Vacation as $472
    // because a stray $1 test transfer landed in the same month. The configured
    // figure is the intent; the only question here is whether it leaves checking.
    const goalContributionRows = goals
      .filter((g) => g.kind === 'goal')
      .map((g) => {
        // Resolve by name when the link is unset, so an unlinked Roth is still
        // recognised as arriving at a brokerage rather than leaving checking.
        const acctId = resolveGoalAccountId(g, accounts);
        const linked = acctId ? accounts.find((a) => a.id === acctId) ?? null : null;
        const planned = Math.max(goalMonthly(g, goalCurrent(g, accounts, incomeTxns, today), recurringTransfers, today, incomeTxns), 0);
        return {
          id: g.id,
          label: linked ? displayName(linked) : g.name,
          amount: fundedOutsideChecking(acctId) ? 0 : planned,
        };
      })
      .filter((r) => r.amount > 0);
    const goalContributions = goalContributionRows.reduce((s, r) => s + r.amount, 0);
    const input = { startingBalance: checkingBalance, netMonthly: monthlyNetIncome, bills, variableBudget, savingsTransfer: savingsTransfer + goalContributions };
    const thisYear = String(today.getFullYear());
    const incomeThisYear = income.filter((i) => i.date.slice(0, 4) === thisYear).reduce((s, i) => s + i.amount, 0);

    return {
      loading, onboarded, profile,
      accounts, categories, spentByCategory, avgSpendByCategory, transactions, pendingByAccount, recurring: recurringLive, goals, recurringTransfers, detectedCharges, depositTxns: incomeTxns, income,
      paycheckConfig, breakdown, savingsTransfer,
      totalCash, cardDebt, investmentsTotal, netWorth, checkingBalance, monthlyNetIncome, goalContributions, goalContributionRows,
      projection: projectEndOfMonth(input, billsThisMonth, daysInMonth, today.getDate(), incomeForModel),
      trajectory: monthTrajectory(input, billsThisMonth, daysInMonth, today.getDate(), incomeForModel),
      period, periodStartBalance, payPattern, incomeEvents, paycheckTotal, paycheckLegs,
      daysLeft: daysLeftInPeriod(period, today),
      projectedAnnualIncome: (tax ? tax.w2AnnualGross + tax.annual1099Net : paycheckConfig.grossAnnual + incomeThisYear),
      tax,
      taxYear: profile
        ? reconcileTaxYear({
            filing: profile.filingStatus,
            stateRatePct: profile.stateRatePct,
            w2MonthlyGross: profile.hasW2 ? profile.w2MonthlyGross : 0,
            w2MonthsWorked: profile.hasW2 ? Math.max(0, Math.min(12, 13 - profile.w2StartMonth)) : 0,
            annual1099Net: tax ? tax.annual1099Net : 0,
          })
        : null,
      today,
      refresh, completeOnboarding, updateProfile,
      addExpense, addAccount, updateAccountMeta, reorderAccounts, setAccountHidden, updatePaycheck, setCategoryLimit, setBudgets, addCategory, updateCategory, deleteCategory,
      syncTransactions, lastSyncedAt, syncErrors, itemStatuses, serverUnreachable, reassignTransaction, setTransactionExcluded, syncBank, linkBank, repairItem, ignoreCharge, setTransactionBudgetMonth, restartOnboarding,
      addRecurring, updateRecurring, deleteRecurring, markTransactionRecurring, getEnvelopeTransactions, getAccountTransactions, getMonthCharges, getTxnMonths, addGoal, updateGoal, deleteGoal, addIncome, deleteIncome,
    };
  }, [loading, onboarded, profile, accounts, categories, spentByCategory, avgSpendByCategory, transactions, incomeTxns, chargeTxns, pairingTxns, ignoredCharges, period, periodStartBalance, recurring, goals, income, paycheckConfig, savingsTransfer, lastSyncedAt, syncErrors, itemStatuses, serverUnreachable,
      refresh, completeOnboarding, updateProfile, addExpense, addAccount, updateAccountMeta, reorderAccounts, setAccountHidden, updatePaycheck, setCategoryLimit,
      setBudgets, addCategory, updateCategory, deleteCategory, syncTransactions, reassignTransaction, setTransactionExcluded, syncBank, linkBank, repairItem, ignoreCharge, setTransactionBudgetMonth, restartOnboarding,
      addRecurring, updateRecurring, deleteRecurring, markTransactionRecurring, getEnvelopeTransactions, getAccountTransactions, getMonthCharges, getTxnMonths, addGoal, updateGoal, deleteGoal, addIncome, deleteIncome]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useData(): BallastData {
  const v = useContext(Ctx);
  if (!v) throw new Error('useData must be used inside <DataProvider>');
  return v;
}
