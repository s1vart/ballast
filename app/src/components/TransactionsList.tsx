import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ActivityIndicator } from 'react-native';
import { colors, fonts, money } from '../theme';
import { SectionHead } from './ui';
import { BottomSheet, Chip } from './sheets';
import { useFeedback } from './Feedback';
import { useData } from '../data/DataContext';
import { displayName, isLiability } from '../types';
import { humanizeCategory, isTransfer, isFixed } from '../logic/categorize';
import { sameMerchant } from '../db';
import type { BankTxn } from '../db';

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Relative "how long ago" the last sync landed — proof auto-sync fired. */
function ago(ts: number | null, now: number): string {
  if (!ts) return 'never';
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 8) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

function shortDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return `${MONTH[m - 1]} ${d}`;
}

// The four ways a transaction can recur: need vs want × monthly vs yearly.
const RECURRING_OPTS: Array<{ kind: 'bill' | 'subscription'; cadence: 'monthly' | 'yearly'; label: string }> = [
  { kind: 'bill', cadence: 'monthly', label: 'Monthly bill' },
  { kind: 'bill', cadence: 'yearly', label: 'Yearly bill' },
  { kind: 'subscription', cadence: 'monthly', label: 'Monthly subscription' },
  { kind: 'subscription', cadence: 'yearly', label: 'Yearly subscription' },
];

/** Recent synced transactions. Tap any one to recategorize: assign a spending
 *  envelope, or mark it a bill/necessity so it's excluded from discretionary spend
 *  (fixes cases where the bank mis-tags something like rent). */
export function TransactionsList() {
  const { transactions, categories, accounts, recurring, syncTransactions, lastSyncedAt, reassignTransaction, setTransactionExcluded, markTransactionRecurring, deleteRecurring } = useData();
  const { toast } = useFeedback();
  const [syncing, setSyncing] = useState(false);
  const [picking, setPicking] = useState<BankTxn | null>(null);
  // Whether a filing is for this row alone or becomes the payee's rule. Starts
  // at the row alone: a rule for the whole payee was the default once, and one
  // toothbrush order filed under Health re-filed every other Amazon order too.
  const [scope, setScope] = useState<'one' | 'all'>('one');
  // Re-render every 15s so the "synced Xs ago" stamp ticks up while idle.
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 15000); return () => clearInterval(id); }, []);

  // Is the transaction being categorized already tracked as a recurring bill/sub?
  // Matched by merchant name (how markTransactionRecurring keys them), so the sheet
  // can show the current choice and clean it up if the user re-categorizes.
  const matched = picking
    ? recurring.find((r) => sameMerchant(r.name, picking.merchant || picking.name || '')) ?? null
    : null;

  const catName = useCallback((id: string | null) => categories.find((c) => c.id === id)?.name ?? null, [categories]);
  const payeeLabel = picking ? (picking.merchant || picking.name || 'this payee') : '';
  const forPayee = scope === 'all';
  const filed = (what: string) => toast(forPayee ? `${what} · all ${payeeLabel}` : what);

  const sync = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const n = await syncTransactions();
      toast(n > 0 ? `Synced ${n} transaction${n === 1 ? '' : 's'}` : 'Up to date');
    } catch {
      toast('Could not sync — is the server running?');
    } finally {
      setSyncing(false);
    }
  }, [syncing, syncTransactions, toast]);

  return (
    <View>
      <View style={styles.head}>
        <SectionHead title="Recent activity" action={syncing ? 'Syncing…' : 'Sync'} onAction={sync} />
        {syncing ? <ActivityIndicator size="small" color={colors.teal} style={styles.spinner} /> : null}
      </View>
      <Text style={styles.stamp}>{syncing ? 'SYNCING…' : `AUTO-SYNCED · ${ago(lastSyncedAt, now).toUpperCase()}`}</Text>

      {transactions.length === 0 ? (
        <Text style={styles.empty}>No transactions yet. Tap Sync to pull them from your linked banks.</Text>
      ) : (
        <View style={styles.list}>
          {transactions.map((t) => {
            // An envelope on a row the bank called non-spend can only have come
            // from the user — by hand, or via the rule that hand-filing wrote for
            // the payee — because recategorize() nulls envelopeId on everything
            // it classifies as a transfer or a fixed bill. So it outranks the
            // bank's own label. Klarna arrives as LOAN_PAYMENTS, which TRANSFER_PFC
            // counts as a transfer; moving it to Shopping set envelopeId, but
            // `auto` below still read the raw pfc, so the row stayed greyed out
            // with no way for the user to clear it.
            const userFiled = t.envelopeId !== null && t.excluded !== 1;
            // Transfer is checked before bill: both are non-spend, but money
            // moved between your own accounts is not a bill and reads as wrong
            // when labelled one.
            const xfer = !userFiled && t.isTransfer === 1;
            const bill = !xfer && t.excluded === 1;
            const auto = !userFiled && (isTransfer(t.pfc) || isFixed(t.pfc));
            const inflow = t.amount < 0;
            // Money INTO a credit card = paying off debt you already tracked, not
            // income — Plaid sometimes tags these INCOME/other, so key off the account.
            const acct = accounts.find((a) => a.id === t.accountId);
            const cardPay = inflow && !!acct && isLiability(acct);
            const nonSpend = xfer || bill || auto || cardPay;
            const rec = recurring.find((r) => sameMerchant(r.name, t.merchant || t.name || '')) ?? null;
            const sub = rec?.kind === 'subscription';
            const label = cardPay ? 'Card Payment' : xfer ? 'Transfer' : bill ? 'Bill' : auto ? humanizeCategory(t.pfc, t.pfcDetailed) : catName(t.envelopeId) ?? humanizeCategory(t.pfc, t.pfcDetailed);
            return (
              <Pressable key={t.id} onPress={() => { setScope('one'); setPicking(t); }} style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}>
                <View style={styles.rowMain}>
                  <View style={styles.nameRow}>
                    <Text style={[styles.merchant, nonSpend && styles.muted]} numberOfLines={1}>{t.merchant || t.name}</Text>
                    {sub ? <View style={styles.subPill}><Text style={styles.subPillTx}>SUB</Text></View> : null}
                  </View>
                  <View style={styles.metaRow}>
                    <Text style={styles.acct} numberOfLines={1}>{acct ? displayName(acct) : 'Account'}</Text>
                    <Text style={styles.dot}>·</Text>
                    <Text style={styles.date}>{shortDate(t.date)}</Text>
                    {t.pending ? <View style={styles.pendingPill}><Text style={styles.pendingTx}>Pending</Text></View> : null}
                  </View>
                  <Text style={[styles.tag, nonSpend ? styles.tagMuted : styles.tagSpend]}>{label}</Text>
                </View>
                <Text style={[styles.amount, nonSpend ? styles.amountMuted : inflow ? styles.amountIn : styles.amountOut]}>
                  {nonSpend ? '' : inflow ? '+' : '−'}{money(Math.abs(t.amount))}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}

      {/* Recategorize sheet */}
      <BottomSheet visible={picking !== null} onClose={() => setPicking(null)} title="Categorize">
        {picking ? (
          <>
            <Text style={styles.pickSub}>{picking.merchant || picking.name} · {money(Math.abs(picking.amount))}</Text>
            <Text style={styles.pickHint}>Put it in a spending envelope, mark it a bill, or set it to repeat.</Text>

            {/* Scope comes first because tapping an envelope closes the sheet. */}
            <Text style={styles.pickDivider}>Applies to</Text>
            <View style={styles.chips}>
              <Chip label="Just this one" selected={!forPayee} onPress={() => setScope('one')} />
              <Chip label={`All ${payeeLabel}`} selected={forPayee} onPress={() => setScope('all')} />
            </View>
            <Text style={styles.pickHint}>
              {forPayee
                ? `Every ${payeeLabel} transaction, now and as new ones arrive, except ones you filed by hand.`
                : `Only this transaction. Other ${payeeLabel} transactions stay where they are.`}
            </Text>

            <Text style={styles.pickDivider}>Envelope</Text>
            <View style={styles.chips}>
              {categories.map((c) => (
                <Chip
                  key={c.id}
                  label={c.name}
                  selected={picking.excluded !== 1 && !matched && picking.envelopeId === c.id}
                  onPress={async () => { await reassignTransaction(picking.id, c.id, forPayee); if (matched) await deleteRecurring(matched.id); filed(`Filed under ${c.name}`); setPicking(null); }}
                />
              ))}
            </View>

            <Text style={styles.pickDivider}>Not spending</Text>
            <View style={styles.chips}>
              <Chip
                label="Bill / necessity"
                selected={picking.excluded === 1 && !matched}
                onPress={async () => { if (matched) await deleteRecurring(matched.id); await setTransactionExcluded(picking.id, true, forPayee); filed('Marked as a bill'); setPicking(null); }}
              />
              <Chip
                label="Uncategorized"
                selected={picking.excluded !== 1 && picking.envelopeId === null && !matched}
                onPress={async () => { await reassignTransaction(picking.id, null, forPayee); if (matched) await deleteRecurring(matched.id); filed('Left uncategorized'); setPicking(null); }}
              />
            </View>

            <Text style={styles.pickDivider}>Repeats</Text>
            <Text style={styles.pickHint}>Track it as a bill (a need) or subscription (a want, like Amazon Prime). Shows under "Upcoming this month" and stays out of spending.</Text>
            <View style={styles.chips}>
              {RECURRING_OPTS.map((o) => (
                <Chip
                  key={o.label}
                  label={o.label}
                  selected={matched?.kind === o.kind && matched?.cadence === o.cadence}
                  onPress={async () => { await markTransactionRecurring(picking.id, o.kind, o.cadence); toast(`Added to ${o.kind === 'subscription' ? 'subscriptions' : 'bills'}`); setPicking(null); }}
                />
              ))}
            </View>
          </>
        ) : null}
      </BottomSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  head: { position: 'relative' },
  spinner: { position: 'absolute', right: 2, top: 26 },
  stamp: { fontSize: 9.5, fontFamily: fonts.mono, color: colors.faint, letterSpacing: 1, marginTop: -4, marginBottom: 10, marginHorizontal: 2 },
  empty: { fontSize: 13, color: colors.greige, lineHeight: 19, paddingVertical: 10, paddingHorizontal: 2 },
  list: { backgroundColor: colors.card, borderRadius: 18, borderWidth: 1, borderColor: colors.line, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 12, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: colors.lineSoft, gap: 12 },
  rowPressed: { backgroundColor: colors.lineSoft },
  rowMain: { flex: 1, minWidth: 0 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  subPill: { borderWidth: 1, borderColor: colors.ink, borderRadius: 4, paddingHorizontal: 4.5, paddingVertical: 1 },
  subPillTx: { fontSize: 7.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.ink, letterSpacing: 1.2 },
  merchant: { fontSize: 15, fontWeight: '600', color: colors.ink, flexShrink: 1 },
  muted: { color: colors.inkSoft, fontWeight: '500' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  acct: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, letterSpacing: 0.6, textTransform: 'uppercase', maxWidth: 150 },
  dot: { fontSize: 10.5, color: colors.faint },
  date: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.faint, letterSpacing: 0.4 },
  pendingPill: { borderWidth: 1, borderStyle: 'dashed', borderColor: colors.faint, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, marginLeft: 2 },
  pendingTx: { fontSize: 8, fontFamily: fonts.mono, fontWeight: '700', color: colors.inkSoft, letterSpacing: 1, textTransform: 'uppercase' },
  tag: { alignSelf: 'flex-start', marginTop: 7, fontSize: 10, fontFamily: fonts.mono, letterSpacing: 0.8, textTransform: 'uppercase', borderRadius: 5, borderWidth: 1, paddingHorizontal: 7, paddingVertical: 3, overflow: 'hidden' },
  tagSpend: { color: colors.inkSoft, borderColor: colors.line, backgroundColor: colors.card },
  tagMuted: { color: colors.faint, borderColor: colors.lineSoft, backgroundColor: colors.lineSoft },
  amount: { fontSize: 15.5, fontFamily: fonts.serif, fontVariant: ['tabular-nums'], letterSpacing: -0.2 },
  amountOut: { color: colors.bad },
  amountIn: { color: colors.good },
  amountMuted: { color: colors.faint, fontFamily: fonts.serifReg },
  pickSub: { fontSize: 13, color: colors.greige, fontWeight: '500', marginTop: 2 },
  pickHint: { fontSize: 12.5, color: colors.greige, lineHeight: 18, marginTop: 6, marginBottom: 4 },
  pickDivider: { fontSize: 9, fontFamily: fonts.mono, fontWeight: '700', color: colors.faint, textTransform: 'uppercase', letterSpacing: 1.4, marginTop: 16, marginBottom: 2 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
});
