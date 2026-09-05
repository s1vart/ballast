// Detecting money movement between the user's OWN accounts.
//
// Plaid's personal_finance_category is the only signal the app used to have, and
// it's unreliable here: Zelle sends and bank-to-bank transfers frequently come
// back tagged as ordinary spending, which drops them into an envelope and makes
// the user look like they overspent. These heuristics run alongside the pfc so a
// mislabeled transfer still gets caught.
//
// Pure functions over a minimal transaction shape — no DB, unit-testable.

import { sameMerchant } from './merchants.ts';

export interface TransferCandidate {
  id: string;
  accountId: string | null;
  name: string | null;
  merchant: string | null;
  amount: number;   // Plaid sign: + = money OUT, - = money IN
  date: string;     // YYYY-MM-DD
  pfcDetailed?: string | null; // investment activity type, when known
}

/**
 * Securities activity INSIDE one account — a buy, a sell, a dividend, a
 * reinvestment. Cash moves within the account; it never crosses between two.
 *
 * These must never be pairing candidates. A $1,000 stock purchase in a Roth
 * matched a $1,000 payroll deposit into a savings account three days earlier —
 * same magnitude, opposite sign, different accounts — and the real deposit was
 * written off as an internal transfer, disappearing from take-home and making
 * the goal look self-funded.
 */
const isTradeActivity = (t: TransferCandidate): boolean => {
  const d = (t.pfcDetailed ?? '').toUpperCase();
  if (d.startsWith('BUY') || d.startsWith('SELL') || d.includes('DIVIDEND')) return true;
  // Fall back to the description for rows without a detailed category.
  return /\b(buy|sell|bought|sold)\b.*\bshares?\b|\bdividend\b/i.test(`${t.name ?? ''} ${t.merchant ?? ''}`);
};

// Phrases that mean "moving money", not "buying something".
//
// Venmo / Cash App / PayPal are deliberately NOT here: they're payment rails for
// genuine purchases as often as for self-transfers, so matching them by name
// would wrongly wipe real spending out of the budget. Correct one of those once
// and the rules table handles the payee from then on.
const TRANSFER_NAME_RE = [
  /\bzelle\b/i,
  /\b(online|internal|account|bank|external)\s+transfer\b/i,
  /\btransfer\s+(to|from)\b/i,
  /\bwire\s+(transfer|out|in)\b/i,
  /\bach\s+(transfer|withdrawal|credit|debit)\b/i,
  /\b(xfer|p2p)\b/i,
];

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Name-based check. `institutions` is the user's own linked bank names — a
 * transaction naming one of them ("ONLINE TRANSFER TO CAPITAL ONE") is money
 * moving between accounts they own, whatever Plaid called it.
 */
export function looksLikeTransfer(t: TransferCandidate, institutions: string[] = []): boolean {
  const text = `${t.name ?? ''} ${t.merchant ?? ''}`;
  if (TRANSFER_NAME_RE.some((re) => re.test(text))) return true;

  // Word-boundary match on the ORIGINAL text, not a substring of the normalized
  // form. Normalizing strips spaces, so "Ally" matched RALLY HOUSE and "Discover"
  // matched DISCOVERY PLUS — ordinary shopping silently reclassified as a
  // self-transfer and dropped out of the budget entirely.
  return institutions.some((inst) => {
    const cleaned = inst.trim();
    if (cleaned.length < 4) return false;
    const escaped = cleaned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(text);
  });
}

/** One of the user's own linked accounts, as the naming check sees it. */
export interface OwnAccount {
  id: string;
  names: string[];      // the bank's name for it, plus any nickname the user gave it
  mask: string | null;  // last four digits, when the bank reports them
}

// Words a bank uses when it moves money between two accounts, followed by the
// direction. "Withdrawal to Vacation", "Deposit from Checking", "Transfer to
// SAV ...3016" — never how a purchase is described.
const MOVE_PHRASE = String.raw`\b(?:withdrawal|deposit|transfer|xfer|contribution)\s+(?:to|from)\b`;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The transaction says, in the bank's own words, that money moved to or from
 * ANOTHER account the user has linked — "Withdrawal to Vacation" sitting in
 * checking, when a savings account named Vacation is on the account list.
 *
 * This is the strongest evidence short of a matched counterpart, and unlike
 * the counterpart it is available the moment the row arrives, before the other
 * side has synced. Plaid filed exactly that row under TRAVEL, and the app put
 * it in a spending envelope: a transfer to the user's own vacation fund
 * counted as a vacation.
 *
 * The move phrase is required, not just the account name: an account called
 * "Tax" or "Vacation" would otherwise match TAX SERVICE LLC or VACATION
 * RENTALS INC, and those are real spending. The named account must also be a
 * different account from the one the row is in, so a name shared across banks
 * ("Checking" at two institutions) still resolves to a genuine other account.
 */
export function namesOwnAccount(t: TransferCandidate, own: OwnAccount[]): boolean {
  const text = `${t.name ?? ''} ${t.merchant ?? ''}`;
  const m = new RegExp(`${MOVE_PHRASE}(.{0,40})`, 'i').exec(text);
  if (!m) return false;
  const after = m[1];
  return own.some((a) => {
    if (a.id === t.accountId) return false;
    const byName = a.names.some((raw) => {
      const name = raw.trim();
      if (name.length < 3) return false;
      return new RegExp(`(^|[^a-z0-9])${escapeRe(name).replace(/\\?\s+/g, '\\s*')}([^a-z0-9]|$)`, 'i').test(after);
    });
    if (byName) return true;
    const mask = (a.mask ?? '').trim();
    if (!/^\d{4}$/.test(mask)) return false;
    return new RegExp(`(^|[^0-9])${mask}([^0-9]|$)`).test(after);
  });
}

const dayDiff = (a: string, b: string): number =>
  Math.abs(Date.parse(`${a}T00:00:00`) - Date.parse(`${b}T00:00:00`)) / 86_400_000;

/**
 * Pair-matching: the same amount leaving one of your accounts and arriving in
 * another within a few days is a transfer between them, no matter how either
 * side is labeled. Catches the case the name patterns miss entirely — a plain
 * "WITHDRAWAL" against a plain "DEPOSIT".
 *
 * Returns the ids of every transaction that found a counterpart.
 */
export interface TransferPair {
  outId: string;
  inId: string;
  outAccountId: string;  // the account the money LEFT
  inAccountId: string;   // the account it ARRIVED in
  amount: number;        // positive
  date: string;          // the arrival date
}

/**
 * Same matching as findSelfTransferPairs, but reporting which account funded
 * which. Needed to tell a goal funded BY CHECKING from one funded directly by
 * payroll — only the former is money actually leaving checking.
 */
export interface PairingOptions {
  /** Accounts that are debts (credit cards, loans). Money LEAVING one of these
   *  is a purchase or a cash advance, never the sending side of a transfer —
   *  a $9.19 card purchase paired with a $9.19 deposit into checking the next
   *  day, and both rows vanished from the budget as an "internal move". Money
   *  ARRIVING on one is a payment from another account and still pairs. */
  liabilityIds?: Set<string>;
}

const canSend = (t: TransferCandidate, opts: PairingOptions): boolean =>
  !(t.accountId && opts.liabilityIds?.has(t.accountId));

/**
 * Money that left an account and came straight back, or arrived and was sent
 * straight back: an equal-and-opposite twin in the SAME account, under the
 * same payee, within the window. A $1,500 Robinhood pull from checking that
 * was returned the same day is one; so is a purchase refunded in full.
 *
 * Neither half is the sending or receiving side of a transfer to ANOTHER
 * account, so both leave the pairing pool. Left in, the debit half claimed the
 * $1,500 payroll leg that had landed at the brokerage the day before — the
 * wrong counterpart, since that money came from the employer — and take-home
 * read $3,406.83 against an actual $4,906.83 (September 2026).
 *
 * They are not reported as a pair either: a refunded purchase should still
 * read as a purchase and a refund, and the net is already zero.
 */
function reversalIds(txns: TransferCandidate[], windowDays: number): Set<string> {
  const ids = new Set<string>();
  const groups = new Map<string, TransferCandidate[]>();
  for (const t of txns) {
    if (!t.accountId || !t.amount) continue;
    const key = `${t.accountId}:${Math.round(Math.abs(t.amount) * 100)}`;
    const list = groups.get(key);
    if (list) list.push(t); else groups.set(key, [t]);
  }
  const payee = (t: TransferCandidate): string => (t.merchant || t.name || '').trim();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ins = group.filter((t) => t.amount < 0);
    for (const o of group) {
      if (o.amount <= 0 || ids.has(o.id)) continue;
      const twin = ins.find((i) => !ids.has(i.id) && dayDiff(o.date, i.date) <= windowDays && sameMerchant(payee(o), payee(i)));
      if (twin) { ids.add(o.id); ids.add(twin.id); }
    }
  }
  return ids;
}

/** The rows that can still pair, bucketed by absolute amount in cents — only
 *  equal-magnitude rows can be counterparts. */
function pairingBuckets(txns: TransferCandidate[], windowDays: number, opts: PairingOptions): Map<number, TransferCandidate[]> {
  const reversed = reversalIds(txns, windowDays);
  const byAmount = new Map<number, TransferCandidate[]>();
  for (const t of txns) {
    if (!t.amount || isTradeActivity(t) || reversed.has(t.id)) continue;
    if (t.amount > 0 && !canSend(t, opts)) continue;
    const cents = Math.round(Math.abs(t.amount) * 100);
    const list = byAmount.get(cents);
    if (list) list.push(t); else byAmount.set(cents, [t]);
  }
  return byAmount;
}

export function findSelfTransferPairsDetailed(txns: TransferCandidate[], windowDays = 3, opts: PairingOptions = {}): TransferPair[] {
  const pairs: TransferPair[] = [];
  const claimed = new Set<string>();
  const byAmount = pairingBuckets(txns, windowDays, opts);

  for (const group of byAmount.values()) {
    if (group.length < 2) continue;
    const outs = group.filter((t) => t.amount > 0);
    const ins = group.filter((t) => t.amount < 0);
    for (const o of outs) {
      for (const i of ins) {
        if (!o.accountId || !i.accountId || o.accountId === i.accountId) continue;
        if (claimed.has(i.id) || claimed.has(o.id)) continue;
        if (dayDiff(o.date, i.date) > windowDays) continue;
        claimed.add(i.id);
        claimed.add(o.id);
        pairs.push({
          outId: o.id, inId: i.id,
          outAccountId: o.accountId, inAccountId: i.accountId,
          amount: Math.abs(i.amount), date: i.date,
        });
        break;
      }
    }
  }
  return pairs;
}

export function findSelfTransferPairs(txns: TransferCandidate[], windowDays = 3, opts: PairingOptions = {}): Set<string> {
  const paired = new Set<string>();
  const byAmount = pairingBuckets(txns, windowDays, opts);

  for (const group of byAmount.values()) {
    if (group.length < 2) continue;
    const outs = group.filter((t) => t.amount > 0);
    const ins = group.filter((t) => t.amount < 0);
    for (const o of outs) {
      for (const i of ins) {
        // Same account can't transfer to itself; a null accountId is unknown
        // provenance, so don't guess.
        if (!o.accountId || !i.accountId || o.accountId === i.accountId) continue;
        if (paired.has(i.id)) continue;               // one counterpart each
        if (dayDiff(o.date, i.date) > windowDays) continue;
        paired.add(o.id);
        paired.add(i.id);
        break;
      }
    }
  }
  return paired;
}
