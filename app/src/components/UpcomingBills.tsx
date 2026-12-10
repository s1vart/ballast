import React, { useMemo, useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { colors, fonts, money } from '../theme';
import { Card, Money, SectionHead } from './ui';
import { RecurringManager } from './RecurringManager';
import { useData } from '../data/DataContext';
import type { Recurring } from '../logic/finance';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function BillRow({ bill, monthLabel, last, onPress }: { bill: Recurring; monthLabel: string; last: boolean; onPress: () => void }) {
  const sub = bill.kind === 'subscription';
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.bill, last && styles.billLast, pressed && { opacity: 0.6 }]}>
      <View style={styles.billDt}>
        <Text style={styles.billDd}>{bill.dayOfMonth}</Text>
        <Text style={styles.billDm}>{monthLabel}</Text>
      </View>
      <View style={styles.billDivider} />
      <View style={styles.billMid}>
        <View style={styles.nameRow}>
          <Text style={styles.billName} numberOfLines={1}>{bill.name}</Text>
          {sub ? <View style={styles.subPill}><Text style={styles.subPillTx}>SUB</Text></View> : null}
        </View>
        <Text style={[styles.billCat, sub && styles.billCatSub]} numberOfLines={1}>
          {sub ? 'Subscription' : 'Bill'}{bill.cadence === 'yearly' ? ' · yearly' : ''}
        </Text>
      </View>
      <Money style={styles.billAmt}>{money(bill.amount)}</Money>
    </Pressable>
  );
}

/** "Upcoming" — the next few recurring charges, by their NEXT due date (never
 *  empty while anything recurs). Monthly bills wrap into next month once passed;
 *  a yearly bill due later shows its month (with year when not this year).
 *  "See all" opens the manager. */
export function UpcomingBills() {
  const { recurring, today } = useData();
  const [showAll, setShowAll] = useState(false);
  const [opened, setOpened] = useState<Recurring | null>(null);

  const td = today.getDate();
  const thisMonth = today.getMonth() + 1;
  const thisYear = today.getFullYear();

  const nextBills = useMemo(() => {
    // Bills only — subscriptions have their own section below.
    const items = recurring.filter((b) => b.kind !== 'subscription').map((bill) => {
      // Next occurrence of this bill, as a sortable (year, month) pair.
      let y = thisYear;
      let m: number;
      if (bill.cadence === 'yearly') {
        m = bill.month ?? 1;
        if (m < thisMonth || (m === thisMonth && bill.dayOfMonth < td)) y += 1; // due date passed → next year
      } else {
        m = bill.dayOfMonth >= td ? thisMonth : thisMonth + 1;
        if (m > 12) { m = 1; y += 1; }
      }
      const label = `${MONTHS[m - 1]}${y !== thisYear ? ` ’${String(y).slice(2)}` : ''}`;
      return { bill, label, sort: y * 10000 + m * 100 + bill.dayOfMonth };
    });
    return items.sort((a, b) => a.sort - b.sort).slice(0, 4);
  }, [recurring, td, thisMonth, thisYear]);

  return (
    <View>
      <SectionHead title="Upcoming" action="See all" onAction={() => setShowAll(true)} />
      {nextBills.length > 0 ? (
        <Card>
          {nextBills.map((it, i) => (
            <BillRow key={it.bill.id} bill={it.bill} monthLabel={it.label} last={i === nextBills.length - 1} onPress={() => setOpened(it.bill)} />
          ))}
        </Card>
      ) : (
        <Card style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>No recurring bills</Text>
          <Text style={styles.emptySub}>Mark a transaction below as recurring, or add one with "See all".</Text>
        </Card>
      )}
      <RecurringManager visible={showAll} onClose={() => setShowAll(false)} />
      <RecurringManager visible={opened !== null} bill={opened} onClose={() => setOpened(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  bill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.lineSoft,
  },
  billLast: { borderBottomWidth: 0 },
  billDt: { width: 40, alignItems: 'center' },
  billDd: { fontSize: 18, fontFamily: fonts.serif, letterSpacing: -0.3, color: colors.ink, fontVariant: ['tabular-nums'] },
  billDm: { fontSize: 8.5, fontFamily: fonts.mono, color: colors.faint, textTransform: 'uppercase', letterSpacing: 1.2, marginTop: 2 },
  billDivider: { width: 1, height: 26, backgroundColor: colors.line },
  billMid: { flex: 1, minWidth: 0 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  billName: { fontSize: 14.5, fontWeight: '600', color: colors.ink, flexShrink: 1 },
  subPill: { borderWidth: 1, borderColor: colors.ink, borderRadius: 4, paddingHorizontal: 4.5, paddingVertical: 1 },
  subPillTx: { fontSize: 7.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.ink, letterSpacing: 1.2 },
  billCat: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, marginTop: 3, letterSpacing: 0.6, textTransform: 'uppercase' },
  billCatSub: { color: colors.inkSoft },
  billAmt: { fontSize: 15, fontFamily: fonts.serif, letterSpacing: -0.2, color: colors.ink, fontVariant: ['tabular-nums'] },
  emptyCard: { paddingVertical: 16, paddingHorizontal: 16 },
  emptyTitle: { fontSize: 14, fontFamily: fonts.serif, color: colors.ink },
  emptySub: { fontSize: 11.5, fontWeight: '500', color: colors.greige, marginTop: 3 },
});
