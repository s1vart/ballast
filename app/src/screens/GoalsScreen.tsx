import React, { useState } from 'react';
import { ScrollView, View, Text, StyleSheet, Pressable } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { colors, fonts, money } from '../theme';
import { Card, Money, SectionHead, HBar } from '../components/ui';
import { CategoryGlyph } from '../components/CategoryGlyph';
import { GoalEditor } from '../components/GoalEditor';
import { useData } from '../data/DataContext';
import { displayName } from '../types';
import { goalCurrent, goalMonthly } from '../logic/goals';
import type { Goal } from '../db';

// ---------- helpers ----------

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtMonth = (iso: string): string => `${MONTH_ABBR[Number(iso.split('-')[1]) - 1]} ${iso.split('-')[0]}`;

/** "Done ~Mar 2027" / "10+ yrs" / "Reached 🎉" projection for a goal's footer. */
function completionLabel(current: number, target: number, monthly: number, today: Date): string {
  if (current >= target) return 'Reached 🎉';
  if (monthly <= 0) return '—';
  const months = Math.ceil((target - current) / monthly);
  if (months > 120) return '10+ yrs';
  const done = new Date(today.getFullYear(), today.getMonth() + months, 1);
  return `Done ~${MONTH_ABBR[done.getMonth()]} ${done.getFullYear()}`;
}

function PencilGlyph({ color }: { color: string }) {
  return (
    <Svg width={15} height={15} viewBox="0 0 24 24" fill="none">
      <Path
        d="M17 3.5l3.5 3.5L8 19.5 3.5 20.5 4.5 16 17 3.5z"
        stroke={color}
        strokeWidth={1.8}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** "Jul 28" from an ISO date. */
const shortDay = (iso: string): string => {
  const [, m, d] = iso.split('-').map(Number);
  return m && d ? `${MONTH_ABBR[m - 1]} ${d}` : iso;
};

// ---------- screen ----------

export function GoalsScreen() {
  const { goals, accounts, recurringTransfers, depositTxns, breakdown, paycheckConfig, today } = useData();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorGoal, setEditorGoal] = useState<Goal | null>(null);
  const openEditor = (g: Goal | null) => { setEditorGoal(g); setEditorOpen(true); };
  // Which goal is expanded to show its deposit history (tap toggles; the
  // pencil is the editor now — editing was demoted from the whole-card tap).
  const [expanded, setExpanded] = useState<string | null>(null);

  const investGoals = goals.filter((g) => g.kind === 'goal');
  const retirement = goals.find((g) => g.kind === 'retirement');

  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <View style={styles.firstHead}>
        <SectionHead title="Investment goals" action="+ New" onAction={() => openEditor(null)} />
      </View>

      {investGoals.map((g) => {
        const linked = g.accountId ? accounts.find((a) => a.id === g.accountId) ?? null : null;
        // deposits + today are required for contributions mode; without them it
        // sums an empty list and every such goal reads $0.
        const cur = goalCurrent(g, accounts, depositTxns, today);
        const mo = goalMonthly(g, cur, recurringTransfers, today, depositTxns);
        const pct = g.target > 0 ? (cur / g.target) * 100 : 0;
        // The date lives ONCE, in the footer — the sub line only carries how it's funded.
        const src = g.contributionKey ? ' · AUTO' : '';
        const done = g.targetDate ? (cur >= g.target ? 'Reached 🎉' : `Target ${fmtMonth(g.targetDate)}`) : completionLabel(cur, g.target, mo, today);
        const open = expanded === g.id;
        // Inflows into the linked account, newest first — the deposits this
        // goal's progress is actually made of.
        const deps = g.accountId
          ? depositTxns.filter((t) => t.accountId === g.accountId && t.amount < 0).slice(-5).reverse()
          : [];
        return (
          <Pressable key={g.id} onPress={() => setExpanded(open ? null : g.id)}>
          <Card style={styles.goalCard}>
            <View style={styles.headRow}>
              <CategoryGlyph name={g.name} size={20} />
              <View style={styles.headMid}>
                <Text style={styles.goalName} numberOfLines={1}>{g.name}</Text>
                <Text style={styles.goalSub} numberOfLines={1}>
                  {money(mo, { sign: true })}/MO{src}{linked ? ` · ${displayName(linked).toUpperCase()}` : ''}
                </Text>
              </View>
              <Text style={styles.goalPct}>{Math.round(pct)}%</Text>
              <Pressable
                hitSlop={10}
                onPress={(e) => { e.stopPropagation(); openEditor(g); }}
                style={({ pressed }) => [styles.pencil, pressed && styles.pencilPressed]}
              >
                <PencilGlyph color={colors.inkSoft} />
              </Pressable>
            </View>
            <View style={styles.barWrap}>
              <HBar pct={pct} height={3.5} />
            </View>
            <View style={styles.foot}>
              <Text style={styles.footText}>
                <Money style={styles.footBold}>{money(cur)}</Money>
                {' OF '}
                <Money>{money(g.target)}</Money>
              </Text>
              <Text style={styles.footText}>{done.toUpperCase()}</Text>
            </View>

            {open ? (
              <View style={styles.depBox}>
                {deps.length > 0 ? (
                  <>
                    <Text style={styles.depLabel}>RECENT DEPOSITS{linked ? ` · ${displayName(linked).toUpperCase()}` : ''}</Text>
                    {deps.map((d) => (
                      <View key={d.id} style={styles.depRow}>
                        <Text style={styles.depDate}>{shortDay(d.date)}</Text>
                        <Text style={styles.depName} numberOfLines={1}>{d.merchant || d.name}</Text>
                        <Money style={styles.depAmt}>+{money(Math.abs(d.amount))}</Money>
                      </View>
                    ))}
                  </>
                ) : (
                  <Text style={styles.depEmpty}>
                    {g.accountId
                      ? 'No deposits into this account yet.'
                      : 'Not linked to an account — tap the pencil to link one and progress tracks itself.'}
                  </Text>
                )}
              </View>
            ) : null}
          </Card>
          </Pressable>
        );
      })}

      {retirement ? (
        <>
          <SectionHead title="Retirement" />
          <Card style={styles.goalCard}>
            <View style={styles.headRow}>
              <CategoryGlyph name="retirement" size={20} />
              <View style={styles.headMid}>
                <Text style={styles.goalName} numberOfLines={1}>{retirement.name}</Text>
                <Text style={styles.goalSub}>
                  +{money(breakdown.contrib)}/MO + {paycheckConfig.matchPct}% MATCH
                </Text>
              </View>
              <Money style={styles.goalPct}>
                {money(retirement.current)}
              </Money>
            </View>
            <View style={[styles.foot, styles.retFoot]}>
              <Text style={styles.footText}>
                CONTRIBUTING <Text style={styles.footBold}>{paycheckConfig.contribPct}%</Text> OF SALARY
              </Text>
              <Text style={styles.footText}>ADJUST IN PAYCHECK →</Text>
            </View>
          </Card>
        </>
      ) : null}

      <GoalEditor visible={editorOpen} goal={editorGoal} onClose={() => setEditorOpen(false)} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.ground },
  content: { paddingHorizontal: 16, paddingBottom: 24 },
  firstHead: { marginTop: -10 },
  goalCard: { paddingVertical: 15, paddingHorizontal: 16, marginBottom: 11 },
  headRow: { flexDirection: 'row', alignItems: 'center', gap: 11 },
  headMid: { flex: 1, minWidth: 0 },
  goalName: { fontSize: 16.5, fontFamily: fonts.serif, color: colors.ink, letterSpacing: -0.1 },
  goalSub: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, marginTop: 4, letterSpacing: 0.5 },
  goalPct: { fontSize: 16.5, fontFamily: fonts.serif, color: colors.ink, fontVariant: ['tabular-nums'] },
  barWrap: { marginTop: 12 },
  foot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 9 },
  retFoot: { marginTop: 11 },
  footText: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.faint, letterSpacing: 0.5 },
  footBold: { color: colors.ink, fontWeight: '700', fontSize: 11.5 },

  pencil: { padding: 5, marginLeft: 2 },
  pencilPressed: { opacity: 0.5 },
  depBox: { marginTop: 12, borderTopWidth: 1, borderTopColor: colors.lineSoft, paddingTop: 10 },
  depLabel: { fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1.2, color: colors.faint, marginBottom: 6 },
  depRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 5.5 },
  depDate: { fontSize: 12, fontWeight: '600', color: colors.inkSoft, width: 46 },
  depName: { flex: 1, fontSize: 13, fontWeight: '500', color: colors.inkMid },
  depAmt: { fontSize: 13, fontFamily: fonts.serif, color: colors.good, fontVariant: ['tabular-nums'] },
  depEmpty: { fontSize: 12.5, fontWeight: '500', color: colors.inkSoft, lineHeight: 17 },
});
