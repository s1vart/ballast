import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ScrollView, View, Text, StyleSheet, Animated, Easing, Pressable } from 'react-native';
import { colors, fonts, radius, money } from '../theme';
import { Card, Money, SectionHead, HBar, Swatch } from '../components/ui';
import { projectableBills, budgetStanding } from '../logic/finance';
import { BottomSheet, Field, PrimaryButton, Chip, DangerButton } from '../components/sheets';
import { useFeedback } from '../components/Feedback';
import { useData } from '../data/DataContext';
import { displayName } from '../types';
import { Filing, FILING_LABEL, TAX_YEAR } from '../logic/tax';
import { stateByCode, stateRateLabel } from '../logic/stateTax';
import { StatePicker } from '../components/StatePicker';
import { RecurringManager } from '../components/RecurringManager';
import type { Recurring } from '../logic/finance';
import type { Profile } from '../db';

const MONTHS_LONG = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const FILINGS: Filing[] = ['single', 'mfj', 'mfs', 'hoh'];
const FILING_SHORT: Record<Filing, string> = {
  single: 'Single',
  mfj: 'MFJ',
  mfs: 'MFS',
  hoh: 'HoH',
};

const monthName = (m: number) => MONTHS_LONG[Math.min(Math.max(m, 1), 12) - 1];
/** Format a Date like "Sep 15". */
const shortDate = (d: Date) => `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
/** Parse a numeric string field; returns fallback when blank/invalid. */
const num = (s: string, fallback = 0) => {
  const cleaned = s.replace(/[^0-9.]/g, '');
  if (cleaned.length === 0) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
};

export function PaycheckScreen() {
  const {
    profile, tax, monthlyNetIncome, today, updateProfile, restartOnboarding, projection,
    recurring, categories, savingsTransfer, goalContributionRows, goalContributions,
    incomeEvents, payPattern, period, paycheckTotal, paycheckLegs, accounts, periodStartBalance, taxYear,
    spentByCategory,
  } = useData();
  const { toast, confirm } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [openBills, setOpenBills] = useState(false);
  const [openOver, setOpenOver] = useState(false);
  const [openedBill, setOpenedBill] = useState<Recurring | null>(null);

  if (!profile || !tax) {
    return (
      <View style={styles.emptyRoot}>
        <Text style={styles.emptyText}>Finish setup to see your income & taxes.</Text>
      </View>
    );
  }

  const rate = Math.round(tax.estimate.effectiveRate * 100);
  const barPct = tax.targetToDate > 0 ? (tax.setAside / tax.targetToDate) * 100 : 0;
  const onTrack = tax.gap >= 0;

  // Same inputs the projection itself uses — one source of truth, no more
  // "different take-home on different screens".
  const billRows = projectableBills(recurring, today.getMonth() + 1);
  const bills = billRows.reduce((s, b) => s + b.amount, 0);
  // Overspend is netted against the WHOLE budget, which is the same figure the
  // Budgets tab prints. Envelopes are soft categories here; the pool is the real
  // constraint, so unused room in one cancels an overage in another and the
  // ledger books max(Σlimit, Σspent) rather than Σ max(limit, spent).
  //
  // The two screens saying different numbers under the same words — "$134 over"
  // against "$400 over" — was the whole reason this changed.
  const { budget: variableBudget, over: overspentRows, unusedRoom, netOver: overspend } =
    budgetStanding(categories, spentByCategory);
  const lastDay = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const monthShort = MONTHS_SHORT[today.getMonth()];

  // The ledger is a FULL-MONTH account: month-start balance + everything that
  // happens during the month = where it ends. It used to mix frames — today's
  // balance (which already contains this month's paychecks and paid bills) plus
  // full-month flows — so mid-month the rows double-counted whatever had
  // already happened and never summed to the projected balance.
  //
  // Income mirrors the projection's own choice exactly: detected pattern →
  // this month's real paydays (possibly two, possibly none); no pattern → the
  // profile's flat figure. Start-of-month is then derived from the projection,
  // so the column sums to the bottom line by construction.
  const incomeTotal = payPattern ? incomeEvents.reduce((s, e) => s + e.amount, 0) : monthlyNetIncome;
  // Legs of the paycheck that landed somewhere other than checking.
  const checkingAcct = accounts.find((a) => (a.subtype ?? '').includes('checking') && paycheckLegs.some((l) => l.accountId === a.id));
  const directLegs = paycheckLegs.filter((l) => l.accountId !== (checkingAcct?.id ?? null));
  // MEASURED opening balance, not one derived from the projection. Deriving it
  // produced a "Start of August" that could read negative while the account had
  // never been overdrawn, because it was algebra rather than a balance.
  const goalOut = goalContributionRows.reduce((s, g) => s + g.amount, 0);
  const startOfMonth = periodStartBalance ?? 0;
  // Everything applied exactly once to a figure from before the period began.
  const projectedEnd = startOfMonth + incomeTotal - bills - variableBudget - overspend - savingsTransfer - goalOut;
  const incomeLabel = !payPattern
    ? 'Take-home pay'
    : incomeEvents.length === 0
      ? 'Take-home (no payday this month)'
      : incomeEvents.length > 1
        ? `Take-home (${incomeEvents.length} paychecks)`
        : 'Take-home pay';

  return (
    <>
      <ScrollView style={styles.root} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/* ---------- Income ---------- */}
        <SectionHead title="Income" />

        <Card style={styles.heroCard}>
          <Text style={styles.cardLabel}>Take-home this period</Text>
          <Money style={styles.hero}>{money(paycheckTotal > 0 ? paycheckTotal : monthlyNetIncome)}</Money>
          <Text style={styles.caption}>
            {paycheckTotal > 0 ? 'actually deposited' : 'estimated, after taxes'}
          </Text>
          {/* Payroll can split across accounts — showing only the checking slice
              understated take-home by the amount routed elsewhere. */}
          {paycheckLegs.length > 1 ? (
            <View style={styles.breakdown}>
              {paycheckLegs.map((l, i) => {
                const a = accounts.find((x) => x.id === l.accountId);
                return (
                  <View key={`${l.accountId}-${i}`} style={styles.breakRow}>
                    <View style={styles.breakLeft}>
                      <Swatch color={i === 0 ? colors.good : colors.blue} />
                      <Text style={styles.breakLabel} numberOfLines={1}>{a ? displayName(a) : l.label}</Text>
                    </View>
                    <Money style={[styles.breakValue, { color: colors.good }]}>+{money(l.amount)}</Money>
                  </View>
                );
              })}
            </View>
          ) : null}
        </Card>

        {/* ---------- Paycheck breakdown (end-of-month projection) ---------- */}
        <SectionHead title="Paycheck breakdown" />
        <Card style={styles.calc}>
          <Text style={styles.calcLabel}>{`CHECKING ONLY · ${period.label.toUpperCase()}`}</Text>
          <View style={styles.lrow}>
            <Text style={styles.lrowLabel}>{`Start of ${period.label.split(' ')[0]}`}</Text>
            <Money style={styles.lrowValue}>{money(startOfMonth)}</Money>
          </View>
          <View style={styles.lrow}>
            <Text style={styles.lrowLabel}>{incomeLabel}</Text>
            <Money style={[styles.lrowValue, { color: colors.good }]}>+{money(incomeTotal)}</Money>
          </View>
          {/* Payroll legs that never touch checking belong on the income card,
              not in this column — but say where they went so the difference
              between the two totals is explained rather than mysterious. */}
          {directLegs.length > 0 ? (
            <View style={styles.asideBox}>
              <Text style={styles.asideLabel}>PAID STRAIGHT IN, BYPASSING CHECKING</Text>
              {directLegs.map((l, i) => {
                const a = accounts.find((x) => x.id === l.accountId);
                return (
                  <View key={`${l.accountId}-${i}`} style={styles.asideRow}>
                    <Text style={styles.asideName} numberOfLines={1}>{a ? displayName(a) : l.label}</Text>
                    <Money style={styles.asideAmt}>+{money(l.amount)}</Money>
                  </View>
                );
              })}
            </View>
          ) : null}
          {/* A bare "Recurring bills −$216" is opaque — the figure only earns
              trust once you can open it and see the charges inside. */}
          <ExpandRow
            label="Recurring bills"
            amount={bills}
            count={billRows.length}
            open={openBills}
            onToggle={() => setOpenBills((v) => !v)}
            asideLabel="WHAT MAKES THIS UP"
          >
            {billRows.map((b) => (
              <Pressable key={b.id} onPress={() => setOpenedBill(b)} style={({ pressed }) => [styles.asideRow, pressed && { opacity: 0.6 }]}>
                <Text style={styles.asideName} numberOfLines={1}>
                  {b.name}
                  <Text style={styles.asideDay}>{`  ${monthShort} ${b.dayOfMonth}`}</Text>
                </Text>
                <Money style={styles.asideCost}>{money(b.amount)}</Money>
              </Pressable>
            ))}
          </ExpandRow>
          <RecurringManager visible={openedBill !== null} bill={openedBill} onClose={() => setOpenedBill(null)} />
          <View style={styles.lrow}>
            <Text style={styles.lrowLabel}>Variable budget</Text>
            <Money style={[styles.lrowValue, { color: colors.bad }]}>−{money(variableBudget)}</Money>
          </View>
          {/* Only the OVER side is booked. Coming in under budget is not money
              back in the projection — the period isn't finished spending it. */}
          {overspend > 0 ? (
            <ExpandRow
              label="Over budget so far"
              amount={overspend}
              count={overspentRows.length}
              open={openOver}
              onToggle={() => setOpenOver((v) => !v)}
              asideLabel="ENVELOPES PAST THEIR LIMIT"
              emphasize
            >
              {overspentRows.map((r) => (
                <View key={r.id} style={styles.asideRow}>
                  <Text style={styles.asideName} numberOfLines={1}>{r.label}</Text>
                  <Money style={styles.asideCost}>{money(r.amount)}</Money>
                </View>
              ))}
              {/* Without these two lines the rows above sum to the GROSS overage
                  and visibly disagree with the total on the row that opened
                  them — the same two-numbers-one-name problem, moved inside the
                  card. Spell the cancellation out instead. */}
              {unusedRoom > 0 ? (
                <>
                  <View style={[styles.asideRow, styles.asideRule]}>
                    <Text style={styles.asideName} numberOfLines={1}>Unused in other envelopes</Text>
                    <Money style={styles.asideCredit}>−{money(unusedRoom)}</Money>
                  </View>
                  <View style={styles.asideRow}>
                    <Text style={styles.asideNetName}>Net over budget</Text>
                    <Money style={styles.asideNetAmt}>{money(overspend)}</Money>
                  </View>
                </>
              ) : null}
            </ExpandRow>
          ) : null}
          {goalContributionRows.map((g) => (
            <View key={g.id} style={styles.lrow}>
              <Text style={styles.lrowLabel} numberOfLines={1}>{g.label}</Text>
              <Money style={[styles.lrowValue, { color: colors.bad }]}>−{money(g.amount)}</Money>
            </View>
          ))}
          {savingsTransfer > 0 ? (
            <View style={styles.lrow}>
              <Text style={styles.lrowLabel}>Savings transfer</Text>
              <Money style={[styles.lrowValue, { color: colors.bad }]}>−{money(savingsTransfer)}</Money>
            </View>
          ) : null}
          {(() => {
            const net = projectedEnd - startOfMonth; // whole period's net flow (+/-)
            const up = net >= 0;
            return (
              <View style={[styles.lrow, styles.lrowNet]}>
                <Text style={styles.netLabel}>Net this month</Text>
                <Money style={[styles.netValue, { color: up ? colors.good : colors.bad }]}>{up ? '+' : '−'}{money(Math.abs(net))}</Money>
              </View>
            );
          })()}
          <View style={[styles.lrow, styles.lrowTotal]}>
            <Text style={styles.totalLabel}>Projected balance</Text>
            <Money style={styles.totalValue}>{money(projectedEnd)}</Money>
          </View>
        </Card>

        {profile.hasW2 ? (
          <Card style={styles.rowCard}>
            <View style={styles.rowTop}>
              <Text style={styles.rowTitle}>W2 salary</Text>
              <Money style={styles.rowAmt}>{money(profile.w2MonthlyGross)}/mo</Money>
            </View>
            <Text style={styles.caption}>
              since {monthName(profile.w2StartMonth)} · {money(tax.w2AnnualGross)} this year
            </Text>
          </Card>
        ) : null}

        {profile.has1099 ? (
          <Card style={styles.rowCard}>
            <View style={styles.rowTop}>
              <Text style={styles.rowTitle}>1099 income</Text>
              <Money style={styles.rowAmt}>{money(profile.income1099MonthlyOngoing)}/mo</Money>
            </View>
            <Text style={styles.caption}>
              {money(profile.income1099YTD)} so far · {money(tax.annual1099Net)} projected
            </Text>
          </Card>
        ) : null}

        {/* ---------- Taxes ---------- */}
        <SectionHead title={`Taxes · ${TAX_YEAR}`} action="Adjust" onAction={() => setEditing(true)} />

        <Card style={styles.heroCard}>
          <Text style={styles.cardLabel}>Set aside for taxes</Text>
          <Money style={styles.hero}>{money(tax.annualTax)}</Money>
          <Text style={styles.caption}>
            {tax.overridden
              ? 'manual override'
              : taxYear && taxYear.balance < 0
                ? 'nothing to reserve — you’re over-withheld'
                : 'what’s left after payroll withholding'}
          </Text>

          {/* The by-type breakdown lives in the reconciliation card below; only
              show what makes up THIS number, which is the shortfall after
              withholding rather than the whole 1099 bill. */}
          {!tax.overridden && taxYear ? (
            <View style={styles.breakdown}>
              <BreakRow color={colors.bad} label="Self-employment tax" value={taxYear.selfEmployed.seTax} />
              <BreakRow color={colors.indigo} label="Income tax owed" value={taxYear.combined.federalOwed + taxYear.combined.stateOwed} />
              <BreakRow color={colors.good} label="Already withheld" value={-taxYear.combined.totalWithheld} />
            </View>
          ) : null}

          {/* progress toward the prorated target */}
          <View style={styles.progressBox}>
            <AnimatedBar pct={barPct} color={onTrack ? colors.good : colors.bad} />
            <View style={styles.progressLabels}>
              <Money style={styles.progressLeft}>{money(tax.setAside)} set aside</Money>
              <Money style={styles.progressRight}>{money(tax.targetToDate)} due by now</Money>
            </View>
            <Text style={[styles.status, { color: onTrack ? colors.good : colors.bad }]}>
              {onTrack ? `On track (+${money(tax.gap)})` : `Behind by ${money(-tax.gap)}`}
            </Text>
          </View>

          {/* cadence */}
          <View style={styles.cadenceBox}>
            <Text style={styles.cadence}>
              {profile.payCadence === 'quarterly' && tax.nextQuarterly
                ? `Next estimated payment · ${tax.nextQuarterly.label} · ${shortDate(tax.nextQuarterly.due)}`
                : `Paying at filing — reserve grows toward ${money(tax.annualTax)}`}
            </Text>
          </View>
        </Card>

        {taxYear ? (
          <Card style={styles.calc}>
            <Text style={styles.calcLabel}>{`TAX YEAR ${TAX_YEAR} · WHERE YOU STAND`}</Text>

            <Text style={styles.taxGroup}>W2 WAGES</Text>
            <TaxRow label={`Gross (${profile.hasW2 ? 13 - profile.w2StartMonth : 0} months)`} value={taxYear.w2.gross} />
            <TaxRow label="Federal withheld" value={-taxYear.w2.federalWithheld} good />
            {taxYear.w2.stateWithheld > 0 ? <TaxRow label="State withheld" value={-taxYear.w2.stateWithheld} good /> : null}
            <TaxRow label="FICA withheld (exact, not reconciled)" value={-taxYear.w2.ficaWithheld} muted />

            <Text style={styles.taxGroup}>SELF-EMPLOYED</Text>
            <TaxRow label="1099 net income" value={taxYear.selfEmployed.net} />
            <TaxRow label="Self-employment tax" value={taxYear.selfEmployed.seTax} />

            <Text style={styles.taxGroup}>TOTAL FOR THE YEAR</Text>
            <TaxRow label="Federal income tax (both)" value={taxYear.combined.federalOwed} />
            {taxYear.combined.stateOwed > 0 ? <TaxRow label="State tax (both)" value={taxYear.combined.stateOwed} /> : null}
            <TaxRow label="Self-employment tax" value={taxYear.selfEmployed.seTax} />
            <View style={[styles.lrow, styles.lrowNet]}>
              <Text style={styles.netLabel}>Owed</Text>
              <Money style={styles.netValue}>{money(taxYear.combined.totalOwed)}</Money>
            </View>
            <View style={styles.lrow}>
              <Text style={styles.lrowLabel}>Already withheld</Text>
              <Money style={[styles.lrowValue, { color: colors.good }]}>−{money(taxYear.combined.totalWithheld)}</Money>
            </View>
            <View style={[styles.lrow, styles.lrowTotal]}>
              <Text style={styles.totalLabel}>{taxYear.balance >= 0 ? 'Still to pay' : 'Expected refund'}</Text>
              <Money style={[styles.totalValue, { color: taxYear.balance >= 0 ? colors.bad : colors.good }]}>
                {money(Math.abs(taxYear.balance))}
              </Money>
            </View>
            <Text style={styles.caption}>
              {`Payroll withholds as if you earn ${money(profile.w2MonthlyGross * 12)}/yr, but you'll earn ${money(taxYear.w2.gross)} in wages this year — so some of the ${money(taxYear.w2.federalWithheld)} withheld already covers your 1099 bill.`}
            </Text>
          </Card>
        ) : null}

        <Text style={styles.disclaimer}>Estimates for tax year {TAX_YEAR}. Not tax advice.</Text>
      </ScrollView>

      <AdjustSheet
        visible={editing}
        profile={profile}
        onClose={() => setEditing(false)}
        onSave={async (patch) => {
          await updateProfile(patch);
          setEditing(false);
          toast('Updated');
        }}
        onStartOver={async () => {
          const ok = await confirm({
            title: 'Start over?',
            message: 'You\'ll go back through setup. Finishing it replaces your current data (accounts, envelopes, bills, goals).',
            confirmLabel: 'Start over',
            destructive: true,
          });
          if (ok) {
            setEditing(false);
            await restartOnboarding();
          }
        }}
      />
    </>
  );
}

/**
 * A ledger line that opens to show what it's made of. Collapsed it reads exactly
 * like a plain row plus an item count, so the column still scans as a column.
 */
function ExpandRow({
  label, amount, count, open, onToggle, asideLabel, emphasize, children,
}: {
  label: string;
  amount: number;
  count: number;
  open: boolean;
  onToggle: () => void;
  asideLabel: string;
  emphasize?: boolean;
  children: React.ReactNode;
}) {
  return (
    <>
      <Pressable onPress={onToggle} style={({ pressed }) => pressed && styles.pressedDim}>
        <View style={styles.lrow}>
          <View style={styles.lrowLeft}>
            <Text style={[styles.lrowLabel, emphasize && styles.lrowLabelWarn]} numberOfLines={1}>{label}</Text>
            <Text style={styles.rowCaret}>{open ? '▾' : `▸ ${count}`}</Text>
          </View>
          <Money style={[styles.lrowValue, { color: colors.bad }]}>−{money(amount)}</Money>
        </View>
      </Pressable>
      {open ? (
        <View style={styles.asideBox}>
          <Text style={styles.asideLabel}>{asideLabel}</Text>
          {children}
        </View>
      ) : null}
    </>
  );
}

/** One line of the tax reconciliation. Negative = money already paid in. */
function TaxRow({ label, value, good, muted }: { label: string; value: number; good?: boolean; muted?: boolean }) {
  const negative = value < 0;
  return (
    <View style={styles.lrow}>
      <Text style={[styles.lrowLabel, muted && { color: colors.faint }]} numberOfLines={1}>{label}</Text>
      <Money style={[styles.lrowValue, { color: muted ? colors.faint : good ? colors.good : colors.ink }]}>
        {negative ? '−' : ''}{money(Math.abs(value))}
      </Money>
    </View>
  );
}

/** Swatch + label + right-aligned money, used in the tax breakdown. */
function BreakRow({ color, label, value }: { color: string; label: string; value: number }) {
  return (
    <View style={styles.breakRow}>
      <View style={styles.breakLeft}>
        <Swatch color={color} />
        <Text style={styles.breakLabel}>{label}</Text>
      </View>
      <Money style={[styles.breakValue, { color: value < 0 ? colors.good : colors.ink }]}>
        {value < 0 ? '−' : ''}{money(Math.abs(value))}
      </Money>
    </View>
  );
}

/** HBar that animates its fill on mount / when pct changes. Bar caps at 100%. */
function AnimatedBar({ pct, color }: { pct: number; color: string }) {
  const capped = Math.min(Math.max(pct, 0), 100);
  const anim = useRef(new Animated.Value(0)).current;
  const [display, setDisplay] = useState(0);

  useEffect(() => {
    const id = anim.addListener(({ value }) => setDisplay(value));
    Animated.timing(anim, {
      toValue: capped,
      duration: 620,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    }).start();
    return () => anim.removeListener(id);
  }, [capped, anim]);

  return <HBar pct={display} color={color} track={colors.line} height={10} />;
}

// ---------- Adjust sheet ----------

interface Draft {
  filing: Filing;
  stateCode: string;
  stateRatePct: number;
  w2Monthly: string;
  w2StartMonth: number;
  ytd: string;
  ongoing: string;
  setAside: string;
  cadence: Profile['payCadence'];
  override: string;
}

function fromProfile(p: Profile): Draft {
  return {
    filing: p.filingStatus,
    stateCode: p.state,
    stateRatePct: p.stateRatePct,
    w2Monthly: String(p.w2MonthlyGross),
    w2StartMonth: p.w2StartMonth,
    ytd: String(p.income1099YTD),
    ongoing: String(p.income1099MonthlyOngoing),
    setAside: String(p.taxSetAside),
    cadence: p.payCadence,
    override: p.taxOverride != null ? String(p.taxOverride) : '',
  };
}

function AdjustSheet({
  visible, profile, onClose, onSave, onStartOver,
}: {
  visible: boolean;
  profile: Profile;
  onClose: () => void;
  onSave: (patch: Partial<Profile>) => void;
  onStartOver: () => void;
}) {
  const [d, setD] = useState<Draft>(() => fromProfile(profile));
  const [pickingState, setPickingState] = useState(false);

  // Re-seed the draft each time the sheet opens so edits start from live values.
  useEffect(() => {
    if (visible) setD(fromProfile(profile));
  }, [visible, profile]);

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((prev) => ({ ...prev, [k]: v }));

  const monthChips = useMemo(() => MONTHS_SHORT.map((m, i) => ({ label: m, month: i + 1 })), []);

  const save = () => {
    const overrideTrimmed = d.override.replace(/[^0-9.]/g, '');
    const patch: Partial<Profile> = {
      filingStatus: d.filing,
      state: d.stateCode,
      stateRatePct: d.stateRatePct,
      payCadence: d.cadence,
      taxSetAside: num(d.setAside, 0),
      taxOverride: overrideTrimmed.length > 0 ? num(d.override, 0) : null,
    };
    if (profile.hasW2) {
      patch.w2MonthlyGross = num(d.w2Monthly, profile.w2MonthlyGross);
      patch.w2StartMonth = d.w2StartMonth;
    }
    if (profile.has1099) {
      patch.income1099YTD = num(d.ytd, 0);
      patch.income1099MonthlyOngoing = num(d.ongoing, 0);
    }
    onSave(patch);
  };

  return (
    <BottomSheet visible={visible} onClose={onClose} title="Adjust income & taxes">
      <Text style={styles.sheetLabel}>Filing status</Text>
      <View style={styles.chipRow}>
        {FILINGS.map((f) => (
          <Chip key={f} label={FILING_SHORT[f]} selected={d.filing === f} onPress={() => set('filing', f)} />
        ))}
      </View>
      <Text style={styles.chipHint}>{FILING_LABEL[d.filing]}</Text>

      <Text style={styles.sheetLabel}>State</Text>
      <Pressable
        style={({ pressed }) => [styles.stateBtn, pressed && styles.pressedDim]}
        onPress={() => setPickingState(true)}
      >
        {stateByCode(d.stateCode) ? (
          <>
            <Text style={styles.stateName}>{stateByCode(d.stateCode)!.name}</Text>
            <Text style={styles.stateRateTx}>{stateRateLabel(stateByCode(d.stateCode)!)}</Text>
          </>
        ) : (
          <Text style={styles.statePlaceholder}>Select your state…</Text>
        )}
      </Pressable>
      <StatePicker
        visible={pickingState}
        onClose={() => setPickingState(false)}
        onSelect={(s) => { set('stateCode', s.code); set('stateRatePct', s.rate); }}
        selectedCode={d.stateCode}
      />

      {profile.hasW2 ? (
        <>
          <Field
            label="W2 monthly gross"
            value={d.w2Monthly}
            onChangeText={(t) => set('w2Monthly', t)}
            keyboardType="decimal-pad"
            money
            placeholder="0"
          />
          <Text style={styles.sheetLabel}>W2 start month</Text>
          <View style={styles.chipRow}>
            {monthChips.map((m) => (
              <Chip
                key={m.month}
                label={m.label}
                selected={d.w2StartMonth === m.month}
                onPress={() => set('w2StartMonth', m.month)}
              />
            ))}
          </View>
        </>
      ) : null}

      {profile.has1099 ? (
        <>
          <Field
            label="1099 income year-to-date"
            value={d.ytd}
            onChangeText={(t) => set('ytd', t)}
            keyboardType="decimal-pad"
            money
            placeholder="0"
          />
          <Field
            label="1099 ongoing (per month)"
            value={d.ongoing}
            onChangeText={(t) => set('ongoing', t)}
            keyboardType="decimal-pad"
            money
            placeholder="0"
          />
        </>
      ) : null}

      <Field
        label="Amount set aside for taxes"
        value={d.setAside}
        onChangeText={(t) => set('setAside', t)}
        keyboardType="decimal-pad"
        money
        placeholder="0"
      />

      <Text style={styles.sheetLabel}>Payment cadence</Text>
      <View style={styles.chipRow}>
        <Chip label="Quarterly" selected={d.cadence === 'quarterly'} onPress={() => set('cadence', 'quarterly')} />
        <Chip label="At filing" selected={d.cadence === 'at_filing'} onPress={() => set('cadence', 'at_filing')} />
      </View>

      <Field
        label="Tax override (optional)"
        value={d.override}
        onChangeText={(t) => set('override', t)}
        keyboardType="decimal-pad"
        money
        placeholder="Use estimate"
      />
      <Text style={styles.chipHint}>Leave blank to use the automatic estimate.</Text>

      <PrimaryButton label="Save" onPress={save} />
      <DangerButton label="Start over (redo setup)" onPress={onStartOver} />
    </BottomSheet>
  );
}

// ---------- styles ----------

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.ground },
  content: { paddingHorizontal: 16, paddingBottom: 24 },

  emptyRoot: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, backgroundColor: colors.ground },
  emptyText: { fontSize: 15, color: colors.inkSoft, fontWeight: '600', textAlign: 'center' },

  cardLabel: {
    fontSize: 11, fontWeight: '600', letterSpacing: 0.4, textTransform: 'uppercase', color: colors.greige,
  },
  caption: { fontSize: 12, color: colors.inkSoft, fontWeight: '500', marginTop: 4 },

  heroCard: { paddingHorizontal: 17, paddingTop: 16, paddingBottom: 18 },
  hero: { fontSize: 38, fontFamily: fonts.serif, letterSpacing: -1.2, color: colors.ink, marginTop: 8 },

  // paycheck breakdown ledger
  calc: { paddingVertical: 15, paddingHorizontal: 16 },
  calcLabel: { fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1.3, color: colors.inkSoft, marginBottom: 10 },
  lrow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8.5, gap: 12 },
  lrowLabel: { fontSize: 14.5, fontWeight: '500', color: colors.inkMid, flexShrink: 1 },
  lrowLabelWarn: { color: colors.bad, fontWeight: '700' },
  lrowLeft: { flexDirection: 'row', alignItems: 'center', gap: 7, flexShrink: 1 },
  rowCaret: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.faint, letterSpacing: 0.5 },
  lrowValue: { fontSize: 15, fontFamily: fonts.serif, letterSpacing: -0.2, color: colors.ink, fontVariant: ['tabular-nums'] },
  lrowNet: { borderTopWidth: 1, borderTopColor: colors.lineSoft, marginTop: 6, paddingTop: 12 },
  netLabel: { fontSize: 14.5, fontWeight: '700', color: colors.inkMid },
  netValue: { fontSize: 16, fontFamily: fonts.serif, letterSpacing: -0.3, fontVariant: ['tabular-nums'] },
  lrowTotal: { borderTopWidth: 1, borderTopColor: colors.line, marginTop: 4, paddingTop: 12 },
  totalLabel: { fontSize: 16, fontFamily: fonts.serif, color: colors.ink },
  totalValue: { fontSize: 20, fontFamily: fonts.serif, color: colors.ink },

  rowCard: { paddingHorizontal: 17, paddingVertical: 14, marginTop: 11 },
  rowTop: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  rowTitle: { fontSize: 15, fontWeight: '700', color: colors.ink, letterSpacing: -0.2 },
  rowAmt: { fontSize: 16, fontWeight: '800', color: colors.teal, letterSpacing: -0.3 },

  // tax breakdown rows
  breakdown: { marginTop: 14, borderTopWidth: 1, borderTopColor: colors.line, paddingTop: 6 },
  breakRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8 },
  breakLeft: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  breakLabel: { fontSize: 13.5, fontWeight: '500', color: colors.inkMid },
  breakValue: { fontSize: 13.5, fontWeight: '700', letterSpacing: -0.2, color: colors.ink },

  // progress
  progressBox: { marginTop: 16 },
  progressLabels: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 9 },
  progressLeft: { fontSize: 12.5, fontWeight: '700', color: colors.ink },
  progressRight: { fontSize: 12.5, fontWeight: '600', color: colors.inkSoft },
  status: { fontSize: 13, fontWeight: '800', marginTop: 8, letterSpacing: -0.2 },

  cadenceBox: {
    marginTop: 16, backgroundColor: colors.mintBg, borderRadius: 12, paddingVertical: 11, paddingHorizontal: 13,
  },
  cadence: { fontSize: 12.5, fontWeight: '600', color: colors.green },

  taxGroup: { fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1.2, color: colors.faint, marginTop: 14, marginBottom: 2 },
  asideBox: { marginTop: 8, marginBottom: 2, paddingVertical: 9, paddingHorizontal: 11, backgroundColor: colors.ground, borderRadius: 10 },
  asideLabel: { fontSize: 9, fontFamily: fonts.mono, letterSpacing: 1, color: colors.faint, marginBottom: 5 },
  asideRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 3 },
  asideName: { fontSize: 12.5, fontWeight: '600', color: colors.inkMid, flexShrink: 1 },
  asideAmt: { fontSize: 12.5, fontFamily: fonts.serif, color: colors.good, fontVariant: ['tabular-nums'] },
  asideCost: { fontSize: 12.5, fontFamily: fonts.serif, color: colors.inkMid, fontVariant: ['tabular-nums'] },
  asideDay: { fontSize: 11, fontWeight: '500', color: colors.faint },
  asideRule: { borderTopWidth: 1, borderTopColor: colors.lineSoft, marginTop: 4, paddingTop: 6 },
  asideCredit: { fontSize: 12.5, fontFamily: fonts.serif, color: colors.good, fontVariant: ['tabular-nums'] },
  asideNetName: { fontSize: 12.5, fontWeight: '700', color: colors.inkMid },
  asideNetAmt: { fontSize: 12.5, fontFamily: fonts.serif, color: colors.bad, fontVariant: ['tabular-nums'] },
  disclaimer: { fontSize: 11, color: colors.faint, fontWeight: '500', marginTop: 14, marginHorizontal: 2 },

  // sheet
  pressedDim: { opacity: 0.7 },
  stateBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    borderWidth: 1.5, borderColor: '#E4E7EB', borderRadius: 14,
    paddingHorizontal: 15, paddingVertical: 14, marginTop: 8,
  },
  stateName: { fontSize: 15, fontWeight: '700', color: colors.ink },
  stateRateTx: { fontSize: 12.5, fontWeight: '600', color: colors.inkSoft, fontVariant: ['tabular-nums'] },
  statePlaceholder: { fontSize: 15, fontWeight: '600', color: colors.faint },
  sheetLabel: {
    fontSize: 11, fontWeight: '600', letterSpacing: 0.3, textTransform: 'uppercase',
    color: colors.greige, marginTop: 16, marginBottom: 8,
  },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chipHint: { fontSize: 12, color: colors.inkSoft, fontWeight: '500', marginTop: 8 },
});
