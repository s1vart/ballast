// Merchant-name matching. Pure, unit-testable — kept out of db.ts so it can be
// tested without pulling in expo-sqlite.

/** Strip to lowercase alphanumerics: "AMAZON.COM*2V4XY" -> "amazoncom2v4xy". */
export const normName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Do two raw transaction names refer to the same merchant?
 *
 * Plaid emits one merchant under several raw names ("Amazon Prime" vs
 * "AMAZON PRIME*2V4XY"), so exact equality misses. A prefix relation covers
 * that — but only when the leftover looks like a store or confirmation code.
 *
 * The distinction matters: "amazon" is a prefix of "amazonprime", so a plain
 * prefix rule treats every Amazon order as the user's Amazon Prime subscription
 * and badges the lot. Requiring the remainder to contain no 3+ letter run keeps
 * "amazonprime2v4xy" (same merchant, trailing code) while rejecting
 * "amazonprime" against "amazon" (generic merchant vs specific product).
 */
export function sameMerchant(a: string, b: string): boolean {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = x.length <= y.length ? x : y;
  const long = x.length <= y.length ? y : x;
  if (short.length < 5 || !long.startsWith(short)) return false;
  return !/[a-z]{3,}/.test(long.slice(short.length));
}
