// BudgetsScreen — the home screen, in the Folio editorial-monochrome language:
// ivory ground, serif numerals, mono micro-labels, gradient bars with end caps,
// line glyphs instead of category color. Red/green appear ONLY on money.

import React, { useCallback, useMemo, useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Gauge } from 'lucide-react-native';
import { colors, fonts, radius, money } from '../theme';
import { Card, Money, SectionHead, HBar } from '../components/ui';
import { CategoryGlyph } from '../components/CategoryGlyph';
import { EnvelopeManager } from '../components/EnvelopeManager';
import { EnvelopeDetail } from '../components/EnvelopeDetail';
import { TransactionsList } from '../components/TransactionsList';
import { UpcomingBills } from '../components/UpcomingBills';
import { MonthCharges } from '../components/MonthCharges';
import { SubscriptionsSection } from '../components/SubscriptionsSection';
import { BudgetPlanner } from '../components/BudgetPlanner';
import { useData } from '../data/DataContext';
import type { Category } from '../db';

// ---------- envelope card (one grid cell) ----------
function EnvelopeCard({ cat, spent, onPress }: { cat: Category; spent: number; onPress: () => void }): React.ReactElement {
  const limit = cat.monthlyLimit;
  const pct = limit > 0 ? (spent / limit) * 100 : 0;
  const over = spent > limit;
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.ecWrap, pressed && styles.pressed]}>
      <Card style={over ? [styles.ec, styles.ecOver] : styles.ec}>
        <View style={styles.ecTop}>
          <CategoryGlyph name={cat.name} size={22} />
          <View style={styles.ecRight}>
            {over ? (
              <>
                <View style={styles.overChip}><Text style={styles.overChipTx}>OVER</Text></View>
                <Money style={[styles.ecVal, { color: colors.bad }]}>−{money(spent - limit).slice(1)}</Money>
              </>
            ) : (
              <>
                <Text style={styles.ecLabel}>LEFT</Text>
                <Money style={styles.ecVal}>{money(limit - spent)}</Money>
              </>
            )}
          </View>
        </View>
        <Text style={styles.ecName}>{cat.name}</Text>
        <View style={styles.ecBar}>
          <HBar pct={over ? 100 : pct} color={over ? colors.bad : undefined} height={3.5} />
        </View>
        <View style={styles.ecFoot}>
          <Money style={styles.ecFootSpent}>{money(spent)}</Money>
          <Money style={styles.ecFootOf}>OF {money(limit)}</Money>
        </View>
      </Card>
    </Pressable>
  );
}

// ---------- screen ----------
export function BudgetsScreen(): React.ReactElement {
  const { categories, spentByCategory, daysLeft, addExpense, today, period } = useData();
  // The budget window runs payday-to-payday, so label it by the period rather
  // than the calendar month — they diverge whenever payday lands early.
  const monthYear = period.label;

  const [sheetOpen, setSheetOpen] = useState(false);
  const [managing, setManaging] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [selCat, setSelCat] = useState('');
  const [amt, setAmt] = useState('');
  const [detailCat, setDetailCat] = useState<Category | null>(null);

  const totals = useMemo(() => {
    const budget = categories.reduce((s, c) => s + c.monthlyLimit, 0);
    // Only sum envelopes that still exist. Summing every key included buckets
    // for deleted envelopes, so the headline total disagreed with the grid of
    // envelope cards rendered directly beneath it.
    const spent = categories.reduce((s, c) => s + (spentByCategory[c.id] ?? 0), 0);
    const pct = budget > 0 ? spent / budget : 0; // guard ÷0
    return { budget, spent, pct };
  }, [categories, spentByCategory]);
  const over = totals.spent > totals.budget;

  const openSheet = useCallback(() => {
    setSelCat((cur) => (categories.some((c) => c.id === cur) ? cur : categories[0]?.id ?? ''));
    setSheetOpen(true);
  }, [categories]);

  const closeSheet = useCallback(() => { setSheetOpen(false); setAmt(''); }, []);

  const amount = Number.parseFloat(amt);
  const canSubmit = selCat !== '' && Number.isFinite(amount) && amount > 0;

  const submit = useCallback(async () => {
    const n = Number.parseFloat(amt);
    if (!selCat || !Number.isFinite(n) || n <= 0) return;
    await addExpense(selCat, n);
    setAmt('');
    setSheetOpen(false);
  }, [addExpense, amt, selCat]);

  const spentStr = money(totals.spent);
  const [spentInt, spentCents] = spentStr.split('.');

  return (
    <View style={styles.root}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {/* Brand header */}
        <View style={styles.apphead}>
          <View style={styles.brandRow}>
            <View style={styles.brandMark}><Gauge size={15} color={colors.ink} strokeWidth={2} /></View>
            <Text style={styles.brandName}>Dashboard</Text>
          </View>
          <Text style={styles.brandDate}>{monthYear.toUpperCase()}</Text>
        </View>

        {/* Summary card */}
        <Card style={styles.summary}>
          <View style={styles.sumRow}>
            <View style={styles.sumLeft}>
              <Text style={styles.microlabel}>SPENT THIS MONTH</Text>
              <Money style={styles.sumBig}>
                {spentInt}
                <Text style={styles.sumBigCents}>.{spentCents}</Text>
              </Money>
            </View>
            <View style={styles.sumRight}>
              <Text style={styles.microlabel}>{over ? 'OVER BUDGET' : `LEFT OF ${money(totals.budget)}`}</Text>
              <Money style={over ? [styles.sumRightVal, { color: colors.bad }] : styles.sumRightVal}>
                {over ? `−${money(totals.spent - totals.budget).slice(1)}` : money(totals.budget - totals.spent)}
              </Money>
            </View>
          </View>
          <View style={styles.sumBar}>
            <HBar pct={Math.min(totals.pct * 100, 100)} color={over ? colors.bad : undefined} height={4.5} />
          </View>
          <View style={styles.sumFoot}>
            <Text style={styles.microlabel}>{Math.round(totals.pct * 100)}% USED</Text>
            <Text style={styles.microlabel}>{daysLeft} DAYS TO GO</Text>
          </View>
        </Card>

        <Pressable style={({ pressed }) => [styles.planBtn, pressed && styles.pressed]} onPress={() => setPlanning(true)}>
          <Text style={styles.planTx}>SUGGEST BUDGETS</Text>
        </Pressable>
        {/* Past months live nowhere else — the screen above is the current pay
            period only — so this sits up top, not under the fold. */}
        <Pressable style={({ pressed }) => [styles.planBtn, pressed && styles.pressed]} onPress={() => setBrowsing(true)}>
          <Text style={styles.planTx}>VIEW PAST MONTHS</Text>
        </Pressable>

        {/* Envelopes grid */}
        <SectionHead title="Envelopes" action={categories.length === 0 ? '+ Add' : 'Manage'} onAction={() => setManaging(true)} />
        {categories.length === 0 ? (
          <Pressable style={({ pressed }) => [styles.emptyCard, pressed && styles.pressed]} onPress={() => setManaging(true)}>
            <Text style={styles.emptyTitle}>No envelopes yet</Text>
            <Text style={styles.emptySub}>
              Add one per spending category — groceries, dining out, gas — each with a monthly budget. Tap to start.
            </Text>
          </Pressable>
        ) : (
          <View style={styles.grid}>
            {categories.map((cat) => (
              <EnvelopeCard key={cat.id} cat={cat} spent={spentByCategory[cat.id] ?? 0} onPress={() => setDetailCat(cat)} />
            ))}
          </View>
        )}

        <UpcomingBills />

        <SubscriptionsSection />

        <TransactionsList />
      </ScrollView>

      <MonthCharges visible={browsing} onClose={() => setBrowsing(false)} />

      <EnvelopeManager visible={managing} onClose={() => setManaging(false)} />
      <EnvelopeDetail category={detailCat} spent={detailCat ? spentByCategory[detailCat.id] ?? 0 : 0} onClose={() => setDetailCat(null)} />
      <BudgetPlanner visible={planning} onClose={() => setPlanning(false)} />

      {/* Floating "Add expense" button */}
      {categories.length > 0 ? (
      <View style={styles.fabWrap} pointerEvents="box-none">
        <Pressable
          onPress={openSheet}
          style={({ pressed }) => [styles.fab, pressed && styles.pressed]}
        >
          <Text style={styles.fabText}>+ ADD EXPENSE</Text>
        </Pressable>
      </View>
      ) : null}

      {/* Add-expense bottom sheet */}
      <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={closeSheet}>
        <View style={styles.modalRoot}>
          <Pressable style={styles.backdrop} onPress={closeSheet} />
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <View style={styles.sheet}>
              <View style={styles.grab} />
              <Text style={styles.sheetTitle}>Add an expense</Text>

              <Text style={styles.fieldLabel}>ENVELOPE</Text>
              <View style={styles.catRow}>
                {categories.map((c) => {
                  const sel = c.id === selCat;
                  return (
                    <Pressable
                      key={c.id}
                      onPress={() => setSelCat(c.id)}
                      style={({ pressed }) => [
                        styles.catBtn,
                        sel && styles.catBtnSel,
                        pressed && styles.catBtnPressed,
                      ]}
                    >
                      <Text style={[styles.catBtnText, sel && styles.catBtnTextSel]}>{c.name}</Text>
                    </Pressable>
                  );
                })}
              </View>

              <Text style={styles.fieldLabel}>AMOUNT</Text>
              <View style={styles.amtWrap}>
                <Text style={styles.amtPrefix}>$</Text>
                <TextInput
                  style={styles.amtInput}
                  value={amt}
                  onChangeText={setAmt}
                  keyboardType="decimal-pad"
                  placeholder="0"
                  placeholderTextColor={colors.faint}
                />
              </View>

              <Pressable
                onPress={submit}
                disabled={!canSubmit}
                style={({ pressed }) => [
                  styles.go,
                  !canSubmit && styles.goDisabled,
                  pressed && canSubmit && styles.goPressed,
                ]}
              >
                <Text style={styles.goText}>Add to envelope</Text>
              </Pressable>
            </View>
          </KeyboardAvoidingView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.ground },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 16, paddingBottom: 90 },
  pressed: { opacity: 0.75 },

  microlabel: { fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1.4, color: colors.inkSoft },

  // --- brand header ---
  apphead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 8, paddingBottom: 16, paddingHorizontal: 2 },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  brandMark: { width: 28, height: 28, borderRadius: 9, borderWidth: 1.25, borderColor: colors.ink, alignItems: 'center', justifyContent: 'center' },
  brandName: { fontSize: 19, fontFamily: fonts.serif, color: colors.ink, letterSpacing: -0.2 },
  brandDate: { fontSize: 9, fontFamily: fonts.mono, letterSpacing: 1.6, color: colors.inkSoft },

  // --- summary card ---
  summary: { paddingTop: 16, paddingHorizontal: 17, paddingBottom: 15 },
  sumRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  sumLeft: { flexShrink: 1 },
  sumBig: { fontSize: 36, fontFamily: fonts.serif, letterSpacing: -1, lineHeight: 40, marginTop: 6, color: colors.ink },
  sumBigCents: { fontSize: 16, fontFamily: fonts.serifReg, color: colors.inkSoft, letterSpacing: 0 },
  sumRight: { alignItems: 'flex-end' },
  sumRightVal: { fontSize: 18, fontFamily: fonts.serif, marginTop: 7, color: colors.ink },
  sumBar: { marginTop: 16 },
  sumFoot: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 10 },

  // --- suggest budgets ---
  planBtn: { marginTop: 12, height: 44, borderRadius: 13, borderWidth: 1.25, borderColor: colors.ink, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.card },
  planTx: { color: colors.ink, fontSize: 10, fontFamily: fonts.mono, letterSpacing: 1.6, fontWeight: '700' },

  // --- envelopes grid ---
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 11, marginTop: 2 },
  ecWrap: { width: '48.4%' },
  ec: { width: '100%', paddingTop: 13, paddingHorizontal: 13, paddingBottom: 12 },
  ecOver: { borderColor: colors.ink, borderWidth: 1.5 },
  ecTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
  ecRight: { alignItems: 'flex-end' },
  ecLabel: { fontSize: 8, fontFamily: fonts.mono, letterSpacing: 1.2, color: colors.faint },
  ecVal: { fontSize: 13.5, fontFamily: fonts.serif, color: colors.ink, marginTop: 2 },
  overChip: { backgroundColor: colors.ink, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  overChipTx: { fontSize: 7.5, fontFamily: fonts.mono, letterSpacing: 1.4, color: colors.ground, fontWeight: '700' },
  ecName: { fontSize: 14.5, fontFamily: fonts.serif, letterSpacing: -0.1, marginTop: 10, color: colors.ink },
  ecBar: { marginTop: 9 },
  ecFoot: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8 },
  ecFootSpent: { fontSize: 9.5, fontFamily: fonts.mono, color: colors.ink, fontWeight: '700' },
  ecFootOf: { fontSize: 9.5, fontFamily: fonts.mono, color: colors.faint },

  emptyCard: {
    backgroundColor: colors.card, borderRadius: 18, borderWidth: 1, borderColor: colors.line,
    padding: 20, alignItems: 'center', marginTop: 2,
  },
  emptyTitle: { fontSize: 15, fontFamily: fonts.serif, color: colors.ink },
  emptySub: { fontSize: 12.5, color: colors.inkSoft, lineHeight: 18, textAlign: 'center', marginTop: 6 },

  // --- FAB ---
  fabWrap: { position: 'absolute', left: 0, right: 0, bottom: 14, alignItems: 'center' },
  fab: {
    height: 46,
    paddingHorizontal: 22,
    borderRadius: 23,
    backgroundColor: colors.ink,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: colors.ink,
    shadowOpacity: 0.3,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
  fabText: { fontSize: 10.5, fontFamily: fonts.mono, letterSpacing: 1.6, fontWeight: '700', color: colors.ground },

  // --- add-expense sheet ---
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: colors.scrim },
  sheet: {
    backgroundColor: colors.card,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    paddingTop: 8,
    paddingHorizontal: 18,
    paddingBottom: 22,
  },
  grab: { width: 38, height: 4, borderRadius: 3, backgroundColor: colors.line, alignSelf: 'center', marginBottom: 14 },
  sheetTitle: { fontSize: 18, fontFamily: fonts.serif, letterSpacing: -0.3, color: colors.ink },
  fieldLabel: { fontSize: 9, fontFamily: fonts.mono, letterSpacing: 1.4, marginTop: 16, marginBottom: 8, color: colors.inkSoft },
  catRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  catBtn: {
    borderWidth: 1.25,
    borderColor: colors.line,
    backgroundColor: colors.card,
    borderRadius: radius.pill,
    paddingVertical: 7,
    paddingHorizontal: 12,
  },
  catBtnSel: { borderColor: colors.ink, backgroundColor: colors.ink },
  catBtnPressed: { opacity: 0.85 },
  catBtnText: { fontSize: 12.5, fontWeight: '600', color: colors.inkMid },
  catBtnTextSel: { color: colors.ground },
  amtWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1.25,
    borderColor: colors.line,
    borderRadius: 14,
    paddingHorizontal: 15,
    marginTop: 2,
  },
  amtPrefix: { fontSize: 22, fontFamily: fonts.serif, color: colors.ink },
  amtInput: { flex: 1, fontSize: 22, fontWeight: '700', paddingVertical: 14, paddingHorizontal: 6, color: colors.ink },
  go: { marginTop: 18, height: 52, borderRadius: 15, backgroundColor: colors.ink, alignItems: 'center', justifyContent: 'center' },
  goDisabled: { opacity: 0.45 },
  goPressed: { opacity: 0.9 },
  goText: { fontSize: 15, fontWeight: '700', letterSpacing: -0.2, color: colors.ground },
});
