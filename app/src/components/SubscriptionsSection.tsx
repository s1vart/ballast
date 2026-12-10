import React, { useMemo, useState } from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import { colors, fonts, money } from '../theme';
import { Card, Money, SectionHead } from './ui';
import { RecurringManager } from './RecurringManager';
import { useData } from '../data/DataContext';
import { sameMerchant } from '../logic/merchants';
import type { Recurring } from '../logic/finance';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Next due date of a recurring entry as a display label ("Jul 20" / "Jul ’27"). */
function nextDueLabel(b: Recurring, today: Date): string {
  const td = today.getDate();
  const thisMonth = today.getMonth() + 1;
  let y = today.getFullYear();
  let m: number;
  if (b.cadence === 'yearly') {
    m = b.month ?? 1;
    if (m < thisMonth || (m === thisMonth && b.dayOfMonth < td)) y += 1;
  } else {
    m = b.dayOfMonth >= td ? thisMonth : thisMonth + 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return y !== today.getFullYear()
    ? `${MONTHS[m - 1]} ’${String(y).slice(2)}`
    : `${MONTHS[m - 1]} ${b.dayOfMonth}`;
}

function SubRow({ sub, today, last, onPress }: { sub: Recurring; today: Date; last: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.row, last && styles.rowLast, pressed && styles.rowPressed]}>
      <View style={styles.mid}>
        <Text style={styles.name} numberOfLines={1}>{sub.name}</Text>
        <Text style={styles.due}>NEXT · {nextDueLabel(sub, today).toUpperCase()}</Text>
      </View>
      <Money style={styles.amt}>
        {money(sub.amount)}
        {sub.cadence === 'yearly' ? <Text style={styles.per}>/yr</Text> : <Text style={styles.per}>/mo</Text>}
      </Money>
    </Pressable>
  );
}

/** Dedicated subscriptions rundown — monthly and yearly subsections, each with
 *  its next due date. Lives on Budgets; bills stay in "Upcoming". */
export function SubscriptionsSection() {
  const { recurring, today, detectedCharges, addRecurring, ignoreCharge } = useData();
  const [managing, setManaging] = useState(false);
  const [opened, setOpened] = useState<Recurring | null>(null);
  const [adding, setAdding] = useState<string | null>(null);

  const subs = useMemo(() => recurring.filter((r) => r.kind === 'subscription'), [recurring]);
  const monthly = subs.filter((s) => s.cadence === 'monthly');
  const yearly = subs.filter((s) => s.cadence === 'yearly');
  // Monthly-equivalent total, so yearly subs read honestly.
  const perMonth = subs.reduce((t, s) => t + (s.cadence === 'yearly' ? s.amount / 12 : s.amount), 0);

  // Repeating charges in the feed that aren't tracked yet. Same idea as a goal
  // offering the recurring transfers it could follow — you pick one and it stays
  // live from then on, rather than typing an amount that quietly goes stale.
  const tracked = new Set(recurring.map((r) => r.sourceKey).filter(Boolean));
  const untracked = detectedCharges
    // Match on the link, and on the name too — an entry whose key never got
    // backfilled must not be offered back as a duplicate of itself.
    .filter((c) => !tracked.has(c.key) && !recurring.some((r) => sameMerchant(r.name, c.label)))
    .slice(0, 4);

  if (subs.length === 0 && untracked.length === 0) return null;

  return (
    <View>
      <SectionHead title="Subscriptions" action="Manage" onAction={() => setManaging(true)} />
      <Text style={styles.total}>
        <Money style={styles.totalBold}>{money(perMonth)}</Money>
        {'  per month, all in'}
      </Text>
      <Card>
        {monthly.length > 0 ? (
          <>
            <Text style={styles.groupLabel}>MONTHLY</Text>
            {monthly.map((s, i) => (
              <SubRow key={s.id} sub={s} today={today} last={i === monthly.length - 1 && yearly.length === 0} onPress={() => setOpened(s)} />
            ))}
          </>
        ) : null}
        {yearly.length > 0 ? (
          <>
            <Text style={[styles.groupLabel, monthly.length > 0 && styles.groupLabelNext]}>YEARLY</Text>
            {yearly.map((s, i) => (
              <SubRow key={s.id} sub={s} today={today} last={i === yearly.length - 1} onPress={() => setOpened(s)} />
            ))}
          </>
        ) : null}
      </Card>
      {untracked.length > 0 ? (
        <>
          <Text style={styles.suggestLabel}>REPEATING CHARGES NOT TRACKED</Text>
          <Card>
            {untracked.map((c, i) => (
              <Pressable
                key={c.key}
                disabled={adding !== null}
                onPress={async () => {
                  setAdding(c.key);
                  try {
                    await addRecurring(c.label, 'Subscription', c.amount, c.dayOfMonth, c.cadence, c.month, 'subscription');
                  } finally { setAdding(null); }
                }}
                style={({ pressed }) => [styles.row, i === untracked.length - 1 && styles.rowLast, pressed && styles.rowPressed]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={styles.suggestName} numberOfLines={1}>{c.label}</Text>
                  <Text style={styles.suggestMeta}>
                    {`${c.count}× · ${c.cadence === 'yearly' ? 'yearly' : 'monthly'} · last ${c.lastSeen.slice(5)}`}
                  </Text>
                </View>
                <Money style={styles.suggestAmt}>{money(c.amount)}</Money>
                <Text style={styles.suggestAdd}>{adding === c.key ? '…' : 'Track'}</Text>
                {/* Dismissal is remembered, so a wrong guess doesn't come back
                    every time the merchant charges again. */}
                <Pressable
                  hitSlop={10}
                  onPress={(e) => { e.stopPropagation(); ignoreCharge(c.key, c.label); }}
                  style={({ pressed }) => [styles.dismiss, pressed && styles.rowPressed]}
                >
                  <Text style={styles.dismissTx}>✕</Text>
                </Pressable>
              </Pressable>
            ))}
          </Card>
        </>
      ) : null}

      <RecurringManager visible={managing} onClose={() => setManaging(false)} />
      <RecurringManager visible={opened !== null} bill={opened} onClose={() => setOpened(null)} />
    </View>
  );
}

const styles = StyleSheet.create({
  total: { fontSize: 12.5, color: colors.inkSoft, fontWeight: '500', marginTop: -4, marginBottom: 10, marginHorizontal: 2 },
  totalBold: { fontSize: 14, fontFamily: fonts.serif, color: colors.ink },
  groupLabel: { fontSize: 10, fontFamily: fonts.mono, fontWeight: '700', letterSpacing: 1.4, color: colors.faint, paddingHorizontal: 15, paddingTop: 12, paddingBottom: 2 },
  groupLabelNext: { borderTopWidth: 1, borderTopColor: colors.lineSoft },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11, paddingHorizontal: 15, borderBottomWidth: 1, borderBottomColor: colors.lineSoft },
  rowLast: { borderBottomWidth: 0 },
  rowPressed: { opacity: 0.6 },
  suggestLabel: { fontSize: 10, fontFamily: fonts.mono, fontWeight: '700', letterSpacing: 1.2, color: colors.faint, marginTop: 18, marginBottom: 8, marginHorizontal: 2 },
  suggestName: { fontSize: 14.5, fontWeight: '600', color: colors.ink },
  suggestMeta: { fontSize: 11.5, fontWeight: '500', color: colors.inkSoft, marginTop: 2 },
  suggestAmt: { fontSize: 14, fontFamily: fonts.serif, color: colors.ink },
  suggestAdd: { fontSize: 12, fontWeight: '800', color: colors.teal, letterSpacing: -0.2 },
  dismiss: { paddingHorizontal: 6, paddingVertical: 2 },
  dismissTx: { fontSize: 14, fontWeight: '700', color: colors.faint },
  mid: { flex: 1, minWidth: 0 },
  name: { fontSize: 14.5, fontWeight: '600', color: colors.ink },
  due: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, marginTop: 3, letterSpacing: 0.6 },
  amt: { fontSize: 15, fontFamily: fonts.serif, color: colors.ink, fontVariant: ['tabular-nums'] },
  per: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.faint },
});
