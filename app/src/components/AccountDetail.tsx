import React, { useEffect, useState } from 'react';
import { View, Text, Pressable, StyleSheet, ActivityIndicator } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { colors, fonts, money } from '../theme';
import { BottomSheet } from './sheets';
import { brandLogoFor } from './brandLogos';
import { useData } from '../data/DataContext';
import { Account, isLiability, displayName } from '../types';
import type { BankTxn } from '../db';

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (iso: string): string => {
  const [y, m, d] = iso.split('-').map(Number);
  return !y || !m || !d ? iso : `${MONTH[m - 1]} ${d}`;
};

/** Account drill-down: the current charges/activity on one account (built for
 *  cards — tap a card to see what's on it). "Edit" hands off to AccountEditor. */
export function AccountDetail({ account, onClose, onEdit }: {
  account: Account | null; onClose: () => void; onEdit: (a: Account) => void;
}) {
  const { pendingByAccount, getAccountTransactions } = useData();
  const [rows, setRows] = useState<BankTxn[] | null>(null);

  useEffect(() => {
    let alive = true;
    if (account) {
      setRows(null);
      getAccountTransactions(account.id).then((r) => { if (alive) setRows(r); });
    }
    return () => { alive = false; };
  }, [account, getAccountTransactions]);

  if (!account) return <BottomSheet visible={false} onClose={onClose} title="Account"><View /></BottomSheet>;

  const card = isLiability(account);
  const pend = pendingByAccount[account.id] ?? 0;
  const owed = (account.balance ?? 0) + (card ? pend : 0);
  const logo = brandLogoFor(account.institution);

  // Cards show what's ON the card right now: charges since the last posted
  // payment (rows arrive pending-first then date DESC, so the first posted
  // inflow IS the latest payment). No payment yet → full history.
  const lastPayment = card && rows ? rows.find((r) => !r.pending && r.amount < 0) ?? null : null;
  const visible = rows === null ? null
    : card
      ? rows.filter((r) => r.pending || (r.amount > 0 && (!lastPayment || r.date > lastPayment.date)))
      : rows;

  return (
    <BottomSheet visible={account !== null} onClose={onClose} title={displayName(account)} scroll>
      <View style={styles.head}>
        <View style={styles.headLeft}>
          {logo ? (
            <View style={styles.logoTile}><SvgXml xml={logo} width="100%" height="100%" /></View>
          ) : null}
          <View>
            <Text style={styles.microlabel}>{card ? 'BALANCE OWED' : 'BALANCE'}</Text>
            <Text style={[styles.balance, card && { color: colors.bad }]}>
              {card ? `−${money(owed).slice(1)}` : money(account.balance)}
            </Text>
            {card && pend !== 0 ? <Text style={styles.pendNote}>INCL. {money(pend)} PENDING</Text> : null}
          </View>
        </View>
        <Pressable onPress={() => onEdit(account)} hitSlop={8} style={styles.editBtn}>
          <Text style={styles.editTx}>EDIT</Text>
        </Pressable>
      </View>

      <Text style={styles.section}>
        {card ? (lastPayment ? `Charges since last payment · ${shortDate(lastPayment.date).toUpperCase()}` : 'Current charges') : 'Recent activity'}
      </Text>
      {visible === null ? (
        <ActivityIndicator color={colors.ink} style={{ marginTop: 24 }} />
      ) : visible.length === 0 ? (
        <Text style={styles.empty}>{card ? 'Nothing new since the last payment.' : 'No synced transactions on this account yet.'}</Text>
      ) : (
        <View style={styles.list}>
          {visible.map((t) => {
            const inflow = t.amount < 0;
            return (
              <View key={t.id} style={styles.row}>
                <View style={styles.rowMain}>
                  <Text style={styles.merchant} numberOfLines={1}>{t.merchant || t.name}</Text>
                  <View style={styles.metaRow}>
                    <Text style={styles.meta}>{shortDate(t.date)}</Text>
                    {t.pending ? <View style={styles.pendingPill}><Text style={styles.pendingTx}>Pending</Text></View> : null}
                  </View>
                </View>
                {/* card screen stays ink-only — the color budget belongs to net flows, not card line items */}
                <Text style={styles.amount}>
                  {inflow ? '+' : ''}{money(Math.abs(t.amount))}
                </Text>
              </View>
            );
          })}
        </View>
      )}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 },
  headLeft: { flexDirection: 'row', alignItems: 'center', gap: 13, flexShrink: 1 },
  logoTile: { width: 52, height: 34, borderRadius: 9, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card, alignItems: 'center', justifyContent: 'center', paddingVertical: 5, paddingHorizontal: 8 },
  microlabel: { fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1.4, color: colors.faint },
  balance: { fontSize: 24, fontFamily: fonts.serif, color: colors.ink, letterSpacing: -0.4, marginTop: 3, fontVariant: ['tabular-nums'] },
  pendNote: { fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1, color: colors.inkSoft, marginTop: 3 },
  editBtn: { borderWidth: 1, borderColor: colors.line, borderRadius: 9, paddingHorizontal: 11, paddingVertical: 7, backgroundColor: colors.card },
  editTx: { fontSize: 9, fontFamily: fonts.mono, fontWeight: '700', letterSpacing: 1.3, color: colors.ink },
  section: { fontSize: 9.5, fontFamily: fonts.mono, fontWeight: '700', letterSpacing: 1.3, textTransform: 'uppercase', color: colors.inkSoft, marginTop: 18, marginBottom: 8 },
  empty: { fontSize: 13, color: colors.greige, lineHeight: 19, paddingVertical: 16, textAlign: 'center' },
  list: { backgroundColor: colors.card, borderRadius: 14, borderWidth: 1, borderColor: colors.line, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 11, paddingHorizontal: 13, borderBottomWidth: 1, borderBottomColor: colors.lineSoft, gap: 12 },
  rowMain: { flex: 1, minWidth: 0 },
  merchant: { fontSize: 14.5, fontWeight: '600', color: colors.ink },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 },
  meta: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, letterSpacing: 0.6 },
  pendingPill: { borderWidth: 1, borderStyle: 'dashed', borderColor: colors.faint, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1 },
  pendingTx: { fontSize: 8.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.inkSoft, letterSpacing: 1, textTransform: 'uppercase' },
  amount: { fontSize: 15, fontFamily: fonts.serif, color: colors.ink, fontVariant: ['tabular-nums'], letterSpacing: -0.2 },
});
