import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ActivityIndicator } from 'react-native';
import { colors, fonts, money, ringPalette, paletteFor } from '../theme';
import { BottomSheet, Chip } from './sheets';
import { useData } from '../data/DataContext';
import { displayName } from '../types';
import type { Category, EnvelopeTxn } from '../db';

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (iso: string): string => {
  const [y, m, d] = iso.split('-').map(Number);
  return !y || !m || !d ? iso : `${MONTH[m - 1]} ${d}`;
};

type Sort = 'recent' | 'amount';

/** Envelope drill-down: tap an envelope to see its transactions (synced bank
 *  spend + manual expenses). Defaults to this month with a "View all" toggle,
 *  and sorts by most recent or largest amount. */
export function EnvelopeDetail({ category, spent, onClose }: { category: Category | null; spent: number; onClose: () => void }) {
  const {
    accounts, today, getEnvelopeTransactions, categories, reassignTransaction, setTransactionExcluded,
    setTransactionBudgetMonth, period,
  } = useData();
  const [rows, setRows] = useState<EnvelopeTxn[] | null>(null);
  const [monthOnly, setMonthOnly] = useState(true);
  const [sort, setSort] = useState<Sort>('recent');
  // id of the row whose category picker is open (inline, not a nested sheet —
  // this component already IS a bottom sheet)
  const [picking, setPicking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    if (category) {
      setRows(null);
      setMonthOnly(true);
      setSort('recent');
      setPicking(null);
      getEnvelopeTransactions(category.id).then((r) => { if (alive) setRows(r); });
    }
    return () => { alive = false; };
  }, [category, getEnvelopeTransactions]);

  /** Move a transaction out of this envelope, then drop it from the list. */
  const recategorize = async (id: string, run: () => Promise<void>) => {
    if (busy || !category) return;
    setBusy(true);
    try {
      await run();
      setRows((prev) => (prev ? prev.filter((t) => t.id !== id) : prev));
      setPicking(null);
    } finally {
      setBusy(false);
    }
  };

  // The budget window is payday-to-payday, so "this month" means this period.
  const monthPrefix = period.key;
  const inPeriod = (t: EnvelopeTxn) =>
    t.budgetMonth ? t.budgetMonth === period.key : t.date >= period.start && t.date <= period.end;
  // Bucket by the budget month, not the raw date — a transaction shifted into
  // this month has to appear under this month.
  const monthOf = (t: EnvelopeTxn) => t.budgetMonth ?? t.date.slice(0, 7);
  const monthCount = rows ? rows.filter(inPeriod).length : 0;
  const hasOlder = rows ? rows.length > monthCount : false;

  const visible = useMemo(() => {
    if (!rows) return null;
    const filtered = monthOnly ? rows.filter(inPeriod) : rows;
    return [...filtered].sort(
      sort === 'amount'
        ? (a, b) => b.amount - a.amount                              // largest spend first
        : (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) // most recent first
    );
  }, [rows, monthOnly, sort, monthPrefix, period.start, period.end]);

  const pal = category ? (category.color ? ringPalette(category.color) : paletteFor(category.id)) : null;
  const limit = category?.monthlyLimit ?? 0;
  const over = spent > limit;
  const acctName = (id: string | null) => {
    const a = accounts.find((x) => x.id === id);
    return a ? displayName(a) : null;
  };

  return (
    <BottomSheet visible={category !== null} onClose={onClose} title={category?.name ?? 'Envelope'} scroll>
      {category ? (
        <>
          <View style={styles.summary}>
            <Text style={styles.spentLine}>
              <Text style={[styles.spent, over && { color: colors.bad }]}>{money(spent)}</Text>
              <Text style={styles.limit}> of {money(limit)}</Text>
            </Text>
            <View style={[styles.pill, over ? styles.pillOver : { backgroundColor: pal?.track ?? colors.lineSoft }]}>
              <Text style={[styles.pillTx, { color: over ? colors.ground : pal?.tx ?? colors.ink }]}>
                {over ? `${money(spent - limit)} OVER` : `${money(limit - spent)} LEFT`}
              </Text>
            </View>
          </View>

          {rows === null ? (
            <ActivityIndicator color={colors.teal} style={{ marginTop: 28 }} />
          ) : rows.length === 0 ? (
            <Text style={styles.empty}>No transactions in this envelope yet.</Text>
          ) : (
            <>
              <View style={styles.controls}>
                <Text style={styles.count}>
                  {visible?.length ?? 0} {monthOnly ? 'this month' : 'total'}
                </Text>
                <View style={styles.sortRow}>
                  <Chip label="Recent" selected={sort === 'recent'} onPress={() => setSort('recent')} />
                  <Chip label="Highest" selected={sort === 'amount'} onPress={() => setSort('amount')} />
                </View>
              </View>

              {visible && visible.length > 0 ? (
                <View style={styles.list}>
                  {visible.map((t) => {
                    const inflow = t.amount < 0;
                    // Manual quick-adds live in a different table and aren't
                    // reassignable here — only synced bank rows are.
                    const editable = t.source === 'bank';
                    const open = picking === t.id;
                    return (
                      <View key={t.id}>
                        <Pressable
                          onPress={editable ? () => setPicking(open ? null : t.id) : undefined}
                          style={({ pressed }) => [styles.row, editable && pressed && styles.rowPressed]}
                        >
                          <View style={styles.rowMain}>
                            <Text style={styles.merchant} numberOfLines={1}>{t.name}</Text>
                            <View style={styles.metaRow}>
                              <Text style={styles.meta} numberOfLines={1}>{t.source === 'manual' ? 'Manual' : acctName(t.accountId) ?? 'Account'}</Text>
                              <Text style={styles.dot}>·</Text>
                              <Text style={styles.meta}>{shortDate(t.date)}</Text>
                              {t.budgetMonth ? (
                                <>
                                  <Text style={styles.dot}>·</Text>
                                  <Text style={styles.movedTx}>MOVED</Text>
                                </>
                              ) : null}
                              {t.pending ? <View style={styles.pendingPill}><Text style={styles.pendingTx}>Pending</Text></View> : null}
                            </View>
                          </View>
                          <Text style={[styles.amount, { color: inflow ? colors.good : colors.bad }]}>{inflow ? '+' : '−'}{money(Math.abs(t.amount))}</Text>
                        </Pressable>

                        {open ? (
                          <View style={styles.picker}>
                            <Text style={styles.pickerHint}>Move to another envelope — it sticks for this payee from now on.</Text>
                            <View style={styles.pickerChips}>
                              {categories.filter((c) => c.id !== category.id).map((c) => (
                                <Chip
                                  key={c.id}
                                  label={c.name}
                                  selected={false}
                                  onPress={() => recategorize(t.id, () => reassignTransaction(t.id, c.id))}
                                />
                              ))}
                              <Chip
                                label="Not spending"
                                selected={false}
                                onPress={() => recategorize(t.id, () => setTransactionExcluded(t.id, true))}
                              />
                            </View>
                            {/* A budget month really starts at payday. Something
                                bought after the paycheck lands but before the 1st
                                is spent out of the NEW month's money. */}
                            {!inPeriod(t) ? (
                              <Chip
                                label={`Move to ${period.label.split(' ')[0]}`}
                                selected={false}
                                onPress={() => recategorize(t.id, () => setTransactionBudgetMonth(t.id, monthPrefix))}
                              />
                            ) : t.budgetMonth ? (
                              <Chip
                                label={`Undo move · back to ${shortDate(t.date)}`}
                                selected={false}
                                onPress={() => recategorize(t.id, () => setTransactionBudgetMonth(t.id, null))}
                              />
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : (
                <Text style={styles.empty}>Nothing this month.</Text>
              )}

              {monthOnly ? (
                hasOlder ? (
                  <Pressable style={({ pressed }) => [styles.viewAll, pressed && styles.viewAllPressed]} onPress={() => setMonthOnly(false)}>
                    <Text style={styles.viewAllTx}>View all {rows.length} transactions</Text>
                  </Pressable>
                ) : null
              ) : (
                <Pressable style={({ pressed }) => [styles.viewAll, pressed && styles.viewAllPressed]} onPress={() => setMonthOnly(true)}>
                  <Text style={styles.viewAllTx}>Show this month only</Text>
                </Pressable>
              )}
            </>
          )}
        </>
      ) : null}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  summary: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 2, marginBottom: 6 },
  spentLine: { flexShrink: 1 },
  spent: { fontSize: 22, fontFamily: fonts.serif, color: colors.ink, letterSpacing: -0.4 },
  limit: { fontSize: 13.5, fontFamily: fonts.serifReg, color: colors.greige },
  pill: { paddingVertical: 5, paddingHorizontal: 9, borderRadius: 6 },
  pillOver: { backgroundColor: colors.ink },
  pillTx: { fontSize: 8.5, fontFamily: fonts.mono, fontWeight: '700', letterSpacing: 1 },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, marginBottom: 10 },
  count: { fontSize: 8.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.faint, textTransform: 'uppercase', letterSpacing: 1.2 },
  sortRow: { flexDirection: 'row', gap: 8 },
  empty: { fontSize: 13, color: colors.greige, lineHeight: 19, paddingVertical: 20, textAlign: 'center' },
  list: { backgroundColor: colors.card, borderRadius: 14, borderWidth: 1, borderColor: colors.line, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 11, paddingHorizontal: 13, borderBottomWidth: 1, borderBottomColor: colors.lineSoft, gap: 12 },
  rowPressed: { backgroundColor: colors.lineSoft },
  picker: { paddingHorizontal: 13, paddingTop: 10, paddingBottom: 13, borderBottomWidth: 1, borderBottomColor: colors.lineSoft, backgroundColor: colors.ground },
  pickerHint: { fontSize: 12, fontWeight: '500', color: colors.inkSoft, marginBottom: 9 },
  pickerChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  movedTx: { fontSize: 10, fontWeight: '800', letterSpacing: 0.6, color: colors.teal },
  rowMain: { flex: 1, minWidth: 0 },
  merchant: { fontSize: 14.5, fontWeight: '600', color: colors.ink },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  meta: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, letterSpacing: 0.6, textTransform: 'uppercase', flexShrink: 1 },
  dot: { fontSize: 10, color: colors.faint },
  pendingPill: { borderWidth: 1, borderStyle: 'dashed', borderColor: colors.faint, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1, marginLeft: 2 },
  pendingTx: { fontSize: 7.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.inkSoft, textTransform: 'uppercase', letterSpacing: 1 },
  amount: { fontSize: 15, fontFamily: fonts.serif, fontVariant: ['tabular-nums'], letterSpacing: -0.2 },
  viewAll: { marginTop: 12, height: 44, borderRadius: 12, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card, alignItems: 'center', justifyContent: 'center' },
  viewAllPressed: { backgroundColor: colors.lineSoft },
  viewAllTx: { fontSize: 9.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.ink, letterSpacing: 1.4, textTransform: 'uppercase' },
});
