import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { colors, fonts, money } from '../theme';
import { BottomSheet, Chip } from './sheets';
import { Money } from './ui';
import { useData } from '../data/DataContext';
import { displayName, isLiability } from '../types';
import type { BankTxn } from '../db';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const ym = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const shift = (m: string, n: number) => {
  const [y, mo] = m.split('-').map(Number);
  return ym(new Date(y, mo - 1 + n, 1));
};
const label = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return `${MONTHS[mo - 1]} ${y}`;
};

/** Every charge in a chosen calendar month, filterable by card. The budget
 *  screens only ever show the current pay period, so last month's spending had
 *  no way to be looked at once the period rolled over. Opens on last month,
 *  since that is the month nothing else shows. */
export function MonthCharges({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { accounts, getMonthCharges, getTxnMonths, today, lastSyncedAt } = useData();
  const thisMonth = ym(today);
  const [month, setMonth] = useState(() => shift(thisMonth, -1));
  const [first, setFirst] = useState<string | null>(null);
  const [rows, setRows] = useState<BankTxn[]>([]);
  // null = every account; otherwise one account id.
  const [acct, setAcct] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    getTxnMonths().then((ms) => setFirst(ms[0] ?? null)).catch(() => setFirst(null));
  }, [visible, getTxnMonths, lastSyncedAt]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    getMonthCharges(month).then((r) => { if (alive) setRows(r); }).catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
  }, [visible, month, getMonthCharges, lastSyncedAt]);

  // Accounts that actually have charges this month, cards first.
  const acctChoices = useMemo(() => {
    const ids = new Set(rows.map((r) => r.accountId).filter(Boolean) as string[]);
    return accounts
      .filter((a) => ids.has(a.id))
      .sort((a, b) => Number(isLiability(b)) - Number(isLiability(a)));
  }, [rows, accounts]);
  // A filter for an account with nothing this month would show an empty list
  // that reads like a sync failure — fall back to everything.
  const activeAcct = acct && acctChoices.some((a) => a.id === acct) ? acct : null;
  const shown = activeAcct ? rows.filter((r) => r.accountId === activeAcct) : rows;
  const total = shown.reduce((s, r) => s + r.amount, 0);

  const canBack = first !== null && month > first;
  const canFwd = month < thisMonth;
  const nameOf = (id: string | null) => {
    const a = accounts.find((x) => x.id === id);
    return a ? displayName(a) : '';
  };

  return (
    <BottomSheet visible={visible} onClose={onClose} title="Charges by month">
      <View style={styles.nav}>
        <Pressable hitSlop={12} disabled={!canBack} onPress={() => setMonth(shift(month, -1))} style={styles.arrow}>
          <Text style={[styles.arrowTx, !canBack && styles.arrowOff]}>‹</Text>
        </Pressable>
        <Text style={styles.month}>{label(month)}</Text>
        <Pressable hitSlop={12} disabled={!canFwd} onPress={() => setMonth(shift(month, 1))} style={styles.arrow}>
          <Text style={[styles.arrowTx, !canFwd && styles.arrowOff]}>›</Text>
        </Pressable>
      </View>

      <View style={styles.totalRow}>
        <Text style={styles.totalLabel}>{shown.length} CHARGE{shown.length === 1 ? '' : 'S'}</Text>
        <Money style={styles.totalAmt}>{money(total)}</Money>
      </View>

      {acctChoices.length > 1 ? (
        <View style={styles.chips}>
          <Chip label="All" selected={activeAcct === null} onPress={() => setAcct(null)} />
          {acctChoices.map((a) => (
            <Chip key={a.id} label={displayName(a)} selected={activeAcct === a.id} onPress={() => setAcct(a.id)} />
          ))}
        </View>
      ) : null}

      {shown.length === 0 ? (
        <Text style={styles.empty}>No charges synced for {label(month)}.</Text>
      ) : (
        shown.map((t) => (
          <View key={t.id} style={styles.row}>
            <Text style={styles.date}>{t.date.slice(8)}</Text>
            <View style={{ flex: 1 }}>
              <Text style={styles.name} numberOfLines={1}>{t.merchant || t.name}</Text>
              <Text style={styles.meta} numberOfLines={1}>
                {nameOf(t.accountId)}{t.pending ? ' · pending' : ''}
              </Text>
            </View>
            <Money style={styles.amt}>{money(t.amount)}</Money>
          </View>
        ))
      )}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  nav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 },
  arrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  arrowTx: { fontSize: 28, color: colors.ink, fontWeight: '600' },
  arrowOff: { color: colors.faint },
  month: { fontSize: 17, fontWeight: '700', color: colors.ink },
  totalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 10 },
  totalLabel: { fontSize: 10, fontFamily: fonts.mono, letterSpacing: 1.4, color: colors.greige, fontWeight: '700' },
  totalAmt: { fontSize: 18, fontWeight: '700', color: colors.ink },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  empty: { fontSize: 13, color: colors.greige, paddingVertical: 20, textAlign: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: colors.lineSoft },
  date: { width: 24, fontSize: 13, fontWeight: '700', color: colors.inkMid, fontVariant: ['tabular-nums'] },
  name: { fontSize: 14, fontWeight: '600', color: colors.ink },
  meta: { fontSize: 11.5, color: colors.greige, marginTop: 2 },
  amt: { fontSize: 14, fontWeight: '700', color: colors.ink },
});
