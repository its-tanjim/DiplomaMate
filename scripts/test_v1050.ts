// v1.0.50 test harness — run with:  npx tsx scripts/test_v1050.ts
// Boots a local test server (PORT=3100, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.50 checks, kills the
// server, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// The server boots with RESEND_API_KEY explicitly empty, so send-code
// answers 503 (no key) — the real Resend send is NOT testable locally
// and is live-tested by the parent after the deploy. Verification
// records are seeded directly into the store file BEFORE each boot
// (the running server only reads the file at boot), with code hashes
// computed the same way the server does (SHA-256 hex).
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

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

// Seed verification records into the store FILE (server reads it at
// boot only). `expiresInMs` may be negative for an already-expired code.
function seedCodes(entries: { email: string; code: string; expiresInMs?: number }[]) {
  const raw = JSON.parse(readFileSync(STORE, 'utf-8')) as Record<string, unknown>;
  const map = (raw.emailVerifications && typeof raw.emailVerifications === 'object'
    ? raw.emailVerifications
    : {}) as Record<string, unknown>;
  for (const e of entries) {
    map[e.email] = {
      email: e.email,
      codeHash: createHash('sha256').update(e.code).digest('hex'),
      expiresAt: Date.now() + (e.expiresInMs ?? 10 * 60 * 1000),
      attempts: 0,
      verifiedAt: null,
      verifiedUntil: null
    };
  }
  raw.emailVerifications = map;
  writeFileSync(STORE, JSON.stringify(raw, null, 2));
}

function registerBody(roll: string, reg: string, extra: Record<string, unknown> = {}) {
  return {
    name: `Test ${roll}`,
    boardRoll: roll,
    regNumber: reg,
    email: extra.email ?? 'v1050-default@test.com',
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

async function bootServer(): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    // No Resend key on purpose — send-code must answer 503 locally.
    env: { ...process.env, PORT: '3100', NODE_ENV: 'production', RESEND_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', d => { serverLog += String(d); });
  server.stderr?.on('data', d => { serverLog += String(d); });
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/admin/pin-status`);
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  return {
    server,
    ready,
    log: () => serverLog
  };
}

async function killServer(server: ChildProcess) {
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
  // Wait until the port is actually closed before returning — tsx
  // wraps node, so the listener can outlive the wrapper, and the next
  // boot would otherwise hit the OLD server's in-memory store (this
  // bit the first run of this harness: phases 2–3 saw phase 1's
  // memory and no freshly seeded codes).
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise(r => setTimeout(r, 300));
    } catch {
      return; // port closed — safe to boot the next phase
    }
  }
  // Still up after 10s — force-kill whoever holds the port.
  const { execSync } = await import('node:child_process');
  try { execSync('fuser -k 3100/tcp', { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise(r => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

// ---------- Phase 1: send/verify-code behaviour ----------
async function phase1() {
  console.log('Phase 1 — send-code / verify-code (no Resend key)');
  // 1. send-code with no key → 503 (by design: no path creates an
  //    account without a verified email when unconfigured).
  let res = await req('/api/auth/email/send-code', { method: 'POST', body: { email: 'v1050-a@test.com' } });
  check('send-code without RESEND_API_KEY → 503', res.status === 503, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // 2. send-code with a bad email → 400.
  res = await req('/api/auth/email/send-code', { method: 'POST', body: { email: 'not-an-email' } });
  check('send-code with invalid email → 400', res.status === 400, `got ${res.status}`);
  // 3. Wrong code → 400 (generic message).
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-a@test.com', code: '999999' } });
  check('verify wrong code → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // 4. Right code → 200.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-a@test.com', code: '111111' } });
  check('verify right code → 200', res.status === 200 && res.data.verified === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // 5. Same code again → 400 (one-time: the code is invalidated).
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-a@test.com', code: '111111' } });
  check('verify consumed code again → 400', res.status === 400, `got ${res.status}`);
  // 6. Expired code → 400.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-b@test.com', code: '222222' } });
  check('verify expired code → 400', res.status === 400, `got ${res.status}`);
  // 7-11. Attempts: 4 wrong → 400, 5th wrong → 429, then gone → 400.
  for (let i = 1; i <= 4; i++) {
    res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-c@test.com', code: '000000' } });
    check(`verify attempts: wrong #${i} → 400`, res.status === 400, `got ${res.status}`);
  }
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-c@test.com', code: '000000' } });
  check('verify attempts: wrong #5 → 429 invalidated', res.status === 429, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-c@test.com', code: '333333' } });
  check('verify after invalidation → 400', res.status === 400, `got ${res.status}`);
}

// ---------- Phase 2: register + logged-in verify flow ----------
async function phase2() {
  console.log('Phase 2 — register gate + logged-in email change');
  // 1. Register with an email that was never verified → 400.
  let res = await req('/api/students/register', { method: 'POST', body: registerBody('920001', '', { email: 'v1050-g@test.com' }) });
  check('register without verified email → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
  // 2. Register with no email at all → 400.
  res = await req('/api/students/register', { method: 'POST', body: registerBody('920001', '', { email: '' }) });
  check('register without email → 400', res.status === 400, `got ${res.status}`);
  // 3. Verify D, then register → 201 with emailVerified=true.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-d@test.com', code: '444444' } });
  check('verify D code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/students/register', { method: 'POST', body: registerBody('920002', '', { email: 'v1050-d@test.com' }) });
  check('register with verified email → 201 + emailVerified', res.status === 201 && res.data.account?.emailVerified === true, `got ${res.status} verified=${res.data.account?.emailVerified}`);
  // 4. Login → account carries emailVerified=true.
  const login = await req('/api/students/login', { method: 'POST', body: { boardRoll: '920002', pin: '1234' } });
  check('login → account emailVerified true', login.status === 200 && login.data.account?.emailVerified === true, `got ${login.status} verified=${login.data.account?.emailVerified}`);
  const token = login.data.sessionToken as string;
  // 5. PATCH to a new email WITHOUT verifying it first → 400.
  res = await req('/api/me/email', { method: 'PATCH', token, body: { email: 'v1050-e@test.com' } });
  check('PATCH email without verification → 400', res.status === 400, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // 6. Verify E, then PATCH → 200 + emailVerified true.
  res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-e@test.com', code: '555555' } });
  check('verify E code → 200', res.status === 200, `got ${res.status}`);
  res = await req('/api/me/email', { method: 'PATCH', token, body: { email: 'v1050-e@test.com' } });
  check('PATCH email after verification → 200 + verified', res.status === 200 && res.data.emailVerified === true, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // 7. Fresh login shows the new verified email.
  const login2 = await req('/api/students/login', { method: 'POST', body: { boardRoll: '920002', pin: '1234' } });
  check('re-login shows new email + verified', login2.status === 200 && login2.data.account?.email === 'v1050-e@test.com' && login2.data.account?.emailVerified === true, `got ${login2.status} email=${login2.data.account?.email} verified=${login2.data.account?.emailVerified}`);
}

// ---------- Phase 3: duplicate-email register → 409 ----------
async function phase3() {
  console.log('Phase 3 — duplicate email at register');
  // Fresh verification for D's address (its first record was consumed
  // by the phase-2 registration).
  let res = await req('/api/auth/email/verify-code', { method: 'POST', body: { email: 'v1050-d@test.com', code: '777777' } });
  check('verify D again → 200', res.status === 200, `got ${res.status}`);
  // D's address was FREED when D changed to E in phase 2, so a new
  // account on D's address is legal — the duplicate check looks at
  // current ownership, not history.
  res = await req('/api/students/register', { method: 'POST', body: registerBody('920003', '', { email: 'v1050-d@test.com' }) });
  check('register with freed D address → 201', res.status === 201, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  // E's address still belongs to D → 409. (E's record is still fresh
  // from phase 2 — PATCH does not consume it.)
  res = await req('/api/students/register', { method: 'POST', body: registerBody('920004', '', { email: 'v1050-e@test.com' }) });
  check('register with E address → 409', res.status === 409, `got ${res.status}`);
  // Duplicate roll still 409 even with a verified email.
  res = await req('/api/students/register', { method: 'POST', body: registerBody('920002', '', { email: 'v1050-e@test.com' }) });
  check('register with duplicate roll → 409', res.status === 409, `got ${res.status}`);
}

// ---------- Boot / run / restore ----------
async function main() {
  const storeBackup = `/tmp/v1050-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1050-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  try {
    // Boot 1 — phase 1 codes.
    seedCodes([
      { email: 'v1050-a@test.com', code: '111111' },
      { email: 'v1050-b@test.com', code: '222222', expiresInMs: -1000 },
      { email: 'v1050-c@test.com', code: '333333' }
    ]);
    let boot = await bootServer();
    check('test server booted (phase 1)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase1();
    await killServer(boot.server);

    // Boot 2 — phase 2 codes (file still holds phase-1 users: none
    // registered, only verification records).
    seedCodes([
      { email: 'v1050-d@test.com', code: '444444' },
      { email: 'v1050-e@test.com', code: '555555' }
    ]);
    boot = await bootServer();
    check('test server booted (phase 2)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase2();
    await killServer(boot.server);

    // Boot 3 — fresh verification for D's address (consumed in phase 2).
    seedCodes([{ email: 'v1050-d@test.com', code: '777777' }]);
    boot = await bootServer();
    check('test server booted (phase 3)', boot.ready, boot.log().slice(-500));
    if (boot.ready) await phase3();
    await killServer(boot.server);
  } finally {
    // Restore the store files byte-identical.
    if (storeExisted) copyFileSync(storeBackup, STORE);
    if (adminsExisted) copyFileSync(adminsBackup, ADMINS);
    const storeMd5After = storeExisted ? md5(STORE) : '';
    const adminsMd5After = adminsExisted ? md5(ADMINS) : '';
    check('store file byte-identical after tests', storeMd5After === storeMd5Before, `${storeMd5Before} vs ${storeMd5After}`);
    check('admins file byte-identical after tests', adminsMd5After === adminsMd5Before, `${adminsMd5Before} vs ${adminsMd5Before}`);
  }
  console.log(`\nTOTAL: ${pass} passed, ${fail} failed${failures.length ? ` — failed: ${failures.join('; ')}` : ''}`);
  process.exit(fail ? 1 : 0);
}

main().catch(err => {
  console.error('Harness crashed:', err);
  process.exit(2);
});
