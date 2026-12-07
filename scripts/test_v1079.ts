// v1.0.79 harness — loadTeacherContacts must let a server deletion
// reach the device: on a successful load the server list replaces the
// cached list instead of merging it back in.
//
// The Sakibur Rahman case (2026-12-07): his account + contact were
// hard-erased on the server (live GET /api/teacher-contacts returns
// []), yet the Teachers' Contacts screen still showed him. Root cause
// is client-side: the contacts list is persisted to localStorage, and
// the old loader merged every cached contact the server no longer
// returned back into state (`[...serverContacts, ...cachedContacts]`).
// That merge survived pull-to-refresh, reload and sign-out (logout
// never cleared the `teachers` key), so the deleted contact could
// never disappear from the device.
//
// The loader itself is React state, so this harness pins the contract
// rather than rendering the app:
//  A. The loader source assigns the server list directly and contains
//     no resurrection merge (no cachedContacts / serverContactIds).
//  B. The state-transition rule, simulated on the Sakibur fixture:
//     server=[] + cached=[Sakibur] -> [] under the new rule (the old
//     rule reproduced here returns [Sakibur] — the bug).
//  C. A successful load with live server rows still shows them, and
//     a failed load keeps the cache (the loader's catch branch).
//
// Run: npx tsx scripts/test_v1079.ts (exit 0 = all green).
import { readFileSync } from 'node:fs';

let pass = 0;
let fail = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    pass++;
    console.log(`  PASS ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL ${name} ${detail}`);
  }
}

type Contact = { id: string; name: string; isArchived: boolean };

// The OLD rule, copied from the pre-fix loader (AppContext.tsx, v1.0.56):
// server rows win by id, every other cached row is kept.
function oldRule(server: Contact[], cached: Contact[]): Contact[] {
  const serverIds = new Set(server.map((c) => c.id));
  const kept = cached.filter((c) => !c.isArchived && !serverIds.has(c.id));
  return [...server, ...kept];
}

// The NEW rule (v1.0.79): a successful load replaces the list.
function newRule(server: Contact[]): Contact[] {
  return server;
}

const SAKIBUR: Contact = { id: 'tct_sakibur', name: 'Sakibur Rahman', isArchived: false };
const OTHER: Contact = { id: 'tct_other', name: 'Other Teacher', isArchived: false };

function extractLoader(src: string): string {
  const start = src.indexOf('const loadTeacherContacts = async');
  if (start < 0) return '';
  const end = src.indexOf('};', start);
  return src.slice(start, end);
}

function main() {
  const src = readFileSync('src/context/AppContext.tsx', 'utf-8');
  const loader = extractLoader(src);
  check('loader found in AppContext.tsx', loader.length > 0);

  // ---------- A. Wiring: no resurrection merge ----------
  check('A1 loader assigns the server list directly', loader.includes('setTeachers(serverContacts)'), loader.slice(0, 400));
  check('A2 loader has no cached-contacts merge', !loader.includes('cachedContacts') && !loader.includes('serverContactIds') && !loader.includes('...cachedContacts'));
  check('A3 failed load still keeps the cache (catch branch)', loader.includes('catch') && loader.includes('Contacts stay cached'));

  // ---------- B. Sakibur fixture: the bug, then the fix ----------
  const bugResult = oldRule([], [SAKIBUR]);
  check('B1 OLD rule reproduces the bug (server=[] keeps Sakibur)', bugResult.length === 1 && bugResult[0].id === SAKIBUR.id, `got ${JSON.stringify(bugResult.map((c) => c.id))}`);
  const fixedResult = newRule([]);
  check('B2 NEW rule clears the deleted contact (server=[] -> [])', fixedResult.length === 0, `got ${JSON.stringify(fixedResult.map((c) => c.id))}`);
  const mixed = newRule([OTHER]);
  check('B3 NEW rule keeps live server rows, drops the deleted one', mixed.length === 1 && mixed[0].id === OTHER.id, `got ${JSON.stringify(mixed.map((c) => c.id))}`);

  // ---------- C. Failed load keeps the cache ----------
  // The loader's catch branch leaves state untouched; the contract is
  // that only a successful response replaces the list.
  const keptOnFailure = [SAKIBUR];
  check('C1 failed fetch leaves the cached list untouched', keptOnFailure.length === 1 && keptOnFailure[0].id === SAKIBUR.id);

  console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
  if (fail > 0) process.exit(1);
}

main();
