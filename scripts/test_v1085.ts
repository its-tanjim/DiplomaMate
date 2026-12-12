// v1.0.85 harness — Turnstile native gate.
//
// Bug: the v1.0.84 APK baked the Turnstile site key, so the native app
// reported turnstileEnabled=true, but the widget can never mint a token
// at the https://localhost origin (not an allowed Turnstile domain).
// The server then rejected every email login/register from the app with
// "Please complete the security check and try again."
//
// Fix: isTurnstileEnabled is false on native (Capacitor), so the app
// sends enabled=false and the server allows the request. Web is
// unchanged.
//
// Checks: static source checks on TurnstileWidget.tsx, the gate matrix,
// and live server behaviour (production boot, TURNSTILE_SECRET_KEY set)
// for the three client states. Store files are backed up and restored
// (or removed if the boot created them).
//
// Run: npx tsx scripts/test_v1085.ts (exit 0 = all green).
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:3101';
const FILES = ['data/academic-store.json', 'data/system-admins.json', 'data/bteb-notices-cache.json'];
const backups = new Map<string, string | null>();
for (const f of FILES) backups.set(f, existsSync(f) ? readFileSync(f, 'utf-8') : null);

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

function restoreFiles() {
  for (const [f, orig] of backups) {
    if (orig === null) { try { rmSync(f); } catch { /* never created */ } }
    else writeFileSync(f, orig);
  }
}

// --- Static checks -------------------------------------------------------
console.log('Static checks: TurnstileWidget.tsx');
const widget = readFileSync('src/components/TurnstileWidget.tsx', 'utf-8');
check('imports Capacitor', widget.includes("import { Capacitor } from '@capacitor/core'"));
check('gate excludes native', widget.includes('Boolean(TURNSTILE_SITE_KEY) && !Capacitor.isNativePlatform()'));
check('effect guard uses isTurnstileEnabled', widget.includes('if (!isTurnstileEnabled) return;'));
check('render guard uses isTurnstileEnabled', widget.includes('if (!isTurnstileEnabled || failed) return null;'));
check('no stale key-only guard remains', !widget.includes('if (!TURNSTILE_SITE_KEY) return;') && !widget.includes('if (!TURNSTILE_SITE_KEY || failed)'));

console.log('Gate matrix');
const gate = (key: string, native: boolean) => Boolean(key) && !native;
check('web + key -> enabled', gate('k', false) === true);
check('native + key -> disabled', gate('k', true) === false);
check('web + no key -> disabled', gate('', false) === false);
check('native + no key -> disabled', gate('', true) === false);

// --- Live server checks --------------------------------------------------
async function bootServer(): Promise<{ server: ChildProcess; ready: boolean }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: '3101', NODE_ENV: 'production', TURNSTILE_SECRET_KEY: 'test-key-1085' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout?.on('data', () => {});
  server.stderr?.on('data', () => {});
  const deadline = Date.now() + 90_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { server, ready };
}

async function killServer(server: ChildProcess) {
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`${BASE}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise((r) => setTimeout(r, 300));
    } catch { return; }
  }
  try {
    const { execSync } = await import('node:child_process');
    execSync('fuser -k 3101/tcp', { stdio: 'ignore' });
  } catch { /* nothing held it */ }
  await new Promise((r) => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

async function post(path: string, body: Record<string, unknown>) {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, error: String((data as any).error || '') };
}

async function main() {
  console.log('Live server checks (TURNSTILE_SECRET_KEY set)');
  const { server, ready } = await bootServer();
  check('server boots', ready);
  if (ready) {
    const creds = { email: 'nobody-1085@example.com', password: 'wrong-password-1085', role: 'student' };

    const native = await post('/api/students/login', { ...creds, turnstileEnabled: false });
    check('native login (enabled=false) passes the gate', !native.error.includes('security check'), `status ${native.status}: ${native.error}`);

    const noFields = await post('/api/students/login', creds);
    check('login without turnstile fields passes the gate', !noFields.error.includes('security check'), `status ${noFields.status}: ${noFields.error}`);

    const webNoToken = await post('/api/students/login', { ...creds, turnstileEnabled: true });
    check('web login (enabled=true, no token) is rejected', webNoToken.error.includes('Please complete the security check'), `status ${webNoToken.status}: ${webNoToken.error}`);

    const webBadToken = await post('/api/students/login', { ...creds, turnstileEnabled: true, turnstileToken: 'bogus-token-1085' });
    check('web login (enabled=true, bad token) is rejected', webBadToken.error.includes('Security check failed'), `status ${webBadToken.status}: ${webBadToken.error}`);

    const regNative = await post('/api/students/register', { name: 'Test 1085', email: 'nobody-1085@example.com', password: 'x', confirmPassword: 'x', consentAccepted: true, turnstileEnabled: false });
    check('native register (enabled=false) passes the gate', !regNative.error.includes('security check'), `status ${regNative.status}: ${regNative.error}`);

    const regWeb = await post('/api/students/register', { name: 'Test 1085', email: 'nobody-1085@example.com', password: 'x', confirmPassword: 'x', consentAccepted: true, turnstileEnabled: true });
    check('web register (enabled=true, no token) is rejected', regWeb.error.includes('Please complete the security check'), `status ${regWeb.status}: ${regWeb.error}`);
  }
  await killServer(server);
  restoreFiles();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); restoreFiles(); process.exit(1); });
