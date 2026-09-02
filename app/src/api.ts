import { API_BASE_URL, API_KEY } from './config';
import type { PlaidAccount } from './types';
import type { RawTxn } from './db';

async function req(path: string, init?: RequestInit) {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(`${path} failed (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

export const getLinkToken = (userId: string): Promise<string> =>
  req('/link/token', { method: 'POST', body: JSON.stringify({ userId }) }).then((r) => r.link_token);

/** Update-mode token: repairs an existing item in place (see server route). */
export const getUpdateLinkToken = (item_id: string, accountSelection: boolean): Promise<string> =>
  req('/link/token/update', {
    method: 'POST',
    body: JSON.stringify({ item_id, accountSelection }),
  }).then((r) => r.link_token);

export const exchangePublicToken = (
  public_token: string
): Promise<{ item_id: string; institution: string | null }> =>
  req('/item/exchange', { method: 'POST', body: JSON.stringify({ public_token }) });

/** One linked institution that failed to sync. `needsRelink` = only the user can
 *  clear it (re-run Plaid Link); anything else is transient. */
export interface SyncError {
  item_id: string;
  institution: string | null;
  code: string;
  message: string;
  needsRelink: boolean;
}

/** Per-institution freshness. `accountsGet` serves cached balances happily, so
 *  "no error" does not mean "up to date" — an OAuth bank whose background
 *  refresh is failing looks perfectly healthy while going stale for days. */
export interface ItemStatus {
  item_id: string;
  institution: string | null;
  lastUpdate: string | null; // ISO of the last SUCCESSFUL refresh
  lastFailed: string | null;
}

/** `okItems` = items that answered successfully. Accounts belonging to items NOT
 *  in that list are absent because their fetch failed, not because they're gone —
 *  reconciling against the full list would delete them. */
export const fetchPlaidAccounts = (): Promise<{ accounts: PlaidAccount[]; errors: SyncError[]; okItems: string[]; items: ItemStatus[] }> =>
  req('/accounts').then((r) => ({ accounts: r.accounts, errors: r.errors ?? [], okItems: r.okItems ?? [], items: r.items ?? [] }));

/** `cursors` must be handed back via commitTxnSync once the delta is stored.
 *  Until then the server keeps its old position and will re-deliver, so a
 *  failed write costs a repeat rather than permanent data loss. */
export const fetchTxnSync = (): Promise<{ added: RawTxn[]; modified: RawTxn[]; removed: string[]; errors: SyncError[]; cursors: Record<string, string> }> =>
  req('/transactions/sync').then((r) => ({ ...r, errors: r.errors ?? [], cursors: r.cursors ?? {} }));

export const commitTxnSync = (cursors: Record<string, string>): Promise<{ committed: number }> =>
  req('/transactions/commit', { method: 'POST', body: JSON.stringify({ cursors }) });

/** Force the banks to hand Plaid new data, instead of reading the cache Plaid
 *  already has. Metered, so the server throttles it per item and skips items a
 *  webhook has already reported. Balances are live the moment this returns;
 *  transactions and brokerage activity land on a LATER sync, because Plaid
 *  fetches those asynchronously and tells us via webhook when they're ready.
 *
 *  `force` = the user asked, so bypass the server's throttle (Plaid's own rate
 *  limit still applies, and comes back as a skip rather than an error). */
export const forceRefresh = (force = false): Promise<{
  refreshed: Array<{ item_id: string; institution: string | null }>;
  skipped: Array<{ item_id: string; institution: string | null; reason: string }>;
  errors: SyncError[];
}> =>
  req('/refresh', { method: 'POST', body: JSON.stringify({ force }) })
    .then((r) => ({ refreshed: r.refreshed ?? [], skipped: r.skipped ?? [], errors: r.errors ?? [] }));

/** Brokerage activity — a separate Plaid product, so a separate call. Returns
 *  the same delta shape, with a rolling window instead of a cursor. */
export const fetchInvestmentTxns = (): Promise<{ added: RawTxn[]; modified: RawTxn[]; removed: string[]; errors: SyncError[] }> =>
  req('/investments/transactions').then((r) => ({ ...r, errors: r.errors ?? [] }));
