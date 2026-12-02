// v1.0.58 test harness — run with:  npx tsx scripts/test_v1058.ts
// Boots local test servers (PORT=3100+, NODE_ENV=production) with the
// REAL store files backed up first, runs the v1.0.58 checks, kills the
// servers, and restores the store files byte-identical (verified by md5).
// Kill with `fuser -k 3100/tcp` if it ever hangs — NEVER pkill -f tsx.
//
// Item under test (user-approved 2026-12-02 ~22:07): Official BTEB
// result flow. The board's own portal (result.bteb.gov.bd) has a public
// API under /api/public — discovered from its own frontend JS
// (/assets/result-C1aOT_4Q.js) and verified live 2026-12-02:
//   GET /captcha → {image (base64 PNG data URI), question, token,
//     expiresIn}; GET /curriculums → real list (Diploma-in-Engineering
//     id 4, code "15" — code "14" is the NAVAL variant; the diploma
//     group is ["14","15","16","19","20","23","72","74","75","76"] per
//     the portal's own JS); POST /result with {curriculumCode, rollNo,
//     regNo, semester, examYear, captchaToken, captchaAnswer} →
//     {code, message, data}. A dummy POST returns INVALID_INPUT.
//   The portal's own form rules: roll exactly 6 digits; reg 6 or 10
//     digits; exam year 4 digits, 2000..current year; captcha answer
//     non-empty. CAPTCHA_INVALID = wrong security-check answer.
//   data = {student: {studentRoll, studentName, regNo, fatherName,
//     motherName, dateOfBirth: {numeric}, studySession, curriculum:
//     {code, name}, technology: {code, name}}, semesters: [{semester,
//     meta: {examYear}, institute: {code, name}, resultRow:
//     {student_type}, gpa: {status, gpa, cgpa, gpa1..gpa7}, subjects:
//     [{subjectCode, subjectName, fullMark, totalMark, creditHour,
//     gradeLetter, gradePoint}], optionalSubjects: [...]}],
//     marksVisible: boolean}. The portal renders semesters[0] only and
//     shows the CGPA ladder + CGPA on the FINAL semester only.
//
// Accuracy is the TOP requirement — a wrong result must NEVER be shown.
// The harness therefore drives the endpoint against a LOCAL STUB upstream
// that returns crafted payloads (valid, tampered, wrong-captcha,
// not-found) so every validation branch is proven without any real
// student's roll/reg. NO real roll/reg is used anywhere here — the user
// does the live end-to-end test on his phone with his own roll+reg+
// captcha. The one live check uses the REAL Cloudflare Worker proxy with
// a FAKE captcha token, which can only ever return CAPTCHA_INVALID (or
// INVALID_INPUT) — never a result.
//
// CGPA: the board's cgpa is returned VERBATIM (stub sem-8 cgpa 3.43
// while its gpa1..gpa7 average 3.50) — the endpoint must never emit a
// computed CGPA (v1.0.57 proved computing one wrong: 3.50 vs 3.43).
// The live checks use the REAL Worker proxy (GETs) and the REAL portal
// (direct POST) with a FAKE captcha token, which can only ever return
// CAPTCHA_INVALID — never a result. The Worker POST /result hangs
// (>45s) while its GETs work and a direct POST answers in ~1.4s, so the
// live POST is proven direct; the Worker POST hang is a Worker-side fix.
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { copyFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';

const STORE = 'data/academic-store.json';
const ADMINS = 'data/system-admins.json';
const STUB_PORT = 3110;
const STUB_BASE = `http://127.0.0.1:${STUB_PORT}`;
const REAL_PROXY = 'https://diplomamate-rz-proxy.its-tanjim-06.workers.dev';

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

async function req(base: string, path: string, opts: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function bootServer(port: number, extraEnv: Record<string, string> = {}): Promise<{ server: ChildProcess; ready: boolean; log: () => string }> {
  const server: ChildProcess = spawn('npx', ['tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production', RESEND_API_KEY: '', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout?.on('data', d => { serverLog += String(d); });
  server.stderr?.on('data', d => { serverLog += String(d); });
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/admin/pin-status`);
      if (r.status === 200) { ready = true; break; }
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1000));
  }
  return { server, ready, log: () => serverLog };
}

async function killServer(server: ChildProcess, port: number) {
  try { server.kill('SIGTERM'); } catch { /* already dead */ }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/admin/pin-status`, { signal: AbortSignal.timeout(500) });
      await new Promise(r => setTimeout(r, 300));
    } catch {
      return;
    }
  }
  try { execSync(`fuser -k ${port}/tcp`, { stdio: 'ignore' }); } catch { /* nothing held it */ }
  await new Promise(r => setTimeout(r, 1000));
  try { server.kill('SIGKILL'); } catch { /* already dead */ }
}

// ---------- Stub Official BTEB upstream ----------
// Serves BOTH /api/public/* (direct shape) and /api/bteb-public/*
// (Worker-proxy shape) so the same stub stands in for either upstream.
// Test data is FABRICATED (roll 123456 / reg 123456, "Test Student") —
// no real student's roll/reg is used anywhere in this harness.
const STUB_CAPTCHA_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function stubSubject(over: Record<string, unknown> = {}) {
  return {
    subjectCode: '25831', subjectName: 'Business Communication',
    fullMark: 100, totalMark: 78, creditHour: 2, gradeLetter: 'B+', gradePoint: 3.25,
    ...over
  };
}

function stubSemester(semester: number, over: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = {
    semester,
    meta: { examYear: 2026 },
    institute: { code: '42045', name: 'Test Polytechnic Institute' },
    resultRow: { student_type: 'Regular' },
    gpa: { status: 'Passed', gpa: 3.50 },
    subjects: [
      stubSubject(),
      stubSubject({ subjectCode: '28541', subjectName: 'Java Programming', fullMark: 150, totalMark: 120, creditHour: 3, gradeLetter: 'A', gradePoint: 3.75 }),
      stubSubject({ subjectCode: '28542', subjectName: 'Data Structure & Algorithm', fullMark: 150, totalMark: 110, creditHour: 3, gradeLetter: 'B', gradePoint: 3.00 })
    ],
    optionalSubjects: []
  };
  if (semester === 8) {
    // Final semester: the board's own CGPA 3.43, while gpa1..gpa7
    // average 3.50 — the endpoint must return 3.43 verbatim, never a
    // computed value (v1.0.57 lesson).
    base.gpa = { status: 'Passed', gpa: 3.38, cgpa: 3.43, gpa1: 3.50, gpa2: 3.60, gpa3: 3.40, gpa4: 3.55, gpa5: 3.45, gpa6: 3.65, gpa7: 3.38 };
  }
  return { ...base, ...over };
}

function stubData(semester: number, overStudent: Record<string, unknown> = {}, overSem: Record<string, unknown> = {}) {
  return {
    student: {
      studentRoll: '123456', studentName: 'Test Student', regNo: '123456',
      fatherName: 'Test Father', motherName: 'Test Mother',
      dateOfBirth: { numeric: '01-01-2005' }, studySession: '2022-2023',
      curriculum: { code: '15', name: 'Diploma-in-Engineering' },
      technology: { code: '85', name: 'Computer Science and Technology' },
      ...overStudent
    },
    semesters: [stubSemester(semester, overSem)],
    marksVisible: true
  };
}

function startStub(): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '', STUB_BASE);
    const path = u.pathname.replace(/^\/api\/bteb-public/, '/api/public');
    const send = (status: number, obj: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && path === '/api/public/captcha') {
      return send(200, { image: STUB_CAPTCHA_IMAGE, question: '', token: 'stub-token-1', expiresIn: 300 });
    }
    if (req.method === 'GET' && path === '/api/public/curriculums') {
      return send(200, [
        { id: 1, curriculumCode: '11', curriculumName: 'Diploma-in-Technical Education', totalSemesters: 2, isActive: true },
        { id: 4, curriculumCode: '14', curriculumName: 'Diploma-in-Engineering (Naval)', totalSemesters: 8, isActive: true },
        { id: 5, curriculumCode: '15', curriculumName: 'Diploma-in-Engineering', totalSemesters: 8, isActive: true },
        { id: 6, curriculumCode: '19', curriculumName: 'Diploma-in-Textile Engineering', totalSemesters: 8, isActive: true }
      ]);
    }
    if (req.method === 'GET' && path === '/api/public/active-publications') {
      return send(200, { resultDayActive: false, options: [] });
    }
    if (req.method === 'POST' && path === '/api/public/result') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body: Record<string, unknown> = {};
        try { body = JSON.parse(raw); } catch { /* malformed */ }
        // Captcha is checked first, exactly like the real portal.
        // The portal answers a wrong captcha with 200 OR 403 (seen
        // live 2026-12-02: same fake captcha returned 200 once and
        // 403 later) — both carry {code:'CAPTCHA_INVALID'}.
        if (body.captchaToken === 'stub-token-1' && body.captchaAnswer === 'FORBIDDEN') {
          return send(403, { code: 'CAPTCHA_INVALID', success: false, message: 'The security check answer is incorrect.' });
        }
        if (body.captchaToken !== 'stub-token-1' || body.captchaAnswer !== 'A1B2C') {
          return send(200, { code: 'CAPTCHA_INVALID', success: false, message: 'The security check answer is incorrect.' });
        }
        const sem = Number(body.semester);
        const roll = String(body.rollNo || '');
        const reg = String(body.regNo || '');
        if (roll === '999999' || reg === '999999') {
          return send(200, { code: 'NOT_FOUND', success: false, message: 'Result is not found.', data: null });
        }
        if (roll !== '123456' || reg !== '123456') {
          return send(200, { code: 'NOT_FOUND', success: false, message: 'Result is not found.', data: null });
        }
        // The stub echoes the curriculumCode the server POSTed (the
        // server must send the code the student selected, default
        // "15"). Tamper cases override it explicitly.
        const reqCurr = typeof body.curriculumCode === 'string' && body.curriculumCode ? body.curriculumCode : '15';
        const CURR_NAME: Record<string, string> = {
          '14': 'Diploma-in-Engineering (Naval)',
          '15': 'Diploma-in-Engineering',
          '19': 'Diploma-in-Textile Engineering'
        };
        const echoCurr = { code: reqCurr, name: CURR_NAME[reqCurr] || 'Diploma-in-Engineering' };
        // Tamper cases, keyed by semester so the server's validator is
        // proven against each one through the real endpoint.
        if (sem === 5) return send(200, { code: 'SUCCESS', success: true, data: stubData(5, { studentRoll: '123457', curriculum: echoCurr }) });
        if (sem === 6) return send(200, { code: 'SUCCESS', success: true, data: stubData(6, { curriculum: { code: '11', name: 'Diploma-in-Technical Education' } }) });
        if (sem === 7) return send(200, { code: 'SUCCESS', success: true, data: stubData(7, { curriculum: echoCurr }, { subjects: [stubSubject({ totalMark: 120, fullMark: 100 })] }) });
        if (sem === 3) return send(200, { code: 'SUCCESS', success: true, data: stubData(3, { curriculum: echoCurr }, { subjects: [stubSubject({ gradePoint: 4.9 })] }) });
        if (sem === 2) {
          const d = stubData(2, { curriculum: echoCurr }) as Record<string, unknown>;
          d.semesters = [stubSemester(2), stubSemester(1)];
          return send(200, { code: 'SUCCESS', success: true, data: d });
        }
        // Sem 1: the stub answers with the NAVAL curriculum (code 14)
        // while the request asked for the plain diploma (15) — a
        // curriculum mismatch the server must reject, never show.
        if (sem === 1) return send(200, { code: 'SUCCESS', success: true, data: stubData(1, { curriculum: { code: '14', name: 'Diploma-in-Engineering (Naval)' } }) });
        if (sem === 4 || sem === 8) return send(200, { code: 'SUCCESS', success: true, data: stubData(sem, { curriculum: echoCurr }) });
        return send(200, { code: 'NOT_FOUND', success: false, message: 'Result is not found.', data: null });
      });
      return;
    }
    return send(404, { success: false, error: 'not_found' });
  });
  return new Promise((resolve) => server.listen(STUB_PORT, '127.0.0.1', () => resolve(server)));
}

const VALID_BODY = (over: Record<string, unknown> = {}) => ({
  roll: '123456', regNumber: '123456', semester: 4, examYear: 2026,
  captchaToken: 'stub-token-1', captchaAnswer: 'A1B2C', ...over
});

async function phase0() {
  console.log('\n[phase 0] static checks');
  const serverSrc = readFileSync('server.ts', 'utf-8');
  check('server has bteb-official routes', serverSrc.includes('/api/results/bteb-official/captcha') && serverSrc.includes('/api/results/bteb-official/curriculums') && serverSrc.includes("app.post('/api/results/bteb-official'"));
  check('server sends the selected curriculum code (diploma group, default 15)', serverSrc.includes('BTEB_OFFICIAL_DIPLOMA_CURRICULUM_CODES') && serverSrc.includes('BTEB_OFFICIAL_DEFAULT_CURRICULUM_CODE') && serverSrc.includes('curriculumCode: body.curriculumCode') && !serverSrc.includes("curriculumCode: '14'") && serverSrc.includes("Origin: 'https://result.bteb.gov.bd'"));
  check('server never logs regNumber/captchaAnswer', !serverSrc.split('\n').some(l => /console\.(log|warn|info|error)/.test(l) && (l.includes('regNo') || l.includes('captchaAnswer') || l.includes('regNumber'))));
  check('server never computes a CGPA for BTEB', !/cgpa\s*=.*\//.test(serverSrc) && serverSrc.includes('only the cgpa the board itself returns'));
  const screenSrc = readFileSync('src/components/screens/BTEBResultsScreen.tsx', 'utf-8');
  check('client has official native view', screenSrc.includes('official-bteb-native') && screenSrc.includes('BtebOfficialNativeResult'));
  check('client fetches captcha + posts lookup', screenSrc.includes('/api/results/bteb-official/captcha') && screenSrc.includes("apiFetch('/api/results/bteb-official'"));
  check('client has curriculum picker (default 15)', screenSrc.includes('officialCurriculumId') && screenSrc.includes('/api/results/bteb-official/curriculums') && screenSrc.includes('BTEB_OFFICIAL_DEFAULT_CURRICULUM_CODE'));
  check('client credits Official BTEB', screenSrc.includes('Official BTEB') && screenSrc.includes('result.bteb.gov.bd'));
  check('Result Zone native page untouched', screenSrc.includes('result-zone-native') && screenSrc.includes('ResultZoneNativeResult'));
}

async function phase1InvalidInputs(base: string) {
  console.log('\n[phase 1] invalid inputs → invalid_input, no result');
  const cases: Array<[string, Record<string, unknown>]> = [
    ['bad roll (5 digits)', VALID_BODY({ roll: '12345' })],
    ['bad reg (5 digits)', VALID_BODY({ regNumber: '12345' })],
    ['bad semester (9)', VALID_BODY({ semester: 9 })],
    ['bad year (1999)', VALID_BODY({ examYear: 1999 })],
    ['missing captchaToken', VALID_BODY({ captchaToken: '' })],
    ['missing captchaAnswer', VALID_BODY({ captchaAnswer: '' })],
    ['non-Diploma curriculumId', VALID_BODY({ curriculumId: '11' })],
    ['non-diploma code 17 (Army)', VALID_BODY({ curriculumId: '17' })]
  ];
  for (const [name, body] of cases) {
    const res = await req(base, '/api/results/bteb-official', { method: 'POST', body });
    check(`${name} → invalid_input`, res.status === 200 && res.data.available === false && res.data.reason === 'invalid_input' && !res.data.result, `got ${res.status} ${JSON.stringify(res.data).slice(0, 120)}`);
  }
}

async function phase2WrongCaptcha(base: string) {
  console.log('\n[phase 2] wrong captcha → captcha_invalid, no result');
  const res = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ captchaToken: 'nope', captchaAnswer: 'XXXXX' }) });
  check('wrong captcha (200) → captcha_invalid', res.status === 200 && res.data.available === false && res.data.reason === 'captcha_invalid' && !res.data.result, `got ${JSON.stringify(res.data).slice(0, 120)}`);
  const res403 = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ captchaAnswer: 'FORBIDDEN' }) });
  check('wrong captcha (403 + CAPTCHA_INVALID body) → captcha_invalid', res403.status === 200 && res403.data.available === false && res403.data.reason === 'captcha_invalid' && !res403.data.result, `got ${JSON.stringify(res403.data).slice(0, 120)}`);
}

async function phase3CaptchaAndCurriculums(base: string) {
  console.log('\n[phase 3] captcha + curriculums endpoints');
  const cap = await req(base, '/api/results/bteb-official/captcha');
  check('captcha returns image + token', cap.status === 200 && cap.data.success === true && typeof cap.data.image === 'string' && cap.data.image.startsWith('data:image/') && typeof cap.data.token === 'string' && cap.data.token.length > 0, `got ${JSON.stringify(cap.data).slice(0, 100)}`);
  const cur = await req(base, '/api/results/bteb-official/curriculums');
  const list = Array.isArray(cur.data.curriculums) ? cur.data.curriculums : [];
  const dip = list.find((c: Record<string, unknown>) => String(c.curriculumCode) === '15');
  check('curriculums contain plain Diploma-in-Engineering (code 15)', cur.status === 200 && cur.data.success === true && !!dip && String((dip as Record<string, unknown>).curriculumName) === 'Diploma-in-Engineering', `got ${JSON.stringify(cur.data).slice(0, 150)}`);
}

async function phase4ValidLookup(base: string) {
  console.log('\n[phase 4] valid sem-4 lookup → available:true, validated fields');
  const res = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY() });
  const r = res.data.result as Record<string, unknown> | undefined;
  check('valid lookup → available:true', res.status === 200 && res.data.available === true && !!r, `got ${JSON.stringify(res.data).slice(0, 150)}`);
  if (!r) return;
  check('roll + reg + semester echo the request', r.roll === '123456' && r.regNo === '123456' && (r.semester as Record<string, unknown>).semester === 4);
  check('curriculum is the plain diploma (code 15, default)', (r.curriculum as Record<string, unknown>).code === '15' && (r.curriculum as Record<string, unknown>).name === 'Diploma-in-Engineering', `got ${JSON.stringify(r.curriculum)}`);
  check('student + institute + technology present', r.studentName === 'Test Student' && ((r.semester as Record<string, unknown>).institute as Record<string, unknown>).name === 'Test Polytechnic Institute' && (r.technology as Record<string, unknown>).name === 'Computer Science and Technology');
  const sem = r.semester as Record<string, unknown>;
  check('3 subjects, sane marks/grades', Array.isArray(sem.subjects) && sem.subjects.length === 3 && (sem.subjects as Record<string, unknown>[]).every(s => typeof s.subjectCode === 'string' && typeof s.gradeLetter === 'string' && typeof s.totalMark === 'number'));
  check('semester GPA 3.50 from the board', sem.gpa === 3.50, `got ${sem.gpa}`);
  check('no CGPA on a non-final semester', sem.cgpa === undefined, `got ${sem.cgpa}`);
  check('marksVisible true', r.marksVisible === true);
}

async function phase5FinalSemester(base: string) {
  console.log('\n[phase 5] final sem-8 lookup → board CGPA verbatim, never computed');
  const res = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ semester: 8 }) });
  const r = res.data.result as Record<string, unknown> | undefined;
  const sem = r?.semester as Record<string, unknown> | undefined;
  check('sem-8 lookup → available:true', res.status === 200 && res.data.available === true && !!r, `got ${JSON.stringify(res.data).slice(0, 150)}`);
  check('board CGPA 3.43 returned verbatim (gpa1..gpa7 avg 3.50)', sem?.cgpa === 3.43, `got ${sem?.cgpa}`);
  check('GPA ladder gpa1..gpa7 present (7 entries)', Array.isArray(sem?.gpaBySemester) && (sem?.gpaBySemester as unknown[]).length === 7, `got ${JSON.stringify(sem?.gpaBySemester)}`);
}

async function phase6Tampered(base: string) {
  console.log('\n[phase 6] tampered upstream payloads → rejected, no result');
  const cases: Array<[string, number, string]> = [
    ['wrong roll echo', 5, 'not_found'],
    ['impossible marks (total > full)', 7, 'not_found'],
    ['impossible gradePoint (4.9)', 3, 'not_found'],
    ['two semester entries', 2, 'ambiguous']
  ];
  for (const [name, semester, reason] of cases) {
    const res = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ semester }) });
    check(`${name} → ${reason}`, res.status === 200 && res.data.available === false && res.data.reason === reason && !res.data.result, `got ${JSON.stringify(res.data).slice(0, 120)}`);
  }
  // Wrong curriculum (code 11) is keyed to semester 6 in the stub.
  const res6 = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ semester: 6 }) });
  check('wrong curriculum (code 11) → not_found', res6.status === 200 && res6.data.available === false && res6.data.reason === 'not_found' && !res6.data.result, `got ${JSON.stringify(res6.data).slice(0, 120)}`);
  // Curriculum echo: a response for another curriculum must be
  // rejected, and an explicit Naval (14) request must validate when
  // the response really is 14.
  const res1 = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ semester: 1 }) });
  check('curriculum mismatch (answered 14, asked 15) → not_found', res1.status === 200 && res1.data.available === false && res1.data.reason === 'not_found' && !res1.data.result, `got ${JSON.stringify(res1.data).slice(0, 120)}`);
  const res14 = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ curriculumId: '14' }) });
  const r14 = res14.data.result as Record<string, unknown> | undefined;
  check('explicit Naval (14) lookup validates when the response is 14', res14.status === 200 && res14.data.available === true && !!r14 && (r14.curriculum as Record<string, unknown>).code === '14' && String((r14.curriculum as Record<string, unknown>).name).includes('Naval'), `got ${JSON.stringify(res14.data).slice(0, 150)}`);
}

async function phase7NotFound(base: string) {
  console.log('\n[phase 7] unknown roll → not_found, no result');
  const res = await req(base, '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ roll: '999999', regNumber: '999999' }) });
  check('unknown roll → not_found', res.status === 200 && res.data.available === false && res.data.reason === 'not_found' && !res.data.result, `got ${JSON.stringify(res.data).slice(0, 120)}`);
}

async function phase8Bundle() {
  console.log('\n[phase 8] built bundle markers');
  execSync('npm run build', { stdio: 'ignore', timeout: 180_000 });
  const dir = 'dist/assets';
  const files = readdirSync(dir).filter(f => /^index-.*\.js$/.test(f));
  check('built bundle exists', files.length > 0);
  if (files.length === 0) return;
  const bundle = readFileSync(`${dir}/${files[0]}`, 'utf-8');
  check('bundle has official native view', bundle.includes('official-bteb-native'));
  check('bundle has bteb-official endpoints', bundle.includes('/api/results/bteb-official'));
  check('bundle keeps Result Zone native view', bundle.includes('result-zone-native'));
  check('bundle has Official BTEB credit', bundle.includes('Official BTEB'));
}

async function main() {
  try { execSync('fuser -k 3100/tcp 3101/tcp 3102/tcp 3103/tcp 3104/tcp', { stdio: 'ignore' }); } catch { /* ports were free */ }
  try { execSync(`fuser -k ${STUB_PORT}/tcp`, { stdio: 'ignore' }); } catch { /* free */ }
  await new Promise(r => setTimeout(r, 1000));
  const storeBackup = `/tmp/v1058-store-${Date.now()}.json`;
  const adminsBackup = `/tmp/v1058-admins-${Date.now()}.json`;
  const storeExisted = existsSync(STORE);
  const adminsExisted = existsSync(ADMINS);
  const storeMd5Before = storeExisted ? md5(STORE) : '';
  const adminsMd5Before = adminsExisted ? md5(ADMINS) : '';
  if (storeExisted) copyFileSync(STORE, storeBackup);
  if (adminsExisted) copyFileSync(ADMINS, adminsBackup);
  console.log(`store backup: ${storeMd5Before} admins backup: ${adminsMd5Before}`);

  const stub = await startStub();
  try {
    phase0();
    execSync('npx tsc --noEmit', { stdio: 'ignore', timeout: 180_000 });
    check('tsc --noEmit clean', true);

    // Baseline: direct stub upstream, proxy disabled.
    const boot = await bootServer(3100, { BTEB_OFFICIAL_BASE_URL: STUB_BASE, BTEB_OFFICIAL_PROXY_URL: '' });
    check('test server booted (direct stub)', boot.ready, boot.log().slice(-500));
    if (boot.ready) {
      await phase1InvalidInputs('http://127.0.0.1:3100');
      await phase2WrongCaptcha('http://127.0.0.1:3100');
      await phase3CaptchaAndCurriculums('http://127.0.0.1:3100');
      await phase4ValidLookup('http://127.0.0.1:3100');
      await phase5FinalSemester('http://127.0.0.1:3100');
      await phase6Tampered('http://127.0.0.1:3100');
      await phase7NotFound('http://127.0.0.1:3100');
    }
    await killServer(boot.server, 3100);

    // Direct dead + stub as proxy: the fallback path.
    const bootP = await bootServer(3101, { BTEB_OFFICIAL_BASE_URL: 'http://127.0.0.1:9', BTEB_OFFICIAL_PROXY_URL: STUB_BASE });
    check('test server booted (proxy stub)', bootP.ready, bootP.log().slice(-500));
    if (bootP.ready) {
      console.log('\n[phase 9] direct dead + proxy live → fallback works');
      const cap = await req('http://127.0.0.1:3101', '/api/results/bteb-official/captcha');
      check('captcha via proxy fallback', cap.status === 200 && cap.data.success === true && typeof cap.data.image === 'string' && cap.data.image.startsWith('data:image/'), `got ${JSON.stringify(cap.data).slice(0, 100)}`);
      const res = await req('http://127.0.0.1:3101', '/api/results/bteb-official', { method: 'POST', body: VALID_BODY() });
      check('lookup via proxy fallback → available:true', res.status === 200 && res.data.available === true && res.data.result?.roll === '123456', `got ${JSON.stringify(res.data).slice(0, 150)}`);
      const bad = await req('http://127.0.0.1:3101', '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ captchaToken: 'nope' }) });
      check('wrong captcha via proxy → captcha_invalid', bad.status === 200 && bad.data.available === false && bad.data.reason === 'captcha_invalid', `got ${JSON.stringify(bad.data).slice(0, 120)}`);
    }
    await killServer(bootP.server, 3101);

    // Both dead → upstream_unavailable.
    const bootD = await bootServer(3102, { BTEB_OFFICIAL_BASE_URL: 'http://127.0.0.1:9', BTEB_OFFICIAL_PROXY_URL: '' });
    check('test server booted (both dead)', bootD.ready, bootD.log().slice(-500));
    if (bootD.ready) {
      console.log('\n[phase 10] both upstreams dead → upstream_unavailable');
      const cap = await req('http://127.0.0.1:3102', '/api/results/bteb-official/captcha');
      check('captcha both dead → upstream_unavailable', cap.status === 200 && cap.data.success === false && cap.data.error === 'upstream_unavailable', `got ${JSON.stringify(cap.data).slice(0, 100)}`);
      const res = await req('http://127.0.0.1:3102', '/api/results/bteb-official', { method: 'POST', body: VALID_BODY() });
      check('lookup both dead → upstream_unavailable', res.status === 200 && res.data.available === false && res.data.reason === 'upstream_unavailable', `got ${JSON.stringify(res.data).slice(0, 120)}`);
    }
    await killServer(bootD.server, 3102);

    // Live smoke: direct dead + the REAL Worker proxy. A FAKE captcha
    // token can only ever return CAPTCHA_INVALID (or INVALID_INPUT) —
    // never a result — so no real student data is involved.
    // NOTE (2026-12-02): the Worker POST /result HANGS (>45s, curl
    // timed out) while the Worker GETs (captcha, curriculums) work and
    // a DIRECT portal POST answers in ~1.4s — so the live POST is
    // proven through the DIRECT path below (boot 3104), not the proxy.
    // The Worker POST hang is a Worker-side fix for the parent.
    const bootL = await bootServer(3103, { BTEB_OFFICIAL_BASE_URL: 'http://127.0.0.1:9', BTEB_OFFICIAL_PROXY_URL: REAL_PROXY });
    check('test server booted (real proxy)', bootL.ready, bootL.log().slice(-500));
    if (bootL.ready) {
      console.log('\n[phase 11] live smoke: real Worker proxy GETs (fake captcha only)');
      const cap = await req('http://127.0.0.1:3103', '/api/results/bteb-official/captcha');
      check('live captcha via real proxy → image + token', cap.status === 200 && cap.data.success === true && typeof cap.data.image === 'string' && cap.data.image.startsWith('data:image/') && typeof cap.data.token === 'string' && cap.data.token.length > 0, `got ${JSON.stringify(cap.data).slice(0, 100)}`);
      const cur = await req('http://127.0.0.1:3103', '/api/results/bteb-official/curriculums');
      const list = Array.isArray(cur.data.curriculums) ? cur.data.curriculums : [];
      check('live curriculums via real proxy contain plain Diploma (code 15)', cur.status === 200 && cur.data.success === true && list.some((c: Record<string, unknown>) => String(c.curriculumCode) === '15' && String(c.curriculumName) === 'Diploma-in-Engineering'), `got ${JSON.stringify(cur.data).slice(0, 150)}`);
    }
    await killServer(bootL.server, 3103);

    // Live POST, direct to the real portal (no proxy): a FAKE captcha
    // must return CAPTCHA_INVALID — proving the server's live POST
    // path, envelope parsing and reason mapping end to end.
    const bootD2 = await bootServer(3104, { BTEB_OFFICIAL_BASE_URL: 'https://result.bteb.gov.bd', BTEB_OFFICIAL_PROXY_URL: '' });
    check('test server booted (live direct)', bootD2.ready, bootD2.log().slice(-500));
    if (bootD2.ready) {
      console.log('\n[phase 12] live smoke: direct POST to the real portal (fake captcha only)');
      const bad = await req('http://127.0.0.1:3104', '/api/results/bteb-official', { method: 'POST', body: VALID_BODY({ captchaToken: 'fake-token', captchaAnswer: 'XXXXX' }) });
      check('live direct POST with fake captcha → captcha_invalid', bad.status === 200 && bad.data.available === false && bad.data.reason === 'captcha_invalid' && !bad.data.result, `got ${JSON.stringify(bad.data).slice(0, 120)}`);
    }
    await killServer(bootD2.server, 3104);

    await phase8Bundle();
  } finally {
    try { stub.close(); } catch { /* already closed */ }
    try { execSync(`fuser -k ${STUB_PORT}/tcp`, { stdio: 'ignore' }); } catch { /* free */ }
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
