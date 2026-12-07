// v1.0.80 harness — dark mode (Appearance: Dark) must not make any
// background/text pair unreadable.
//
// Root causes, all verified in source before the fix:
//  1. bg-slate-700/800/900 are used as always-dark fills (dark buttons,
//     the Reminders category segment, the routine day-count badge, the
//     admin lock toggle) with white/light text. The slate remap turns
//     those fills near-white in dark mode (white text on a near-white
//     fill). Fixed with unlayered [data-theme="dark"] overrides in
//     index.css that restore real dark fills (+ hover variants).
//  2. Modal overlays used bg-slate-900/60 and bg-slate-950/50 — in dark
//     mode those become a milky light veil. Switched to bg-black/*,
//     which is dark in both themes (Modal.tsx already used bg-black/60).
//  3. The Google button (WelcomeScreen) is a white button whose text
//     was text-slate-700 — the remap turns it near-white in dark mode
//     (white-on-white). It now uses fixed dark text + a fixed light
//     hover, like the skip links in App.tsx.
//  4. Pale tint containers (bg-blue-50 etc.) held theme-aware text
//     (text-text-primary / text-slate-600/700/800) — near-white text on
//     a pale tint in dark mode. Those containers now use fixed dark
//     text (the light-mode token values, so light mode is unchanged),
//     the same pattern the alert boxes already used (text-rose-800).
//
// Deliberately NOT changed: the BTEB result PNG export node (off-screen
// html2canvas node, fixed white by design), the hero translucent white
// overlays (on the blue hero, fine in both themes), the toggle knob and
// the language check badge (white on blue, fine), and the -50 tints
// themselves (chips with fixed -800 text are contrast-passing by design).
//
// Run: npx tsx scripts/test_v1080.ts (exit 0 = all green).
import { readFileSync, readdirSync } from 'node:fs';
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
function allTsx(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.tsx')) out.push(read(rel));
    }
  };
  walk('src');
  return out;
}

// --- WCAG contrast math (relative luminance + ratio) --------------------
function luminance(hex: string): number {
  const c = hex.replace('#', '');
  const rgb = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function ratio(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}
function checkRatio(name: string, fg: string, bg: string, min = 4.5) {
  const r = ratio(fg, bg);
  check(`${name} ${fg} on ${bg} = ${r.toFixed(2)}:1`, r >= min, `(got ${r.toFixed(2)}:1)`);
}

// --- A. Dark-fill overrides in index.css ---------------------------------
const css = read('src/index.css');
check('css: dark override bg-slate-700 -> #333333', css.includes('[data-theme="dark"] .bg-slate-700 {\n  background-color: #333333;'));
check('css: dark override bg-slate-800 -> #262626', css.includes('[data-theme="dark"] .bg-slate-800 {\n  background-color: #262626;'));
check('css: dark override bg-slate-900 -> #292929', css.includes('[data-theme="dark"] .bg-slate-900 {\n  background-color: #292929;'));
check('css: dark override hover:bg-slate-700', css.includes('[data-theme="dark"] .hover\\:bg-slate-700:hover'));
check('css: dark override hover:bg-slate-800', css.includes('[data-theme="dark"] .hover\\:bg-slate-800:hover'));
check('css: dark override hover:bg-slate-900', css.includes('[data-theme="dark"] .hover\\:bg-slate-900:hover'));

// --- B. No slate overlays left -------------------------------------------
const sources = allTsx();
const joined = sources.join('\n');
check('no bg-slate-900/60 overlays left', !joined.includes('bg-slate-900/60'));
check('no bg-slate-950/50 overlays left', !joined.includes('bg-slate-950/50'));
check('no bg-slate-950/80 overlays left', !joined.includes('bg-slate-950/80'));
check('overlays use bg-black/*', (joined.match(/bg-black\/\d+/g) || []).length >= 19);

// --- C. White button + skip links keep dark text -------------------------
const welcome = read('src/components/screens/WelcomeScreen.tsx');
check('Google button: fixed dark text', welcome.includes('bg-white border border-slate-300 hover:bg-[#f5f5f5] text-[#292929]'));
check('Google button: no text-slate-700 left on it', !/bg-white[^"]*text-slate-700/.test(welcome));
const app = read('src/App.tsx');
check('skip links: fixed dark text (x2)', (app.match(/focus:bg-white focus:text-\[#292929\]/g) || []).length === 2);
check('skip links: no focus:text-slate-900 left', !app.includes('focus:text-slate-900'));

// --- D. Tint containers use fixed dark text ------------------------------
const home = read('src/components/screens/HomeScreen.tsx');
check('Home class-starting card: fixed dark title+body', home.includes("text-sm font-bold text-[#292929]") && home.includes('text-xs text-[#626262] mt-0.5'));
const gate = read('src/components/ProfileSetupGate.tsx');
check('Profile gate info bar: fixed dark text', gate.includes('text-xs font-bold text-[#292929]') && gate.includes('text-[11px] text-[#626262] mt-0.5'));
const semester = read('src/components/screens/SemesterScreen.tsx');
check('Semester min-pass card: fixed dark text', semester.includes('text-[#626262]') && semester.includes('font-bold text-[#292929] block'));
const captain = read('src/components/screens/CaptainVerificationScreen.tsx');
check('Captain endorsement box: fixed dark teal + greys', captain.includes('font-bold text-[#0f766e]') && captain.includes('<div className="text-[#626262]">') && captain.includes('italic text-[#6b6b6b]'));
const catalog = read('src/components/common/CatalogSubjectSelect.tsx');
check('Catalog selected row: fixed dark subject name', catalog.includes('text-xs sm:text-sm font-bold text-[#292929]'));
const shift = read('src/components/common/ShiftScheduleConfigModal.tsx');
check('Shift edited-period label: fixed dark text', shift.includes('text-xs font-semibold text-[#292929]'));

// --- E. The fixed pairs actually pass WCAG AA (4.5:1) --------------------
checkRatio('dark button', '#ffffff', '#292929');
checkRatio('dark button hover', '#ffffff', '#333333');
checkRatio('Google button', '#292929', '#ffffff');
checkRatio('theme text on dark surface', '#f2f2f2', '#1e1e1e');
checkRatio('theme secondary on dark surface', '#bdbdbd', '#1e1e1e');
checkRatio('fixed dark title on blue-50', '#292929', '#ebf3ff');
checkRatio('fixed dark body on blue-50', '#626262', '#ebf3ff');
checkRatio('fixed teal title on teal-50', '#0f766e', '#f0fdfa');
checkRatio('fixed grey body on teal-50', '#626262', '#f0fdfa');
checkRatio('day-badge text on restored slate-700', '#8fbcff', '#333333');

// --- F. Sanity: the OLD broken pairs really did fail ----------------------
check('old pair white-on-near-white fails', ratio('#ffffff', '#f2f2f2') < 4.5, `(got ${ratio('#ffffff', '#f2f2f2').toFixed(2)}:1)`);
check('old pair dark-on-dark-surface fails', ratio('#292929', '#1e1e1e') < 4.5, `(got ${ratio('#292929', '#1e1e1e').toFixed(2)}:1)`);
check('old pair near-white text on pale blue fails', ratio('#f2f2f2', '#ebf3ff') < 4.5, `(got ${ratio('#f2f2f2', '#ebf3ff').toFixed(2)}:1)`);

console.log(`\n${pass} passed, ${fail} failed${fail ? ` — ${failures.join(', ')}` : ''}`);
if (fail > 0) process.exit(1);
