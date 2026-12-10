import React, { useMemo, useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { colors, money } from '../theme';
import { BottomSheet, Field, Chip, PrimaryButton, DangerButton } from './sheets';
import { useFeedback } from './Feedback';
import { useData } from '../data/DataContext';
import type { Recurring } from '../logic/finance';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Full recurring-bills manager, opened from Home's "See all" — or, with
 *  `bill`, straight onto that bill's edit form from wherever the bill was
 *  tapped. Delete used to be reachable only through See all → bill → form,
 *  so a bill seen anywhere else looked impossible to remove. */
export function RecurringManager({ visible, onClose, bill }: { visible: boolean; onClose: () => void; bill?: Recurring | null }) {
  const { recurring, addRecurring, updateRecurring, deleteRecurring } = useData();
  const { confirm, toast } = useFeedback();
  // null = list view; 'new' or a bill = form view
  const [editing, setEditing] = useState<Recurring | 'new' | null>(null);
  // Opened onto one bill: finishing with it closes the sheet rather than
  // dropping into a list the user never asked for.
  const direct = bill != null;
  const [lastKey, setLastKey] = useState<string | null>(null);
  const key = visible ? (bill?.id ?? 'list') : 'closed';
  if (key !== lastKey) {
    setLastKey(key);
    setEditing(visible && bill ? bill : null);
  }

  // Monthly-equivalent so a yearly subscription doesn't read as a huge monthly bill.
  const total = useMemo(() => recurring.reduce((s, b) => s + (b.cadence === 'yearly' ? b.amount / 12 : b.amount), 0), [recurring]);

  const close = () => { setEditing(null); onClose(); };
  const doneEditing = () => (direct ? close() : setEditing(null));

  return (
    <BottomSheet visible={visible} onClose={close} title={editing ? (editing === 'new' ? 'Add a bill' : 'Edit bill') : 'Recurring bills'}>
      {editing ? (
        <BillForm
          bill={editing === 'new' ? null : editing}
          onCancel={doneEditing}
          onSave={async (f) => {
            if (editing === 'new') await addRecurring(f.name, f.category, f.amount, f.dayOfMonth, f.cadence, f.month, f.kind);
            else await updateRecurring(editing.id, f);
            doneEditing();
          }}
          onDelete={editing !== 'new' ? async () => {
            const ok = await confirm({ title: 'Delete bill', message: `"${editing.name}" will be removed.`, confirmLabel: 'Delete', destructive: true });
            if (ok) { await deleteRecurring(editing.id); toast('Bill deleted'); doneEditing(); }
          } : undefined}
        />
      ) : (
        <View>
          <View style={styles.totalRow}>
            <Text style={styles.totalLabel}>{recurring.length} bills</Text>
            <Text style={styles.totalAmt}>{money(total)}/mo</Text>
          </View>
          {recurring.map((b) => (
            <Pressable key={b.id} style={styles.row} onPress={() => setEditing(b)}>
              <View style={styles.day}>
                <Text style={styles.dayNum}>{b.dayOfMonth}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <View style={styles.nameRow}>
                  <Text style={styles.name}>{b.name}</Text>
                  {b.kind === 'subscription' ? <View style={styles.subPill}><Text style={styles.subPillTx}>SUB</Text></View> : null}
                </View>
                <Text style={styles.cat}>{b.category}{b.cadence === 'yearly' ? ` · yearly (${MONTHS[(b.month ?? 1) - 1]} ${b.dayOfMonth})` : ''}</Text>
              </View>
              <Text style={styles.amt}>{money(b.amount)}{b.cadence === 'yearly' ? '/yr' : ''}</Text>
            </Pressable>
          ))}
          <PrimaryButton label="+ Add bill" onPress={() => setEditing('new')} />
        </View>
      )}
    </BottomSheet>
  );
}

function BillForm({
  bill, onSave, onDelete, onCancel,
}: {
  bill: Recurring | null;
  onSave: (f: { name: string; category: string; amount: number; dayOfMonth: number; cadence: 'monthly' | 'yearly'; month: number | null; kind: 'bill' | 'subscription' }) => void;
  onDelete?: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(bill?.name ?? '');
  const [category, setCategory] = useState(bill?.category ?? '');
  const [amount, setAmount] = useState(bill ? String(bill.amount) : '');
  const [day, setDay] = useState(bill ? String(bill.dayOfMonth) : '');
  const [cadence, setCadence] = useState<'monthly' | 'yearly'>(bill?.cadence ?? 'monthly');
  const [month, setMonth] = useState(bill?.month ? String(bill.month) : '');
  const [kind, setKind] = useState<'bill' | 'subscription'>(bill?.kind ?? 'bill');

  const amt = parseFloat(amount);
  const d = parseInt(day, 10);
  const mo = parseInt(month, 10);
  const monthOk = cadence === 'monthly' || (mo >= 1 && mo <= 12);
  const valid = name.trim().length > 0 && amt > 0 && d >= 1 && d <= 31 && monthOk;

  return (
    <View>
      <Field label="Name" value={name} onChangeText={setName} placeholder="Rent" autoFocus />
      <Field label="Category" value={category} onChangeText={setCategory} placeholder="Housing" />
      <Field label="Amount" value={amount} onChangeText={setAmount} placeholder="0" keyboardType="decimal-pad" money />
      <Text style={styles.cadLabel}>Type</Text>
      <View style={styles.cadRow}>
        <Chip label="Bill (need)" selected={kind === 'bill'} onPress={() => setKind('bill')} />
        <Chip label="Subscription" selected={kind === 'subscription'} onPress={() => setKind('subscription')} />
      </View>
      <Text style={styles.cadLabel}>Repeats</Text>
      <View style={styles.cadRow}>
        <Chip label="Monthly" selected={cadence === 'monthly'} onPress={() => setCadence('monthly')} />
        <Chip label="Yearly" selected={cadence === 'yearly'} onPress={() => setCadence('yearly')} />
      </View>
      {cadence === 'yearly' ? (
        <Field label="Month (1–12)" value={month} onChangeText={setMonth} placeholder="1" keyboardType="number-pad" />
      ) : null}
      <Field label="Day of month (1–31)" value={day} onChangeText={setDay} placeholder="1" keyboardType="number-pad" />
      <PrimaryButton
        label={bill ? 'Save' : 'Add'}
        disabled={!valid}
        onPress={() => valid && onSave({ name: name.trim(), category: category.trim() || (kind === 'subscription' ? 'Subscription' : 'Bill'), amount: amt, dayOfMonth: d, cadence, month: cadence === 'yearly' ? mo : null, kind })}
      />
      {onDelete ? <DangerButton label="Delete bill" onPress={onDelete} /> : null}
      <Pressable style={styles.cancel} onPress={onCancel}><Text style={styles.cancelTx}>Cancel</Text></Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  totalRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 },
  totalLabel: { fontSize: 12.5, color: colors.greige, fontWeight: '600' },
  totalAmt: { fontSize: 14, color: colors.ink, fontWeight: '700', fontVariant: ['tabular-nums'] },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: colors.lineSoft },
  day: { width: 34, height: 34, borderRadius: 9, backgroundColor: colors.ground, alignItems: 'center', justifyContent: 'center' },
  dayNum: { fontSize: 15, fontWeight: '700', color: colors.ink, fontVariant: ['tabular-nums'] },
  name: { fontSize: 14, fontWeight: '600', color: colors.ink },
  cat: { fontSize: 11.5, color: colors.greige, marginTop: 2 },
  amt: { fontSize: 14, fontWeight: '700', color: colors.ink, fontVariant: ['tabular-nums'] },
  cancel: { marginTop: 12, height: 44, alignItems: 'center', justifyContent: 'center' },
  cancelTx: { color: colors.greige, fontSize: 15, fontWeight: '600' },
  cadLabel: { fontSize: 12.5, fontWeight: '600', color: colors.inkMid, marginTop: 14, marginBottom: 8 },
  cadRow: { flexDirection: 'row', gap: 8, marginBottom: 4 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  subPill: { backgroundColor: colors.indigo + '1A', borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 },
  subPillTx: { fontSize: 8.5, fontWeight: '800', color: colors.indigo, letterSpacing: 0.5 },
});
