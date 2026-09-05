// Deciding what every synced transaction IS: an internal move between the
// user's own accounts, something they filed by hand, something a rule files for
// them, or plain spending that Plaid's category sorts into an envelope.
//
// Pure: takes rows and the account list, returns the rows that must change.
// db.ts applies the result; the same function runs against a copy of a real
// database before a change ships, which is how the last categorizer bug — a
// transfer to the user's own vacation fund counted as a vacation — should have
// been caught instead of found on the phone.

import type { Category } from '../db';
import { suggestEnvelope, isSpendPfc, isTransfer as isTransferPfc } from './categorize.ts';
import { looksLikeTransfer, findSelfTransferPairs, namesOwnAccount } from './transfers.ts';
import type { OwnAccount } from './transfers.ts';
import { sameMerchant } from './merchants.ts';

export interface PlanRow {
  id: string;
  accountId: string | null;
  name: string | null;
  merchant: string | null;
  amount: number;              // Plaid sign: + = money OUT
  date: string;
  pfc: string | null;
  pfcDetailed: string | null;
  envelopeId: string | null;
  excluded: number;            // 1 = user called it a bill / necessity
  pinned: number;              // 1 = user set the category by hand
  isTransfer: number;          // 1 = money moved between the user's own accounts
}

export interface PlanRule {
  key: string;                 // normalized payee
  envelopeId: string | null;
  excluded: number;
}

export interface PlanInput {
  rows: PlanRow[];
  rules: PlanRule[];
  envelopes: Category[];
  institutions: string[];      // names of the user's linked banks
  ownAccounts: OwnAccount[];   // every account the user has, for name/mask matching
  liabilityIds: Set<string>;   // credit cards and loans — can receive a transfer, never send one
}

export interface PlanUpdate {
  id: string;
  envelopeId: string | null;
  excluded: number;
  isTransfer: number;
  reason: 'paired' | 'names own account' | 'pinned' | 'rule' | 'looks like transfer' | 'non-spend' | 'spend';
}

type Target = Omit<PlanUpdate, 'id'>;

/** The payee a rule keys on: Plaid's cleaned merchant when present, else the raw
 *  name. Empty string means "not ruleable" (nothing to match on). */
export const payeeOf = (t: { merchant?: string | null; name?: string | null }): string =>
  (t.merchant || t.name || '').trim();

/** The rule governing a payee, or null. Prefix-tolerant via sameMerchant, so
 *  "ZELLE TO SAM" still matches "ZELLE TO SAM 4471" as Plaid's names drift. */
export function ruleFor<R extends { key: string }>(payee: string, rules: R[]): R | null {
  if (!payee) return null;
  return rules.find((r) => sameMerchant(r.key, payee)) ?? null;
}

/** Not spend, and not a bill. `excluded` is deliberately 0: setting it made the
 *  transactions list render self-transfers as "Bill", since that screen treats
 *  excluded=1 as the user calling it one. envelopeId=NULL by itself already
 *  keeps the row out of every budget total. */
const TRANSFER = { envelopeId: null, excluded: 0, isTransfer: 1 } as const;

/**
 * Where a transaction belongs, highest priority first:
 *
 *   1. PROVABLY money between the user's own accounts — an equal-and-opposite
 *      counterpart in another of their accounts, or the bank's own description
 *      naming another of their accounts ("Withdrawal to Vacation"). This beats
 *      a pin and beats a rule: nothing the user can file it under makes it
 *      spending, and Plaid's category (TRAVEL, for that one) is simply wrong.
 *   2. A pin — the user set this row by hand. Left exactly as they set it,
 *      except that the transfer flag comes off: a pin IS the user saying this is
 *      not an internal move (a Klarna payment they filed under Shopping arrives
 *      as LOAN_PAYMENTS, which the pfc test would otherwise keep greyed out).
 *   3. A rule for the payee — the user decided this one before; it also carries
 *      that decision across a re-link, when every row comes back unpinned.
 *   4. Heuristics: name patterns ("ZELLE", "ONLINE TRANSFER"), a linked bank's
 *      name in the description, or Plaid's TRANSFER / LOAN_PAYMENTS category.
 *      Deliberately BELOW pins and rules — Zelle rent to a roommate matches
 *      /zelle/ and a mortgage is LOAN_PAYMENTS, and both are real spending the
 *      user may have filed on purpose.
 *   5. Plaid's category, sorted into an envelope by name.
 *
 * A pinned row that once carried a stray envelope is NOT healed from the rule
 * here. That was tried: a pinned self-transfer has envelopeId=NULL by design,
 * so the "heal" stamped the payee rule onto it, and a transfer to the user's
 * own savings turned into Shopping.
 */
function decide(
  r: PlanRow,
  paired: Set<string>,
  input: PlanInput,
): Target {
  if (paired.has(r.id)) return { ...TRANSFER, reason: 'paired' };
  if (namesOwnAccount(r, input.ownAccounts)) return { ...TRANSFER, reason: 'names own account' };
  if (r.pinned) return { envelopeId: r.envelopeId, excluded: r.excluded, isTransfer: 0, reason: 'pinned' };

  const rule = ruleFor(payeeOf(r), input.rules);
  if (rule) return { envelopeId: rule.envelopeId, excluded: rule.excluded, isTransfer: 0, reason: 'rule' };

  if (looksLikeTransfer(r, input.institutions) || isTransferPfc(r.pfc)) {
    return { ...TRANSFER, reason: 'looks like transfer' };
  }
  if (!isSpendPfc(r.pfc)) return { envelopeId: null, excluded: r.excluded, isTransfer: 0, reason: 'non-spend' };
  // Spend keeps whatever envelope it already has; only a bare row gets a suggestion.
  return {
    envelopeId: r.envelopeId ?? suggestEnvelope(r.pfc, r.pfcDetailed, input.envelopes),
    excluded: r.excluded,
    isTransfer: 0,
    reason: 'spend',
  };
}

/** A payee rule the user has since contradicted everywhere, and the rows it
 *  had filed. */
export interface OrphanedRule extends PlanRule {
  filedIds: string[];          // unpinned rows sitting where the rule put them
}

/**
 * Rules that were one-offs.
 *
 * Before a filing had a scope, every hand-filing wrote a rule for the whole
 * payee, and the pin that made it could be lost when the pending row posted.
 * A toothbrush and a water flosser filed under Health became "all Amazon is
 * Health": seven orders re-filed, while the one Amazon row the user later
 * pinned by hand says Groceries. A rule that every remaining pin of its payee
 * disagrees with was the odd one out, not the pins.
 *
 * Only the envelope is compared: "uncategorized" and "bill" are both non-spend,
 * and a pin choosing one over the other is no vote against a non-spend rule.
 * Pinned rows the transfer detector overruled (isTransfer=1) are not evidence.
 * A rule with no pinned rows at all is left alone: nothing contradicts it.
 */
export function orphanedRules(rows: PlanRow[], rules: PlanRule[]): OrphanedRule[] {
  const out: OrphanedRule[] = [];
  for (const rule of rules) {
    const mine = rows.filter((r) => !r.isTransfer && sameMerchant(rule.key, payeeOf(r)));
    const pins = mine.filter((r) => r.pinned);
    if (pins.length === 0 || pins.some((p) => p.envelopeId === rule.envelopeId)) continue;
    const filedIds = mine
      .filter((r) => !r.pinned && r.envelopeId === rule.envelopeId && (rule.envelopeId !== null || r.excluded === rule.excluded))
      .map((r) => r.id);
    out.push({ ...rule, filedIds });
  }
  return out;
}

/** Every row whose stored state differs from where it belongs. Idempotent: run
 *  it on its own output and it returns nothing. */
export function planRecategorize(input: PlanInput): PlanUpdate[] {
  // Pairing looks at ALL rows — a pinned row is still a valid counterpart for
  // an unpinned one.
  const paired = findSelfTransferPairs(input.rows, 3, { liabilityIds: input.liabilityIds });
  const out: PlanUpdate[] = [];
  for (const r of input.rows) {
    const t = decide(r, paired, input);
    if (t.envelopeId !== r.envelopeId || t.excluded !== r.excluded || t.isTransfer !== r.isTransfer) {
      out.push({ id: r.id, ...t });
    }
  }
  return out;
}
