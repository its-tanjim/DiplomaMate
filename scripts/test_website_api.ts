// Website-API connection harness — the website (www.diplomamate.online)
// must read Booklists, Polytechnics and Results from the app API, with the
// built-in static files as fallback, so the sections update with the app.
//
// The problem (2026-12-07): the website was a static site. Booklists read
// website/data/syllabusData.js (last changed Nov 28), Polytechnics read
// website/data/polytechnics.js (same), Results only linked out to BTEB
// Result Zone / Official BTEB, and CGPA is a calculator with no data.
// App/catalog edits never reached any of them.
//
// The fix:
//  A. Booklists: subjects come from GET /api/catalog/subjects (the same
//     catalogue the app reads); the technology picker comes from
//     GET /api/catalog/coverage (all 19 canonical technologies — the
//     static file only had 15). Static SYLLABUS_DATA stays as the instant
//     + offline fallback. Website short ids (cst, et, ...) are NOT valid
//     API inputs (live check: technology=et returned 0 rows although
//     Electrical 2022 has 50 records) — the site maps them through the
//     BTEB department code, the same table the server uses.
//  B. Polytechnics: new public GET /api/polytechnics serves the 54
//     institutes from the committed data/polytechnics.json (extracted
//     from website/data/polytechnics.js); the .js file stays as fallback.
//  C. Results: the roll button now calls GET /api/results/gazette and
//     renders the gazette result inline (per-semester GPA/status +
//     referred subject codes only — never guessed names); Result Zone /
//     Official BTEB stay as links below. Fail-closed: an unknown roll
//     shows "not found", never a made-up result.
//
// This harness is static (no server boot): it pins the wiring and the
// data parity. Live endpoint checks run after deploy (curl).
//
// Run: npx tsx scripts/test_website_api.ts (exit 0 = all green).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
function read(rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

// --- A. Polytechnics data parity: JSON == the website .js file ----------
const jsFile = read('website/data/polytechnics.js');
const jsMatch = jsFile.match(/const POLYTECHNIC_DATA = (\[.*\]);/s);
check('website polytechnics.js parses', !!jsMatch);
const jsList = jsMatch ? (JSON.parse(jsMatch[1]) as any[]) : [];
const jsonFile = JSON.parse(read('data/polytechnics.json')) as { institutes: any[] };
const jsonList = jsonFile.institutes;
check('polytechnics.json has 54 institutes', jsonList.length === 54, `(got ${jsonList.length})`);
check('website .js has 54 institutes', jsList.length === 54, `(got ${jsList.length})`);
const key = (x: any) => `${x.name}::${x.eiin}`;
const jsKeys = new Set(jsList.map(key));
const jsonKeys = new Set(jsonList.map(key));
check(
  'JSON names+EIINs match the .js file exactly',
  jsKeys.size === jsonKeys.size && [...jsKeys].every((k) => jsonKeys.has(k))
);
check(
  'every JSON institute has district + division + code',
  jsonList.every((x) => x.district && x.division && x.code)
);

// --- B. Server: the new endpoint exists ----------------------------------
const server = read('server.ts');
check("server has GET /api/polytechnics", server.includes("app.get('/api/polytechnics'"));
check(
  'endpoint reads data/polytechnics.json',
  server.includes("path.join(DATA_DIR, 'polytechnics.json')")
);
check(
  'endpoint returns count + institutes',
  server.includes('count: polytechnicsDirectory.length') &&
    server.includes('institutes: polytechnicsDirectory')
);
check("server has GET /api/catalog/subjects", server.includes("app.get('/api/catalog/subjects'"));
check("server has GET /api/catalog/coverage", server.includes("app.get('/api/catalog/coverage'"));
check("server has GET /api/results/gazette", server.includes("app.get('/api/results/gazette'"));

// --- C. Website fetches the API (with static fallbacks) ------------------
const site = read('website/index.html');
check('site fetches /api/catalog/subjects', site.includes("fetch(API + '/api/catalog/subjects?technology='"));
check('site fetches /api/catalog/coverage', site.includes("fetch(API + '/api/catalog/coverage'"));
check('site fetches /api/polytechnics', site.includes("fetch(API + '/api/polytechnics'"));
check('site fetches /api/results/gazette', site.includes("fetch(API + '/api/results/gazette?roll='"));
check('site keeps SYLLABUS_DATA fallback', site.includes('SYLLABUS_DATA') && site.includes('sylSubjects()'));
check('site keeps POLYTECHNIC_DATA fallback', site.includes('POLYTECHNIC_DATA') && site.includes('polyList()'));
check('site renders gazette result inline', site.includes('renderRollResult(j.data)'));
check(
  'roll button no longer opens Result Zone directly',
  !site.includes("window.open('https://btebresultszone.com/results/'")
);
check('Result Zone stays as a link under the result', site.includes('Also check on BTEB Result Zone'));

// --- D. Dept-code map: website map == server map -------------------------
const starter = read('src/data/starterSubjectCatalog.ts');
function parseDeptMap(src: string): Record<string, string> {
  const m: Record<string, string> = {};
  const re = /'(\d+)':\s*'(tech_[a-z0-9_]+)'/g;
  let hit: RegExpExecArray | null;
  while ((hit = re.exec(src))) m[hit[1]] = hit[2];
  return m;
}
const serverMap = parseDeptMap(starter);
const siteMap = parseDeptMap(site);
check('server dept-code map has 20 codes', Object.keys(serverMap).length === 20, `(got ${Object.keys(serverMap).length})`);
check('website dept-code map has 20 codes', Object.keys(siteMap).length === 20, `(got ${Object.keys(siteMap).length})`);
check(
  'website map agrees with the server map on every code',
  Object.keys(siteMap).every((c) => serverMap[c] === siteMap[c])
);
// Every static technology id must map to a canonical API key.
const syllabusFile = read('website/data/syllabusData.js');
const staticIds = [...syllabusFile.matchAll(/"id": "([a-z]+)",\s*\n\s*"code": "(\d+)"/g)].map((m) => ({
  id: m[1],
  code: m[2]
}));
check('static file has 15 technologies', staticIds.length === 15, `(got ${staticIds.length})`);
check(
  'every static tech maps to a canonical API key',
  staticIds.every((t) => (siteMap[t.code] || '').startsWith('tech_')),
  staticIds.filter((t) => !(siteMap[t.code] || '').startsWith('tech_')).map((t) => t.id).join(',')
);
check(
  'default booklist tech is the canonical key',
  site.includes("var syl = { reg: '2022', tech: 'tech_cst', sem: 4 };")
);
check('live subject fetch has a race guard', site.includes('var sylReq = 0;') && site.includes('if (myReq !== sylReq) return;'));
check('live result fetch has a race guard', site.includes('var rollReq = 0;') && site.includes('if (myReq !== rollReq) return;'));

console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
if (fail > 0) process.exit(1);
