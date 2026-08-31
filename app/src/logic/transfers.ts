// Detecting money movement between the user's OWN accounts.
//
// Plaid's personal_finance_category is the only signal the app used to have, and
// it's unreliable here: Zelle sends and bank-to-bank transfers frequently come
// back tagged as ordinary spending, which drops them into an envelope and makes
// the user look like they overspent. These heuristics run alongside the pfc so a
// mislabeled transfer still gets caught.
//
// Pure functions over a minimal transaction shape — no DB, unit-testable.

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
export function findSelfTransferPairsDetailed(txns: TransferCandidate[], windowDays = 3): TransferPair[] {
  const pairs: TransferPair[] = [];
  const claimed = new Set<string>();
  const byAmount = new Map<number, TransferCandidate[]>();
  for (const t of txns) {
    if (!t.amount || isTradeActivity(t)) continue;
    const cents = Math.round(Math.abs(t.amount) * 100);
    const list = byAmount.get(cents);
    if (list) list.push(t); else byAmount.set(cents, [t]);
  }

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

export function findSelfTransferPairs(txns: TransferCandidate[], windowDays = 3): Set<string> {
  const paired = new Set<string>();
  // Bucket by absolute amount in cents — only equal-magnitude rows can pair.
  const byAmount = new Map<number, TransferCandidate[]>();
  for (const t of txns) {
    if (!t.amount || isTradeActivity(t)) continue;
    const cents = Math.round(Math.abs(t.amount) * 100);
    const list = byAmount.get(cents);
    if (list) list.push(t); else byAmount.set(cents, [t]);
  }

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
