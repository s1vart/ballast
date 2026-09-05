import React, { useCallback, useMemo, useState } from 'react';
import { ScrollView, View, Text, StyleSheet, Pressable, ActivityIndicator } from 'react-native';
import Svg, { Rect, Path } from 'react-native-svg';
import { SvgXml } from 'react-native-svg';
import * as Updates from 'expo-updates';
import { colors, fonts, radius, money } from '../theme';
import { Card, Money, SectionHead } from '../components/ui';
import { brandLogoFor } from '../components/brandLogos';
import { useFeedback } from '../components/Feedback';
import { AccountEditor } from '../components/AccountEditor';
import { AccountDetail } from '../components/AccountDetail';
import { ManageAccountsSheet } from '../components/ManageAccountsSheet';
import { useData } from '../data/DataContext';
import type { SyncError, ItemStatus } from '../api';
import { Account, isCash, isLiability, isInvestment, isRetirement, displayName } from '../types';

// ---------- inline icons (ported from the prototype SVGs) ----------

function CardGlyph({ color }: { color: string }) {
  return (
    <Svg width={18} height={18} viewBox="0 0 14 14" fill="none">
      <Rect x={1.5} y={3} width={11} height={8} rx={1.5} stroke={color} strokeWidth={1.4} />
      <Path d="M1.5 5.5h11" stroke={color} strokeWidth={1.4} />
    </Svg>
  );
}

function ShieldGlyph({ color }: { color: string }) {
  return (
    <Svg width={18} height={18} viewBox="0 0 14 14" fill="none">
      <Path
        d="M7 1.5l5 2.3v3.4c0 3-2.1 4.8-5 5.3-2.9-.5-5-2.3-5-5.3V3.8L7 1.5z"
        stroke={color}
        strokeWidth={1.4}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

function PlusSquareGlyph({ color }: { color: string }) {
  return (
    <Svg width={18} height={18} viewBox="0 0 24 24" fill="none">
      <Rect x={4} y={4} width={16} height={16} rx={4} stroke={color} strokeWidth={1.6} />
      <Path d="M12 8v8M8 12h8" stroke={color} strokeWidth={1.6} strokeLinecap="round" />
    </Svg>
  );
}

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Which JavaScript is actually running: the build installed on the phone, or
 *  an over-the-air update that outranked it. For seven weeks a July OTA bundle
 *  kept winning over every newer install, and each fix looked "reverted" with
 *  nothing on screen to say why. One line that names the live code settles it. */
function runningBuild(): string {
  if (__DEV__) return 'DEV BUILD';
  const at = Updates.createdAt;
  const when = at ? `${MONTH[at.getMonth()]} ${at.getDate()}, ${at.getFullYear()}` : 'date unknown';
  return `${Updates.isEmbeddedLaunch ? 'Build' : 'OTA update'} · ${when}`.toUpperCase();
}

/** Hours since an ISO timestamp, or null when never. */
function hoursSince(iso: string | null): number | null {
  if (!iso) return null;
  return (Date.now() - Date.parse(iso)) / 3_600_000;
}

const freshness = (h: number | null): string =>
  h === null ? 'never updated'
    : h < 1 ? 'updated just now'
    : h < 24 ? `updated ${Math.round(h)}h ago`
    : `updated ${Math.round(h / 24)}d ago`;

/**
 * Banks that are error-free but have stopped refreshing.
 *
 * This is the failure the error banner cannot catch: accountsGet keeps serving
 * cached balances, so a bank whose background refresh is failing looks perfectly
 * healthy while its numbers quietly age. 18h is past a normal refresh cycle
 * without being twitchy about an overnight gap.
 */
const STALE_HOURS = 18;

function StaleNotice({ statuses, errors }: { statuses: ItemStatus[]; errors: SyncError[] }) {
  const broken = new Set(errors.map((e) => e.item_id));
  const stale = statuses
    .filter((s) => !broken.has(s.item_id))
    .map((s) => ({ ...s, h: hoursSince(s.lastUpdate) }))
    .filter((s) => s.h === null || s.h >= STALE_HOURS)
    .sort((a, b) => (b.h ?? 1e9) - (a.h ?? 1e9));
  if (stale.length === 0) return null;

  return (
    <View style={styles.staleBox}>
      <Text style={styles.staleTitle}>
        {stale.length === 1 ? 'One bank has stopped refreshing' : `${stale.length} banks have stopped refreshing`}
      </Text>
      {stale.map((s) => (
        <Text key={s.item_id} style={styles.staleLine}>
          {`${s.institution ?? 'A linked bank'} — ${freshness(s.h)}`}
        </Text>
      ))}
      <Text style={styles.staleNote}>
        No error reported, so nothing needs reconnecting. The bank isn’t answering Plaid’s
        background refresh; these balances are the last ones it sent.
      </Text>
    </View>
  );
}

// ---------- sync failure banner ----------

/** Plain-English cause per Plaid error code, phrased as what the user must do. */
function relinkReason(code: string): string {
  switch (code) {
    case 'ITEM_LOGIN_REQUIRED':
    case 'PENDING_EXPIRATION':
    case 'PENDING_DISCONNECT':
      return 'needs you to sign in again';
    case 'NO_ACCOUNTS':
    case 'ACCESS_NOT_GRANTED':
      return 'isn’t sharing any accounts — reconnect and tick the accounts you want';
    case 'ITEM_NOT_FOUND':
    case 'INVALID_ACCESS_TOKEN':
      return 'connection was removed';
    case 'INSTITUTION_NO_LONGER_SUPPORTED':
      return 'is no longer supported by Plaid';
    default:
      return 'stopped syncing';
  }
}

/**
 * Stale balances used to be indistinguishable from correct ones — a broken bank
 * failed silently and the app kept showing whatever it last saw. This says so.
 */
function SyncBanner({
  errors, serverUnreachable, onRepair, repairingItem,
}: {
  errors: SyncError[];
  serverUnreachable: boolean;
  onRepair: (e: SyncError) => void;
  repairingItem: string | null;
}) {
  const relink = errors.filter((e) => e.needsRelink);
  // Failures inside the app itself (an outdated server, a categorizer pass that
  // threw) carry their own explanation and do NOT clear on their own — the
  // bank-flavoured "couldn't refresh just now" line would hide exactly what
  // they exist to say.
  const isInternal = (e: SyncError) => e.item_id === 'server' || e.item_id === 'categorize';
  const internal = errors.filter((e) => !e.needsRelink && isInternal(e));
  const transient = errors.filter((e) => !e.needsRelink && !isInternal(e));

  if (relink.length === 0 && transient.length === 0 && internal.length === 0 && !serverUnreachable) return null;

  return (
    <View style={styles.bannerWrap}>
      {relink.length > 0 ? (
        <View style={styles.bannerBad}>
          <Text style={styles.bannerTitle}>
            {relink.length === 1 ? '1 bank needs reconnecting' : `${relink.length} banks need reconnecting`}
          </Text>
          <Text style={styles.bannerNote}>Balances below are the last ones we could read.</Text>
          {/* One button per bank: each repairs its own item in place, so your
              categorizations survive. A blanket "Connect a bank" would create a
              second item and wipe them. */}
          {relink.map((e) => (
            <View key={e.item_id} style={styles.bannerItem}>
              <Text style={styles.bannerLine}>
                {`${e.institution ?? 'A linked bank'} ${relinkReason(e.code)}.`}
              </Text>
              <Pressable
                onPress={() => onRepair(e)}
                disabled={repairingItem !== null}
                style={({ pressed }) => [styles.bannerBtn, pressed && styles.bannerBtnPressed, repairingItem !== null && styles.bannerBtnBusy]}
              >
                {repairingItem === e.item_id
                  ? <ActivityIndicator size="small" color="#fff" />
                  : <Text style={styles.bannerBtnText}>{`Reconnect ${e.institution ?? 'bank'}`}</Text>}
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}

      {transient.length > 0 ? (
        <Text style={styles.bannerSoft}>
          {`${transient.map((e) => e.institution ?? 'A bank').join(', ')} couldn’t refresh just now — it should clear on its own.`}
        </Text>
      ) : null}

      {internal.map((e) => (
        <Text key={e.item_id} style={styles.bannerSoft}>
          {`${e.institution ?? 'Ballast'}: ${e.message}`}
        </Text>
      ))}

      {serverUnreachable ? (
        <Text style={styles.bannerSoft}>Can’t reach the server — showing the last synced balances.</Text>
      ) : null}
    </View>
  );
}

// ---------- helpers ----------

type AcctKind = 'checking' | 'savings' | 'other';

function acctKind(a: Account): AcctKind {
  const hint = `${a.subtype ?? ''} ${a.type ?? ''} ${a.name}`.toLowerCase();
  if (hint.includes('checking')) return 'checking';
  if (hint.includes('saving')) return 'savings';
  return 'other';
}

function capitalize(s: string): string {
  return s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** Real institution mark (monochrome ink) in a standard tile; falls back to the
 *  generic account glyph when we don't have the bank's logo. */
function BankLogo({ institution, kind }: { institution: string | null | undefined; kind: AcctKind }) {
  const xml = brandLogoFor(institution);
  if (!xml) return <AccountIcon kind={kind} />;
  return (
    <View style={styles.logoTile}>
      <SvgXml xml={xml} width="100%" height="100%" />
    </View>
  );
}

function AccountIcon({ kind }: { kind: AcctKind }) {
  if (kind === 'checking') {
    return (
      <View style={[styles.acctIcon, { backgroundColor: colors.blueBg }]}>
        <CardGlyph color={colors.blue} />
      </View>
    );
  }
  if (kind === 'savings') {
    return (
      <View style={[styles.acctIcon, { backgroundColor: colors.greenBg }]}>
        <ShieldGlyph color={colors.green} />
      </View>
    );
  }
  return (
    <View style={[styles.acctIcon, { backgroundColor: colors.lineSoft }]}>
      <CardGlyph color={colors.greige} />
    </View>
  );
}

// ---------- screen ----------

export function AccountsScreen() {
  const {
    accounts, totalCash, cardDebt, netWorth,
    syncBank, linkBank, pendingByAccount, investmentsTotal,
    syncErrors, serverUnreachable, repairItem, itemStatuses,
  } = useData();
  const { toast } = useFeedback();
  const [linking, setLinking] = useState(false);
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const [detailAccount, setDetailAccount] = useState<Account | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [repairingItem, setRepairingItem] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState<{ cash: boolean; cards: boolean; invest: boolean }>({ cash: false, cards: false, invest: false });

  const cashAccounts = useMemo(() => accounts.filter(isCash), [accounts]);
  const cardAccounts = useMemo(() => accounts.filter(isLiability), [accounts]);
  const investmentAccounts = useMemo(() => accounts.filter(isInvestment), [accounts]);

  const [syncing, setSyncing] = useState(false);

  /** Render a section's account rows: visible first, hidden collapsed behind a
   *  "See all" toggle. Long-press any row opens the reorder/hide sheet. */
  const renderRows = (
    items: Account[],
    sectionKey: 'cash' | 'cards' | 'invest',
    onPress: (a: Account) => void,
    caption: (a: Account) => string,
    right: (a: Account) => React.ReactNode,
    emptyHint?: string,
  ) => {
    const vis = items.filter((a) => a.hidden !== 1);
    const hid = items.filter((a) => a.hidden === 1);
    const rows = showHidden[sectionKey] ? [...vis, ...hid] : vis;
    return (
      <Card style={styles.acctCard}>
        {rows.map((a, i) => {
          const isHidden = a.hidden === 1;
          return (
            <Pressable
              key={a.id}
              onPress={() => onPress(a)}
              onLongPress={() => setManageOpen(true)}
              delayLongPress={300}
              style={({ pressed }) => [styles.acctRow, i === rows.length - 1 && styles.acctRowLast, pressed && styles.acctRowPressed, isHidden && styles.acctRowHidden]}
            >
              <BankLogo institution={a.institution} kind={acctKind(a)} />
              <View style={styles.acctMain}>
                <Text style={styles.acctName} numberOfLines={1}>{displayName(a)}{a.mask ? ` ••${a.mask}` : ''}</Text>
                <Text style={styles.acctCaption} numberOfLines={1}>{isHidden ? 'HIDDEN' : caption(a)}</Text>
              </View>
              <View style={styles.acctRight}>{right(a)}</View>
            </Pressable>
          );
        })}
        {emptyHint && rows.length === 0 ? <Text style={styles.emptyHint}>{emptyHint}</Text> : null}
        {hid.length > 0 ? (
          <Pressable onPress={() => setShowHidden((s) => ({ ...s, [sectionKey]: !s[sectionKey] }))} style={styles.seeAll}>
            <Text style={styles.seeAllTx}>{showHidden[sectionKey] ? 'SHOW LESS' : `SEE ALL · ${hid.length} HIDDEN`}</Text>
          </Pressable>
        ) : null}
      </Card>
    );
  };

  const handleSync = useCallback(async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await syncBank();
    } catch {
      // Server may be offline — silently stop.
    } finally {
      setSyncing(false);
    }
  }, [syncing, syncBank]);


  /** NO_ACCOUNTS / ACCESS_NOT_GRANTED mean the connection is live but shares no
   *  accounts — those need the bank's account-picker reopened, not just a re-auth. */
  const handleRepair = useCallback(async (e: SyncError) => {
    if (repairingItem) return;
    setRepairingItem(e.item_id);
    try {
      await repairItem(e.item_id, e.code === 'NO_ACCOUNTS' || e.code === 'ACCESS_NOT_GRANTED');
      toast(`${e.institution ?? 'Bank'} reconnected`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      if (msg !== 'cancelled') toast('Reconnect failed — try again in a moment');
    } finally {
      setRepairingItem(null);
    }
  }, [repairingItem, repairItem, toast]);

  const handleLink = useCallback(async () => {
    if (linking) return;
    setLinking(true);
    try {
      const { institution, count } = await linkBank();
      toast(`Linked ${institution ?? 'your bank'} — ${count} account${count === 1 ? '' : 's'} synced`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '';
      if (msg !== 'cancelled') toast('Could not connect — is the server running?');
    } finally {
      setLinking(false);
    }
  }, [linking, linkBank, toast]);


  return (
    <ScrollView
      style={styles.root}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <StaleNotice statuses={itemStatuses} errors={syncErrors} />

      <SyncBanner
        errors={syncErrors}
        serverUnreachable={serverUnreachable}
        onRepair={handleRepair}
        repairingItem={repairingItem}
      />

      {/* Cash */}
      <View style={styles.firstHead}>
        <SectionHead title="Cash" action={syncing ? undefined : 'Sync'} onAction={handleSync} />
        {syncing ? <ActivityIndicator size="small" color={colors.teal} style={styles.syncSpinner} /> : null}
      </View>
      <Text style={styles.sectionTotal}>
        <Money style={styles.sectionTotalBold}>{money(totalCash)}</Money>
        {`  across ${cashAccounts.length} account${cashAccounts.length === 1 ? '' : 's'}`}
      </Text>

      {renderRows(
        cashAccounts, 'cash',
        (a) => setEditingAccount(a),
        (a) => `${a.institution ?? 'Manual'} · ${capitalize(a.subtype ?? a.type ?? 'cash')}`,
        (a) => (
          <>
            <Money style={styles.acctBalance}>{money(a.balance)}</Money>
            <View style={[styles.badge, a.source === 'plaid' ? styles.badgeSynced : styles.badgeManual]}>
              <Text style={[styles.badgeText, a.source === 'plaid' ? styles.badgeTextSynced : styles.badgeTextManual]}>
                {a.source === 'plaid' ? 'Synced' : 'Manual'}
              </Text>
            </View>
          </>
        ),
        'No cash accounts yet — connect a bank below to pull real balances.',
      )}

      {/* Distinct Connect-a-bank CTA (manual add removed — Plaid link is the way in) */}
      <Pressable
        onPress={handleLink}
        disabled={linking}
        style={({ pressed }) => [styles.connectBtn, pressed && styles.connectBtnPressed, linking && styles.connectBtnBusy]}
      >
        {linking ? (
          <ActivityIndicator size="small" color="#fff" />
        ) : (
          <>
            <PlusSquareGlyph color="#fff" />
            <Text style={styles.connectText}>Connect a bank</Text>
          </>
        )}
      </Pressable>

      {/* Cards (debt — shown separately from cash) */}
      {cardAccounts.length > 0 ? (
        <>
          <SectionHead title="Cards" />
          <Text style={styles.sectionTotal}>
            <Money style={[styles.sectionTotalBold, { color: colors.bad }]}>{money(cardDebt)}</Money>
            {`  owed across ${cardAccounts.length} card${cardAccounts.length === 1 ? '' : 's'}`}
          </Text>
          {renderRows(
            cardAccounts, 'cards',
            (a) => setDetailAccount(a),
            (a) => {
              const pend = pendingByAccount[a.id] ?? 0;
              return pend !== 0 ? `INCL. ${money(pend)} PENDING` : `${(a.institution ?? 'Card').toUpperCase()} · CREDIT`;
            },
            (a) => {
              const owed = (a.balance ?? 0) + (pendingByAccount[a.id] ?? 0);
              return <Money style={[styles.acctBalance, { color: colors.bad }]}>−{money(owed).slice(1)}</Money>;
            },
          )}
        </>
      ) : null}

      {/* Investments (asset, not cash) */}
      {investmentAccounts.length > 0 ? (
        <>
          <SectionHead title="Investments" />
          <Text style={styles.sectionTotal}>
            <Money style={styles.sectionTotalBold}>{money(investmentsTotal)}</Money>
            {`  across ${investmentAccounts.length} account${investmentAccounts.length === 1 ? '' : 's'}`}
          </Text>
          {renderRows(
            investmentAccounts, 'invest',
            (a) => setEditingAccount(a),
            (a) => `${a.institution ?? 'Investments'} · ${capitalize(a.subtype ?? a.type ?? 'brokerage')}`,
            (a) => {
              const retire = isRetirement(a);
              return (
                <>
                  <Money style={styles.acctBalance}>{money(a.balance)}</Money>
                  <View style={[styles.badge, retire ? styles.badgeRetire : styles.badgeBroker]}>
                    <Text style={[styles.badgeText, retire ? styles.badgeTextRetire : styles.badgeTextBroker]}>
                      {retire ? 'Retirement' : 'Brokerage'}
                    </Text>
                  </View>
                </>
              );
            },
          )}
        </>
      ) : null}

      {/* Net worth line */}
      {(cardAccounts.length > 0 || investmentAccounts.length > 0) ? (
        <View style={styles.netRow}>
          <Text style={styles.netLabel}>Net worth</Text>
          <Money style={[styles.netValue, { color: netWorth >= 0 ? colors.ink : colors.bad }]}>{money(netWorth)}</Money>
        </View>
      ) : null}

      {/* The code that is live on this phone — see runningBuild(). */}
      <Text style={styles.build}>{runningBuild()}</Text>

      <AccountEditor
        visible={editingAccount !== null}
        account={editingAccount}
        onClose={() => setEditingAccount(null)}
      />

      {/* Card drill-down: current charges; "Edit" hands off to the editor */}
      <AccountDetail
        account={detailAccount}
        onClose={() => setDetailAccount(null)}
        onEdit={(a) => { setDetailAccount(null); setEditingAccount(a); }}
      />

      {/* Long-press any account row → reorder + hide */}
      <ManageAccountsSheet visible={manageOpen} onClose={() => setManageOpen(false)} />

    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.ground },
  content: { paddingHorizontal: 16, paddingBottom: 24 },

  // sync failure banner
  bannerWrap: { marginTop: 14, marginBottom: 4, gap: 8 },
  bannerBad: {
    backgroundColor: colors.badBg, borderRadius: 14, paddingHorizontal: 14, paddingVertical: 13,
    borderWidth: 1, borderColor: '#E7CFCB',
  },
  bannerTitle: { fontSize: 14.5, fontWeight: '800', color: colors.bad, letterSpacing: -0.2 },
  bannerItem: { marginTop: 12, borderTopWidth: 1, borderTopColor: '#E7CFCB', paddingTop: 10 },
  bannerLine: { fontSize: 13, fontWeight: '500', color: colors.ink, lineHeight: 18 },
  bannerNote: { fontSize: 12, fontWeight: '500', color: colors.inkSoft, marginTop: 6 },
  bannerBtn: {
    alignItems: 'center', justifyContent: 'center', height: 40, borderRadius: 11,
    backgroundColor: colors.bad, marginTop: 10,
  },
  bannerBtnPressed: { opacity: 0.85 },
  bannerBtnBusy: { opacity: 0.6 },
  bannerBtnText: { color: '#fff', fontSize: 14.5, fontWeight: '800', letterSpacing: -0.2 },
  staleBox: { marginTop: 14, backgroundColor: colors.card, borderRadius: 14, borderWidth: 1, borderColor: colors.line, paddingHorizontal: 14, paddingVertical: 13 },
  staleTitle: { fontSize: 13.5, fontWeight: '800', color: colors.warn, letterSpacing: -0.2 },
  staleLine: { fontSize: 13, fontWeight: '600', color: colors.ink, marginTop: 6 },
  staleNote: { fontSize: 11.5, fontWeight: '500', color: colors.inkSoft, marginTop: 8, lineHeight: 16 },
  bannerSoft: { fontSize: 12.5, fontWeight: '500', color: colors.inkSoft, marginHorizontal: 2, lineHeight: 17 },

  // The prototype's first sechead uses margin-top:8 instead of 18.
  firstHead: { marginTop: -10 },
  syncSpinner: { position: 'absolute', right: 2, top: 8 },
  sectionTotal: { fontSize: 13.5, color: colors.inkSoft, fontWeight: '500', marginTop: -4, marginBottom: 10, marginHorizontal: 2 },
  sectionTotalBold: { fontSize: 16, fontFamily: fonts.serif, color: colors.ink },
  // card tiles (debt)
  cardGrid: { gap: 11 },
  cardTile: { borderRadius: 16, padding: 16, minHeight: 104, justifyContent: 'space-between' },
  cardTilePressed: { opacity: 0.9 },
  cardTileTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cardInst: { color: 'rgba(255,255,255,0.85)', fontSize: 12.5, fontWeight: '700', letterSpacing: 0.2, flex: 1 },
  cardMask: { color: 'rgba(255,255,255,0.7)', fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  cardName: { color: '#fff', fontSize: 16, fontWeight: '800', letterSpacing: -0.2, marginTop: 10 },
  cardTileBottom: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', marginTop: 10 },
  cardOwedLabel: { color: 'rgba(255,255,255,0.7)', fontSize: 11, fontWeight: '600' },
  cardOwed: { color: '#fff', fontSize: 20, fontWeight: '800', letterSpacing: -0.4 },
  cardPending: { color: 'rgba(255,255,255,0.75)', fontSize: 10.5, fontWeight: '600', marginTop: 2 },
  badgeRetire: { backgroundColor: colors.indigo + '1A' },
  badgeTextRetire: { color: colors.indigo },
  badgeBroker: { backgroundColor: colors.blueBg },
  badgeTextBroker: { color: colors.blue },
  netRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 14, marginHorizontal: 2 },
  netLabel: { fontSize: 14, fontFamily: fonts.serif, color: colors.inkMid },
  netValue: { fontSize: 18, fontFamily: fonts.serif, letterSpacing: -0.3 },
  build: { marginTop: 18, fontSize: 9.5, fontFamily: fonts.mono, letterSpacing: 1.2, color: colors.faint, textAlign: 'center' },

  // Account rows
  acctCard: { overflow: 'hidden' },
  emptyHint: { fontSize: 13, color: colors.greige, padding: 16, textAlign: 'center' },
  connectBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: colors.teal, height: 54, borderRadius: 15, marginTop: 12,
    shadowColor: colors.teal, shadowOpacity: 0.3, shadowRadius: 12, shadowOffset: { width: 0, height: 6 }, elevation: 3,
  },
  connectBtnPressed: { opacity: 0.9 },
  connectBtnBusy: { opacity: 0.7 },
  connectText: { color: '#fff', fontSize: 16, fontWeight: '800', letterSpacing: -0.2 },
  acctRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
    paddingVertical: 14,
    paddingHorizontal: 15,
    borderBottomWidth: 1,
    borderBottomColor: colors.lineSoft,
  },
  acctRowLast: { borderBottomWidth: 0 },
  acctRowPressed: { backgroundColor: colors.lineSoft },
  acctRowHidden: { opacity: 0.5 },
  seeAll: { paddingVertical: 12, alignItems: 'center', borderTopWidth: 1, borderTopColor: colors.lineSoft },
  seeAllTx: { fontSize: 9.5, fontFamily: fonts.mono, fontWeight: '700', color: colors.inkSoft, letterSpacing: 1.3 },
  acctIcon: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  acctMain: { flex: 1, minWidth: 0 },
  acctName: { fontSize: 15, fontWeight: '600', color: colors.ink },
  acctCaption: { fontSize: 10.5, fontFamily: fonts.mono, color: colors.inkSoft, marginTop: 3, letterSpacing: 0.5, textTransform: 'uppercase' },
  acctRight: { alignItems: 'flex-end', gap: 4 },
  acctBalance: { fontSize: 16, fontFamily: fonts.serif, letterSpacing: -0.3, color: colors.ink, fontVariant: ['tabular-nums'] },
  logoTile: { width: 46, height: 30, borderRadius: 8, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.card, alignItems: 'center', justifyContent: 'center', paddingVertical: 5, paddingHorizontal: 7 },
  badge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  badgeSynced: { backgroundColor: colors.greenBg },
  badgeManual: { backgroundColor: colors.lineSoft },
  badgeText: { fontSize: 10, fontWeight: '700', letterSpacing: 0.2 },
  badgeTextSynced: { color: colors.green },
  badgeTextManual: { color: colors.inkSoft },

  // Projection ledger
  calc: { paddingVertical: 15, paddingHorizontal: 16 },
  calcLabel: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
    color: colors.greige,
    marginBottom: 12,
  },
  lrow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  lrowLeft: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  lrowLabel: { fontSize: 13.5, fontWeight: '500', color: colors.inkMid },
  lrowValue: { fontSize: 13.5, fontWeight: '700', letterSpacing: -0.2, color: colors.ink },
  lrowTotal: {
    borderTopWidth: 1,
    borderTopColor: colors.line,
    marginTop: 6,
    paddingTop: 13,
  },
  totalLabel: { fontSize: 15, fontFamily: fonts.serif, color: colors.ink },
  totalValue: { fontSize: 19, fontFamily: fonts.serif, color: colors.ink },

  // Add-account sheet
  modalRoot: { flex: 1, justifyContent: 'flex-end' },
  scrim: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.scrim,
  },
  sheet: {
    backgroundColor: colors.card,
    borderTopLeftRadius: radius.sheet,
    borderTopRightRadius: radius.sheet,
    paddingTop: 8,
    paddingHorizontal: 18,
    paddingBottom: 30,
  },
  grab: {
    width: 38,
    height: 4,
    borderRadius: 3,
    backgroundColor: colors.line,
    alignSelf: 'center',
    marginBottom: 14,
  },
  sheetTitle: { fontSize: 17, fontWeight: '800', letterSpacing: -0.3, color: colors.ink },
  fieldLabel: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.3,
    textTransform: 'uppercase',
    color: colors.greige,
    marginTop: 16,
    marginBottom: 8,
  },
  inputWrap: {
    borderWidth: 1.5,
    borderColor: colors.line,
    borderRadius: 14,
    paddingHorizontal: 15,
  },
  nameInput: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.ink,
    paddingVertical: 14,
    paddingHorizontal: 0,
  },
  amtWrap: { flexDirection: 'row', alignItems: 'center' },
  amtPrefix: { fontSize: 22, fontWeight: '700', color: colors.ink },
  amtInput: {
    flex: 1,
    fontSize: 22,
    fontWeight: '700',
    color: colors.ink,
    paddingVertical: 14,
    paddingHorizontal: 6,
  },
  goBtn: {
    marginTop: 18,
    height: 52,
    borderRadius: 15,
    backgroundColor: colors.teal,
    alignItems: 'center',
    justifyContent: 'center',
  },
  goBtnDisabled: { opacity: 0.45 },
  goBtnPressed: { opacity: 0.88 },
  goText: { fontSize: 16, fontWeight: '800', letterSpacing: -0.2, color: colors.card },
});
