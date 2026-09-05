// Run the categorizer's decision logic against a COPY of the phone's database
// and print every row it would change — before anything ships.
//
//   1. Install a build with `debuggable true` in android/app/build.gradle (gitignored).
//   2. Pull the DB:  for f in ballast.db ballast.db-wal; do
//        adb exec-out "run-as io.github.s1vart.ballast cat files/SQLite/$f" > /tmp/bal/$f; done
//   3. node app/scripts/plan-against-db.mjs /tmp/bal/ballast.db
//
// Works on the copy only (it applies the plan there to prove the second pass is
// empty). Needs Node 22.5+ for node:sqlite.
import { DatabaseSync } from 'node:sqlite';
import { planRecategorize, orphanedRules } from '../src/logic/recategorize.ts';
import { isLiability } from '../src/types.ts';

const path = process.argv[2];
if (!path) { console.error('usage: node plan-against-db.mjs <copy-of-ballast.db>'); process.exit(2); }
const db = new DatabaseSync(path);

const load = () => ({
  rows: db.prepare('SELECT id, accountId, name, merchant, amount, date, pfc, pfcDetailed, envelopeId, excluded, pinned, isTransfer FROM transactions').all(),
  rules: db.prepare('SELECT key, envelopeId, excluded FROM txn_rules').all(),
  envelopes: db.prepare('SELECT id, name, monthlyLimit, sort, color FROM categories').all(),
  accounts: db.prepare('SELECT id, name, nickname, mask, type, institution, source FROM accounts').all(),
});
// Mirrors db.ts recategorize() exactly — keep the two in step.
const toInput = (d) => ({
  rows: d.rows, rules: d.rules, envelopes: d.envelopes,
  institutions: [...new Set(d.accounts.filter((a) => a.source === 'plaid' && a.institution).map((a) => a.institution))],
  ownAccounts: d.accounts.map((a) => ({ id: a.id, names: [a.name, a.nickname ?? ''].filter((n) => n.trim().length > 0), mask: a.mask })),
  liabilityIds: new Set(d.accounts.filter(isLiability).map((a) => a.id)),
});

// Mirrors db.ts datafix3: one-off rules dropped, the rows they filed handed back bare.
{
  const pre = load();
  for (const o of orphanedRules(pre.rows, pre.rules)) {
    console.log(`orphaned rule: ${o.key} (env=${o.envelopeId ?? '∅'} ex=${o.excluded}) — ${o.filedIds.length} row(s) handed back`);
    for (const id of o.filedIds) db.prepare('UPDATE transactions SET envelopeId=NULL, excluded=0 WHERE id=?').run(id);
    db.prepare('DELETE FROM txn_rules WHERE key=?').run(o.key);
  }
}
const d = load();
const acctName = Object.fromEntries(d.accounts.map((a) => [a.id, a.nickname || a.name]));
const rowById = Object.fromEntries(d.rows.map((r) => [r.id, r]));
const updates = planRecategorize(toInput(d));
const st = (r) => `env=${r.envelopeId ?? '∅'} ex=${r.excluded} xf=${r.isTransfer}`;
console.log(`rows=${d.rows.length} rules=${d.rules.length} envelopes=${d.envelopes.length}`);
console.log(`=== ${updates.length} update(s) ===`);
for (const u of [...updates].sort((a, b) => rowById[b.id].date.localeCompare(rowById[a.id].date))) {
  const r = rowById[u.id];
  console.log(`${r.date} ${String(r.amount).padStart(9)} ${(acctName[r.accountId] ?? '?').padEnd(14).slice(0, 14)} ${(r.name ?? '').padEnd(36).slice(0, 36)} ${(r.pfc ?? '').padEnd(20)} pin=${r.pinned} | ${st(r)}  ->  ${st(u)}  [${u.reason}]`);
}
const byReason = {};
for (const u of updates) byReason[u.reason] = (byReason[u.reason] || 0) + 1;
console.log('by reason:', JSON.stringify(byReason));
const upd = db.prepare('UPDATE transactions SET envelopeId=?, excluded=?, isTransfer=? WHERE id=?');
for (const u of updates) upd.run(u.envelopeId, u.excluded, u.isTransfer, u.id);
console.log(`second pass: ${planRecategorize(toInput(load())).length} update(s) (must be 0)`);
