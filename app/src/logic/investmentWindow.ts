/**
 * Which stored brokerage rows the brokerage no longer reports.
 *
 * /investments/transactions is not a delta feed. Every sync it re-sends the
 * whole window, and it has no way to say a row went away: `removed` is always
 * empty. So when Plaid re-issues a row under a new id, or drops one, the old
 * copy stays on the phone forever and is counted next to its replacement.
 * That is how a Roth goal showed $6,176.29 when $4,676.29 had been paid in:
 * one stale $1,500 deposit that Robinhood had stopped reporting months ago.
 *
 * The window is the only truth, so anything inside it that the window did not
 * return is gone. Two guards keep that from deleting real history:
 *  - only accounts that came back with at least one row are reconciled. An
 *    item that failed, or quietly returned nothing (PRODUCT_NOT_READY is
 *    swallowed server-side), proves nothing about what the account holds;
 *  - only dates the server certainly fetched. It starts at the earlier of
 *    Jan 1 and four months back (server investmentWindowStart); one day of
 *    margin absorbs the server computing that in UTC.
 */
export function windowStart(today: Date): string {
  const jan1 = new Date(today.getFullYear(), 0, 1);
  const sample = new Date(today.getFullYear(), today.getMonth() - 4, today.getDate());
  const start = jan1 < sample ? jan1 : sample;
  start.setDate(start.getDate() + 1);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())}`;
}

export function staleInvestmentIds(
  stored: Array<{ id: string; accountId: string | null; date: string }>,
  returned: Array<{ id: string; account_id: string | null }>,
  today: Date
): string[] {
  const covered = new Set(returned.map((r) => r.account_id).filter(Boolean) as string[]);
  const seen = new Set(returned.map((r) => r.id));
  const from = windowStart(today);
  return stored
    .filter((s) => s.accountId !== null && covered.has(s.accountId) && s.date >= from && !seen.has(s.id))
    .map((s) => s.id);
}
