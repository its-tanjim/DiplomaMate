// v1.0.49 test harness — run with:  npx tsx scripts/test_v1049.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.49 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pickNextClass, type RoutineCohort } from '../src/utils/nextClass';
import type { RoutinePeriod } from '../src/types';

const BASE = 'http://127.0.0.1:3100';
const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const COLLEGE = 'Barishal Polytechnic Institute';
const DEPT = 'Computer Science and Technology (CST)';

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
const md5 = (p: string) => createHash('md5').update(readFileSync(p)).digest('hex');

async function req(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {})
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// ---------- Part A: pickNextClass unit tests ----------
function mkPeriod(day: RoutinePeriod['day'], n: number, start: string, end: string): RoutinePeriod {
  return {
    id: `p${day}${n}`,
    day,
    periodNumber: n,
    startTime: start,
    endTime: end,
    subjectCode: '28541',
    subjectName: 'Java Programming',
    teacherName: 'Shakibur Rahaman',
    room: '338',
    type: 'Theory',
    shift: 'Day',
    section: 'A2',
    semester: 4,
    publication_status: 'published'
  };
}
function atDate(dayOffsetFromSaturday: number, hh: number, mm: number): number {
  // 2026-12-05 is a Saturday. Offsets: 0 Sat … 5 Thu, 6 Fri.
  const d = new Date(2026, 11, 5 + dayOffsetFromSaturday, hh, mm, 0, 0);
  return d.getTime();
}
async function partA() {
  console.log('Part A — pickNextClass unit tests');
  const cohort: RoutineCohort = { shift: 'Day', section: 'A2', semester: 4 };
  const routine: RoutinePeriod[] = [
    mkPeriod('Saturday', 1, '01:30 PM', '02:15 PM'),
    mkPeriod('Saturday', 2, '02:15 PM', '03:00 PM'),
    mkPeriod('Saturday', 3, '03:15 PM', '04:00 PM'),
    mkPeriod('Sunday', 1, '01:30 PM', '02:15 PM'),
    // A different cohort's period must never be picked.
    { ...mkPeriod('Saturday', 1, '08:00 AM', '08:45 AM'), shift: 'Morning', section: 'A1', id: 'other' }
  ];
  // 1. Current period counts as "now" (Sat 01:45 → P1 ongoing).
  let r = pickNextClass(routine, cohort, atDate(0, 13, 45));
  check('current period is ongoing', r?.period.periodNumber === 1 && r?.isToday === true && r?.isOngoing === true, JSON.stringify(r));
  // 2. Before the first class (Sat 12:00 → P1 upcoming, not ongoing).
  r = pickNextClass(routine, cohort, atDate(0, 12, 0));
  check('before first class picks P1 upcoming', r?.period.periodNumber === 1 && r?.isToday === true && r?.isOngoing === false, JSON.stringify(r));
  // 3. Period boundary: exactly at P1 end (Sat 02:15 → P2).
  r = pickNextClass(routine, cohort, atDate(0, 14, 15));
  check('at P1 end picks P2', r?.period.periodNumber === 2 && r?.isToday === true, JSON.stringify(r));
  // 4. No more periods today (Sat 16:30 → Sunday P1, not today).
  r = pickNextClass(routine, cohort, atDate(0, 16, 30));
  check('after last period shows next day first class', r?.period.periodNumber === 1 && r?.day === 'Sunday' && r?.isToday === false, JSON.stringify(r));
  // 5. Friday has no classes (Fri 10:00 → Saturday P1).
  r = pickNextClass(routine, cohort, atDate(6, 10, 0));
  check('Friday shows Saturday first class', r?.period.periodNumber === 1 && r?.day === 'Saturday' && r?.isToday === false, JSON.stringify(r));
  // 6. No routine at all → null.
  r = pickNextClass([], cohort, atDate(0, 13, 45));
  check('empty routine returns null', r === null, JSON.stringify(r));
}

// ---------- Part B: server tests ----------
function registerBody(roll: string, reg: string, extra: Record<string, unknown> = {}) {
  return {
    name: `Test ${roll}`,
    boardRoll: roll,
    regNumber: reg,
    pin: '1234',
    college: COLLEGE,
    department: DEPT,
    semester: 4,
    section: 'A2',
    shift: 'Day',
    phone: '01800000000',
    ...extra
  };
}
async function partB() {
  console.log('Part B — server tests (register / session / PATCH budget)');
  // 1. Register without a reg number → 201.
  let res = await req('/api/students/register', { method: 'POST', body: registerBody('910001', '') });
  check('register without regNumber → 201', res.status === 201, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  const user1 = res.data.account as { id: string };
  // 2. Register with a duplicate reg → 409.
  res = await req('/api/students/register', { method: 'POST', body: registerBody('910002', '91000002') });
  check('register with reg → 201', res.status === 201, `got ${res.status}`);
  res = await req('/api/students/register', { method: 'POST', body: registerBody('910006', '91000002') });
  check('register with duplicate reg → 409', res.status === 409, `got ${res.status}`);
  // 3. A second reg-less registration must NOT 409 on the empty reg.
  res = await req('/api/students/register', { method: 'POST', body: registerBody('910003', '') });
  check('second reg-less register → 201 (no empty-reg collision)', res.status === 201, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  const user3 = res.data.account as { id: string };
  // 4. Login as the reg-less user, then session refresh with an empty
  //    stored reg → 200 (used to 400).
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: '910001', pin: '1234' } });
  check('reg-less user login → 200', login.status === 200, `got ${login.status} ${JSON.stringify(login.data).slice(0, 160)}`);
  let token1 = login.data.sessionToken as string;
  res = await req('/api/auth/session', {
    method: 'POST',
    token: token1,
    body: { userId: user1.id, boardRoll: '910001', regNumber: '' }
  });
  check('session refresh with empty stored reg → 200', res.status === 200, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  // Refresh ROTATES the token (the old one dies) — later calls must
  // use the fresh token from this response.
  if (typeof res.data.sessionToken === 'string' && res.data.sessionToken) token1 = res.data.sessionToken;
  // 4b. A wrong non-empty reg still fails (both sides non-empty).
  // The mismatch error carries no status, so the handler defaults
  // to 401 — rejection is what matters, not the exact code.
  res = await req('/api/auth/session', {
    method: 'POST',
    token: token1,
    body: { userId: user1.id, boardRoll: '910001', regNumber: '99999999' }
  });
  check('session refresh with mismatched reg → 401', res.status === 401, `got ${res.status}`);
  // 5. PATCH reg add = edit 1.
  res = await req('/api/me/profile', { method: 'PATCH', token: token1, body: { regNumber: '91000001' } });
  check('PATCH reg add → 200, count 1', res.status === 200 && res.data.profile?.identityEditCount === 1 && res.data.profile?.regNumber === '91000001', `got ${res.status} count=${res.data.profile?.identityEditCount}`);
  // 6. PATCH roll change = edit 2.
  res = await req('/api/me/profile', { method: 'PATCH', token: token1, body: { boardRoll: '910011' } });
  check('PATCH roll change → 200, count 2', res.status === 200 && res.data.profile?.identityEditCount === 2 && res.data.profile?.boardRoll === '910011', `got ${res.status} count=${res.data.profile?.identityEditCount}`);
  // 6b. Login still works with the new roll (account not orphaned).
  const login2 = await req('/api/students/login', { method: 'POST', body: { boardRoll: '910011', pin: '1234' } });
  check('login with new roll → 200', login2.status === 200, `got ${login2.status}`);
  // 7. PATCH section change (A2 → B2, same Day shift) = edit 3.
  res = await req('/api/me/profile', { method: 'PATCH', token: token1, body: { section: 'B2' } });
  check('PATCH section change → 200, count 3', res.status === 200 && res.data.profile?.identityEditCount === 3 && res.data.profile?.section === 'B2', `got ${res.status} count=${res.data.profile?.identityEditCount}`);
  // 8. 4th PATCH → 409 locked.
  res = await req('/api/me/profile', { method: 'PATCH', token: token1, body: { regNumber: '91000009' } });
  check('4th PATCH → 409 locked', res.status === 409, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  // 9a. Duplicate roll → 409 (user3 has 0 edits used, so the budget passes).
  const login3 = await req('/api/students/login', { method: 'POST', body: { boardRoll: '910003', pin: '1234' } });
  const token3 = login3.data.sessionToken as string;
  res = await req('/api/me/profile', { method: 'PATCH', token: token3, body: { boardRoll: '910011' } });
  check('PATCH duplicate roll → 409', res.status === 409, `got ${res.status}`);
  // 9b. Duplicate reg → 409.
  res = await req('/api/me/profile', { method: 'PATCH', token: token3, body: { regNumber: '91000002' } });
  check('PATCH duplicate reg → 409', res.status === 409, `got ${res.status}`);
  // 9c. Reg cannot be cleared once set → 400 (user2 has reg 91000002).
  const login2b = await req('/api/students/login', { method: 'POST', body: { boardRoll: '910002', pin: '1234' } });
  const token2 = login2b.data.sessionToken as string;
  res = await req('/api/me/profile', { method: 'PATCH', token: token2, body: { regNumber: '' } });
  check('PATCH clear reg → 400', res.status === 400, `got ${res.status}`);
  // 10. Pending captain section change still 409 (R6, before budget).
  res = await req('/api/students/register', { method: 'POST', body: registerBody('910004', '91000004', { accountType: 'class_captain' }) });
  check('captain register → 201', res.status === 201, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  const login4 = await req('/api/students/login', { method: 'POST', body: { boardRoll: '910004', pin: '1234' } });
  const token4 = login4.data.sessionToken as string;
  res = await req('/api/me/profile', { method: 'PATCH', token: token4, body: { section: 'B2' } });
  check('pending captain section change → 409', res.status === 409 && String(res.data.error || '').includes('Captains cannot change'), `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  // 10b. Captain CAN still spend the budget on a reg add (not a cohort field).
  res = await req('/api/me/profile', { method: 'PATCH', token: token4, body: { regNumber: '91000044' } });
  check('captain reg add → 200 (budget applies, R6 does not block roll/reg)', res.status === 200 && res.data.profile?.identityEditCount === 1, `got ${res.status} count=${res.data.profile?.identityEditCount}`);
  void user3;
}

// ---------- Boot / run / restore ----------
async function main() {
  const storeBackup = `/tmp/v1049-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1049-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  await partA();

  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: '3100', NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', d => { serverLog += String(d); });
  server.stderr?.on('data', d => { serverLog += String(d); });
  const kill = () => { try { server.kill('SIGTERM'); } catch { /* already dead */ } };
  try {
    // Wait for readiness (max 60s).
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`${BASE}/api/admin/pin-status`);
        if (r.status === 200) { ready = true; break; }
      } catch { /* not up yet */ }
      await new Promise(r => setTimeout(r, 1000));
    }
    check('test server booted', ready, serverLog.slice(-500));
    if (ready) await partB();
  } finally {
    kill();
    await new Promise(r => setTimeout(r, 1500));
    try { server.kill('SIGKILL'); } catch { /* already dead */ }
    // Restore the store files byte-identical.
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
    const storeMd5After = storeExisted ? md5(STORE) : '';
    const adminsMd5After = adminsExisted ? md5(ADMINS) : '';
    check('store file byte-identical after tests', storeMd5After === storeMd5Before, `${storeMd5Before} vs ${storeMd5After}`);
    check('admins file byte-identical after tests', adminsMd5After === adminsMd5Before, `${adminsMd5Before} vs ${adminsMd5After}`);
  }
  console.log(`\nTOTAL: ${pass} passed, ${fail} failed${failures.length ? ` — failed: ${failures.join('; ')}` : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch(err => {
  console.error('Harness crashed:', err);
  process.exit(2);
});
