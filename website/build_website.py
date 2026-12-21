#!/usr/bin/env python3
"""Build the www.diplomamate.online static site into website-dist/.

Phase 0 (2026-12-20): www moves from a single-HTML embedded Worker to
Workers Static Assets so /privacy, /terms, /delete-account, /faq and a
true 404 exist as real URLs. Legal text is extracted at build time from
the app's own screens (single source of truth — edit the screens, not
the generated pages). Data files are copied with content-hashed names
and lazy-loaded by index.html. Images are generated from
public/diploma-mate-logo.png.

Run:  python3 website/build_website.py
Then: python3 ~/workspace/custom-connectors/custom.cloudflare/bin/deploy_assets_worker.py \
        deploy --dist website-dist --worker diplomamate-website --not-found-handling 404-page
"""
import hashlib
import html as htmlmod
import json
import shutil
import subprocess
import sys
import time
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "website"
DIST = ROOT / "website-dist"
BASE = "https://www.diplomamate.online"
TODAY = date.today().isoformat()

# ---------------------------------------------------------------- legal data

def extract_tsx_consts(tsx_path, names):
    """Extract top-level `const NAME = {...}` object literals via node."""
    node_code = r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[1], 'utf8');
const names = JSON.parse(process.argv[2]);
function extract(name){
  const m = src.match(new RegExp('const ' + name + '\\b[^=]*='));
  if (!m) throw new Error('const not found: ' + name);
  let i = src.indexOf('{', m.index + m[0].length);
  let depth = 0, inStr = null, esc = false;
  for (let j = i; j < src.length; j++){
    const c = src[j];
    if (inStr){
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
    } else if (c === "'" || c === '"' || c === '`') inStr = c;
    else if (c === '{') depth++;
    else if (c === '}'){ depth--; if (depth === 0) return src.slice(i, j + 1); }
  }
  throw new Error('unbalanced: ' + name);
}
const out = {};
for (const n of names) out[n] = eval('(' + extract(n) + ')');
process.stdout.write(JSON.stringify(out));
"""
    r = subprocess.run(
        ["node", "-e", node_code, str(tsx_path), json.dumps(names)],
        capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"legal extraction failed for {tsx_path}:\n{r.stderr[:2000]}")
    return json.loads(r.stdout)


# ------------------------------------------------------------------- styling

CSS = """
:root{--primary:#0066cc;--primary-dark:#0058b0;--tint:#e8f1fc;--ink:#000;--muted:#636366;--line:#e5e5ea;--bg:#f2f2f7;--card:#fff;--destructive:#c4001a;--green:#1faa59;--radius:18px}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",Inter,"Noto Sans Bengali",sans-serif;color:var(--ink);background:var(--bg);line-height:1.65;font-size:16.5px}
a{color:var(--primary);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:860px;margin:0 auto;padding:0 20px}
:focus-visible{outline:2px solid var(--primary);outline-offset:2px;border-radius:6px}
.skip-link{position:absolute;left:-9999px;top:0;background:var(--primary);color:#fff;padding:10px 16px;z-index:100;border-radius:0 0 10px 0;font-weight:700}
.skip-link:focus{left:0}
header{position:sticky;top:0;z-index:50;background:rgba(242,242,247,.88);-webkit-backdrop-filter:blur(20px);backdrop-filter:blur(20px);border-bottom:1px solid var(--line)}
.header-in{display:flex;align-items:center;justify-content:space-between;min-height:64px;gap:12px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:10px;font-weight:800;font-size:19px;color:var(--ink)}
.brand img{width:36px;height:36px;border-radius:9px;object-fit:cover}
nav{display:flex;gap:14px;align-items:center;flex-wrap:wrap}
nav a{color:var(--muted);font-weight:600;font-size:14.5px;padding:12px 2px}
nav a[aria-current="page"]{color:var(--ink);font-weight:800}
p a,.crumb a{text-decoration:underline;text-underline-offset:2px}
nav a:hover{color:var(--ink);text-decoration:none}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:var(--primary);color:#fff;font-weight:700;padding:11px 20px;min-height:44px;border-radius:14px;border:0;cursor:pointer;font-size:15.5px;text-align:center}
.btn:hover{background:var(--primary-dark);text-decoration:none}
.btn[disabled]{opacity:.55;cursor:wait}
.btn.danger{background:var(--destructive)}
.btn.danger:hover{background:#a30015}
main{padding:28px 0 48px}
.crumb{font-size:13.5px;color:var(--muted);margin-bottom:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:22px;padding:26px 24px}
h1{font-size:28px;font-weight:800;line-height:1.2;margin-bottom:6px}
.updated{color:var(--muted);font-size:13.5px;margin-bottom:18px}
h2{font-size:18px;font-weight:750;margin:24px 0 8px}
p{margin-bottom:10px}
.lang-toggle{display:inline-flex;background:var(--line);border-radius:10px;padding:2px;margin-bottom:18px}
.lang-toggle button{font:inherit;font-size:14px;font-weight:700;padding:7px 16px;border:0;background:transparent;color:var(--ink);cursor:pointer;border-radius:8px;min-height:44px}
.lang-toggle button.on{background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.18)}
.storage-box{background:var(--tint);border:1px solid #c7def7;border-radius:14px;padding:16px 18px;margin:18px 0}
.storage-box h2{margin-top:0;font-size:16px;color:var(--primary-dark)}
.info-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin:18px 0}
@media(max-width:640px){.info-grid{grid-template-columns:1fr}}
.info-box{border:1px solid var(--line);border-radius:14px;padding:16px 18px}
.info-box h2{margin-top:0;font-size:16px}
.warn-box{background:#fdf0f2;border:1px solid #f5c2cb;border-radius:14px;padding:14px 18px;margin:18px 0}
form label{display:block;font-size:13.5px;font-weight:700;color:var(--muted);margin:14px 0 6px}
form input,form textarea{width:100%;font:inherit;font-size:15.5px;color:var(--ink);background:#fff;border:1px solid #d1d1d6;border-radius:10px;padding:11px 12px;min-height:46px}
form input:focus,form textarea:focus{outline:2px solid var(--primary);outline-offset:1px;border-color:var(--primary)}
.toggle-link{display:inline-block;margin-top:14px;font-size:14.5px;font-weight:600;cursor:pointer;background:none;border:0;color:var(--primary);padding:6px 0;font:inherit}
.err-box{display:none;background:#fdf0f2;border:1px solid #f5c2cb;color:var(--destructive);border-radius:12px;padding:12px 16px;margin-top:16px;font-weight:600}
.ok-box{background:#eaf7f0;border:1px solid #bfe8d2;border-radius:14px;padding:18px;margin-top:18px}
.ok-box h2{margin-top:0;color:#0d7a3e}
.faq details{border:1px solid var(--line);border-radius:14px;padding:14px 18px;margin-bottom:10px;background:#fff}
.faq summary{font-weight:700;cursor:pointer;font-size:16px}
.faq details p{margin-top:8px;color:#222}
footer{border-top:1px solid var(--line);padding:28px 0 40px;margin-top:8px}
.foot-cols{display:flex;gap:32px;flex-wrap:wrap}
.foot-cols h2{font-size:15px;margin-bottom:10px}
@media (prefers-reduced-motion: reduce){*,*::before,*::after{transition:none !important;animation:none !important}}
.foot-cols a{display:block;color:var(--muted);font-weight:600;font-size:14.5px;padding:11px 0}
.foot-bottom{margin-top:22px;color:var(--muted);font-size:13.5px;display:flex;gap:16px;flex-wrap:wrap;justify-content:space-between}
.big404{font-size:72px;font-weight:800;color:var(--primary);line-height:1}
.header-actions{display:flex;align-items:center;gap:8px}
.lang-btn{min-height:44px;padding:8px 14px;border-radius:12px;border:1px solid var(--line);background:#fff;color:var(--primary);font-weight:700;font-size:14px;cursor:pointer;font:inherit}
.lang-btn:hover{background:var(--tint,#eaf3fd)}
.nav-more{position:relative;display:inline-flex}
.nav-more-btn{display:inline-flex;align-items:center;gap:4px;min-height:44px;padding:12px 4px;background:none;border:0;font:inherit;font-weight:600;font-size:14.5px;color:var(--muted);cursor:pointer}
.nav-menu{position:absolute;top:calc(100% + 6px);right:0;min-width:180px;background:#fff;border:1px solid var(--line);border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.14);padding:6px;z-index:70}
.nav-menu a{display:flex;align-items:center;min-height:44px;padding:10px 12px;border-radius:10px}
.nav-menu a:hover{background:var(--tint,#eaf3fd)}
body[data-lang="bn"] .bn-line{display:none}
"""

NAV = """<header><div class="wrap header-in">
<a class="brand" href="/"><img src="/icons/logo-72.png" alt="DiplomaMate logo" width="36" height="36">DiplomaMate</a>
<nav aria-label="Main">
<a href="/" data-bn="হোম">Home</a><a href="/booklists/" data-bn="বইয়ের তালিকা">Booklists</a><a href="/cgpa/" data-bn="সিজিপিএ">CGPA</a><a href="/results/" data-bn="রেজাল্ট">Results</a><a href="/polytechnics/" data-bn="পলিটেকনিক">Polytechnics</a>
<span class="nav-more"><button type="button" class="nav-more-btn" id="navMoreBtn" aria-haspopup="true" aria-expanded="false"><span data-bn="আরও">More</span><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></button><span class="nav-menu" id="navMenu" hidden><a href="/#notices" data-bn="নোটিশ">Notices</a><a href="/#download" data-bn="ডাউনলোড">Download</a><a href="/faq" data-bn="জিজ্ঞাসা">FAQ</a></span></span>
</nav>
<div class="header-actions"><button type="button" class="lang-btn" data-lang-toggle aria-label="Switch language / ভাষা বদলান">বাংলা</button><a class="btn" href="https://app.diplomamate.online/" data-bn="অ্যাপ খুলুন">Open App</a></div>
</div></header>"""

FOOTER = """<footer><div class="wrap">
<div class="foot-cols">
<div><h2>DiplomaMate</h2><p style="color:var(--muted);font-size:14.5px;max-width:320px" data-bn="বাংলাদেশের BTEB ডিপ্লোমা ইন ইঞ্জিনিয়ারিং শিক্ষার্থীদের জন্য অল-ইন-ওয়ান অ্যাপ।">The all-in-one app for BTEB Diploma in Engineering students in Bangladesh.</p>
<p style="color:var(--muted);font-size:14.5px;margin-top:8px" data-bn-html="পরিচালনায়: Tanjim Khan<br>যোগাযোগ: <a href=&quot;mailto:its.tanjim.06@gmail.com&quot; style=&quot;display:inline;padding:0&quot;>its.tanjim.06@gmail.com</a>">Operated by Tanjim Khan<br>Contact: <a href="mailto:its.tanjim.06@gmail.com" style="display:inline;padding:0">its.tanjim.06@gmail.com</a></p></div>
<div><h2 data-bn="অ্যাপ">App</h2><a href="https://app.diplomamate.online/" data-bn="ওয়েব অ্যাপ খুলুন">Open Web App</a><a href="/#download" data-bn="APK ডাউনলোড করুন">Download APK</a><a href="/faq" data-bn="জিজ্ঞাসা">FAQ</a></div>
<div><h2 data-bn="টুলস">Tools</h2><a href="/booklists/" data-bn="বইয়ের তালিকা">Booklists</a><a href="/cgpa/" data-bn="সিজিপিএ ক্যালকুলেটর">CGPA Calculator</a><a href="/results/" data-bn="রেজাল্ট দেখুন">Check Results</a><a href="/polytechnics/" data-bn="সরকারি পলিটেকনিক">Government Polytechnics</a></div>
<div><h2 data-bn="আইনি">Legal</h2><a href="/privacy" data-bn="গোপনীয়তা নীতি">Privacy Policy</a><a href="/terms" data-bn="সেবার শর্তাবলি">Terms of Service</a><a href="/delete-account" data-bn="আমার অ্যাকাউন্ট মুছুন">Delete My Account</a></div>
</div>
<div class="foot-bottom"><span data-bn="© ২০২৬ DiplomaMate। সর্বস্বত্ব সংরক্ষিত।">&copy; 2026 DiplomaMate. All rights reserved.</span><span data-bn="রেজাল্ট: BTEB Official Gazette · BTEB Result Zone · Official BTEB">Results: BTEB Official Gazette &middot; BTEB Result Zone &middot; Official BTEB</span></div>
</div></footer>"""

def _load_i18n_js():
    src = (SITE / "index.html").read_text(encoding="utf-8")
    start = src.index("<script>\n/* UX-2")
    end = src.index("<script>\n/* Static data (TECHNOLOGIES_DATA")
    js = src[start:end]
    js = js.replace("document.dispatchEvent(new CustomEvent('dm-lang', {detail:{lang:lang}}));",
                    "document.dispatchEvent(new CustomEvent('dm-lang', {detail:{lang:lang}}));\n    if (!window.__dmSyncing && typeof setLang === 'function'){ window.__dmSyncing = true; setLang(lang); window.__dmSyncing = false; }")
    return js


I18N_JS = _load_i18n_js()

LANG_JS = """<script>
function setLang(l){
  document.documentElement.lang = l === 'bn' ? 'bn' : 'en';
  document.querySelectorAll('[data-lang-block]').forEach(function(el){
    el.hidden = el.getAttribute('data-lang-block') !== l;
  });
  document.querySelectorAll('.lang-toggle button').forEach(function(b){
    b.classList.toggle('on', b.getAttribute('data-lang-btn') === l);
    b.setAttribute('aria-pressed', b.getAttribute('data-lang-btn') === l ? 'true' : 'false');
  });
  try { localStorage.setItem('dm-site-lang', l); } catch(e){}
  if (!window.__dmSyncing && window.dmApplyLang){ window.__dmSyncing = true; dmApplyLang(l); window.__dmSyncing = false; }
}
document.querySelectorAll('.lang-toggle button').forEach(function(b){
  b.addEventListener('click', function(){ setLang(b.getAttribute('data-lang-btn')); });
});
try {
  var saved = localStorage.getItem('dm-site-lang');
  if (saved === 'bn') setLang('bn');
} catch(e){}
</script>"""

LANG_TOGGLE = """<div class="lang-toggle" role="group" aria-label="Language">
<button type="button" data-lang-btn="en" class="on" aria-pressed="true">English</button>
<button type="button" data-lang-btn="bn" aria-pressed="false" lang="bn">বাংলা</button>
</div>"""


def esc(s):
    return htmlmod.escape(str(s), quote=True)


def page(title, description, path, body, jsonld=None, extra_head="", extra_css=""):
    nav = NAV
    for href in ("/booklists/", "/cgpa/", "/results/", "/polytechnics/", "/faq"):
        if path.startswith(href):
            nav = nav.replace(f'<a href="{href}"', f'<a href="{href}" aria-current="page"', 1)
            break
    ld = ""
    if jsonld:
        ld = ('<script type="application/ld+json">'
              + json.dumps(jsonld, ensure_ascii=False) + "</script>\n")
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>{esc(title)}</title>
<meta name="description" content="{esc(description)}">
<link rel="canonical" href="{BASE}{path}">
<meta property="og:title" content="{esc(title)}">
<meta property="og:description" content="{esc(description)}">
<meta property="og:type" content="website">
<meta property="og:url" content="{BASE}{path}">
<meta property="og:site_name" content="DiplomaMate">
<meta property="og:image" content="{BASE}/og-image.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{esc(title)}">
<meta name="twitter:description" content="{esc(description)}">
<meta name="twitter:image" content="{BASE}/og-image.png">
<meta name="theme-color" content="#0066cc">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" href="/icons/logo-192.png" sizes="192x192">
<link rel="apple-touch-icon" href="/icons/logo-192.png">
<link rel="manifest" href="/manifest.webmanifest">
{ld}{extra_head}<style>{CSS}{extra_css}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
{nav}
<main id="main"><div class="wrap">
{body}
</div></main>
{FOOTER}
{I18N_JS}
</body>
</html>
"""


def breadcrumb(name, path):
    return {
        "@type": "BreadcrumbList",
        "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": "Home", "item": BASE + "/"},
            {"@type": "ListItem", "position": 2, "name": name, "item": BASE + path},
        ],
    }


def legal_block(L, with_storage):
    out = [f"<h1>{esc(L['title'])}</h1>", f"<p class=\"updated\">{esc(L['updated'])}</p>"]
    out += [f"<p>{esc(p)}</p>" for p in L["intro"]]
    if with_storage:
        out.append('<div class="storage-box">')
        out.append(f"<h2>{esc(L['storageTitle'])}</h2>")
        out += [f"<p>{esc(p)}</p>" for p in L["storage"]]
        out.append("</div>")
    for sec in L["sections"]:
        out.append(f"<h2>{esc(sec['h'])}</h2>")
        out += [f"<p>{esc(p)}</p>" for p in sec["b"]]
    return "\n".join(out)


def build_legal_page(kind):
    if kind == "privacy":
        data = extract_tsx_consts(ROOT / "src/components/screens/PrivacyPolicyScreen.tsx", ["EN", "BN"])
        path, name = "/privacy", "Privacy Policy"
        desc = ("How DiplomaMate handles your data: what is collected, where it is stored "
                "(Supabase), who can see it, and how to delete your account. English and Bangla.")
        with_storage = True
    else:
        data = extract_tsx_consts(ROOT / "src/components/screens/TermsScreen.tsx", ["EN", "BN"])
        path, name = "/terms", "Terms of Service"
        desc = ("The terms for using DiplomaMate: accounts, acceptable use, class captain "
                "verification, results sources, and account deletion. English and Bangla.")
        with_storage = False
    body = f"""<p class="crumb"><a href="/" data-bn="হোম">Home</a> &rsaquo; {esc(name)}</p>
<div class="card">
{LANG_TOGGLE}
<div data-lang-block="en">{legal_block(data['EN'], with_storage)}</div>
<div data-lang-block="bn" lang="bn" hidden>{legal_block(data['BN'], with_storage)}</div>
</div>
{LANG_JS}"""
    jsonld = {"@context": "https://schema.org", "@graph": [
        {"@type": "WebPage", "name": name + " — DiplomaMate", "url": BASE + path,
         "inLanguage": ["en", "bn"], "description": desc},
        breadcrumb(name, path)]}
    return page(f"{name} — DiplomaMate", desc, path, body, jsonld)


# ------------------------------------------------------------------- delete

def build_delete_page():
    STR = extract_tsx_consts(ROOT / "src/components/screens/DeleteAccountScreen.tsx", ["STR"])["STR"]
    en = STR["en"]
    body = f"""<p class="crumb"><a href="/" data-bn="হোম">Home</a> &rsaquo; Delete My Account</p>
<div class="card">
{LANG_TOGGLE}
<h1 data-i18n="title">{esc(en['title'])}</h1>
<p data-i18n="intro">{esc(en['intro'])}</p>
<div class="info-grid">
<div class="info-box"><h2 data-i18n="deletedTitle">{esc(en['deletedTitle'])}</h2><p data-i18n="deleted">{esc(en['deleted'])}</p></div>
<div class="info-box"><h2 data-i18n="retainedTitle">{esc(en['retainedTitle'])}</h2><p data-i18n="retained">{esc(en['retained'])}</p></div>
</div>
<div class="warn-box"><p data-i18n="note" style="margin:0">{esc(en['note'])}</p></div>
<form id="delForm" novalidate>
<div id="emailFields">
<label for="email" data-i18n="email">{esc(en['email'])}</label>
<input id="email" type="email" autocomplete="email" placeholder="{esc(en['emailPlaceholder'])}">
<label for="password" data-i18n="password">{esc(en['password'])}</label>
<input id="password" type="password" autocomplete="current-password" placeholder="{esc(en['passwordPlaceholder'])}">
</div>
<div id="pinFields" hidden>
<label for="roll" data-i18n="roll">{esc(en['roll'])}</label>
<input id="roll" type="text" inputmode="numeric" autocomplete="off" placeholder="{esc(en['rollPlaceholder'])}">
<label for="pin" data-i18n="pin">{esc(en['pin'])}</label>
<input id="pin" type="password" inputmode="numeric" autocomplete="off" placeholder="{esc(en['pinPlaceholder'])}">
</div>
<label for="reason" data-i18n="reason">{esc(en['reason'])}</label>
<textarea id="reason" rows="3" maxlength="500" placeholder="{esc(en['reasonPlaceholder'])}"></textarea>
<button type="button" class="toggle-link" id="modeToggle" data-i18n="useOldLogin">{esc(en['useOldLogin'])}</button>
<div class="err-box" id="errBox" role="alert"></div>
<p style="margin-top:18px"><button type="submit" class="btn danger" id="submitBtn" data-i18n="submit">{esc(en['submit'])}</button></p>
</form>
<div class="ok-box" id="okBox" hidden>
<h2 data-i18n="queuedTitle">{esc(en['queuedTitle'])}</h2>
<p data-i18n="queued">{esc(en['queued'])}</p>
<p data-i18n="queuedHint" style="margin:0">{esc(en['queuedHint'])}</p>
</div>
</div>
{LANG_JS}
<script>
var STR = {json.dumps(STR, ensure_ascii=False)};
var lang = 'en';
try {{ if (localStorage.getItem('dm-site-lang') === 'bn') lang = 'bn'; }} catch(e){{}}
var migrationMode = false;
function applyI18n(){{
  var L = STR[lang];
  document.querySelectorAll('[data-i18n]').forEach(function(el){{
    var k = el.getAttribute('data-i18n');
    if (k === 'useOldLogin') el.textContent = migrationMode ? L.useEmailLogin : L.useOldLogin;
    else if (L[k]) el.textContent = L[k];
  }});
  document.getElementById('email').placeholder = L.emailPlaceholder;
  document.getElementById('password').placeholder = L.passwordPlaceholder;
  document.getElementById('roll').placeholder = L.rollPlaceholder;
  document.getElementById('pin').placeholder = L.pinPlaceholder;
  document.getElementById('reason').placeholder = L.reasonPlaceholder;
}}
var baseSetLang = setLang;
setLang = function(l){{ baseSetLang(l); lang = l; applyI18n(); }};
function normalizeDigits(v){{
  var map = {{'০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9'}};
  return String(v || '').trim().replace(/[০-৯]/g, function(c){{ return map[c] || c; }}).replace(/[\\s\\-_]+/g, '');
}}
function showErr(msg){{ var e = document.getElementById('errBox'); e.textContent = msg; e.style.display = 'block'; }}
function hideErr(){{ document.getElementById('errBox').style.display = 'none'; }}
document.getElementById('modeToggle').addEventListener('click', function(){{
  migrationMode = !migrationMode;
  document.getElementById('emailFields').hidden = migrationMode;
  document.getElementById('pinFields').hidden = !migrationMode;
  hideErr(); applyI18n();
}});
document.getElementById('delForm').addEventListener('submit', function(ev){{
  ev.preventDefault(); hideErr();
  var L = STR[lang];
  var body;
  if (migrationMode){{
    var roll = normalizeDigits(document.getElementById('roll').value);
    var pin = normalizeDigits(document.getElementById('pin').value);
    if (!roll || !pin) return showErr(L.errRollPin);
    if (!/^\\d{{4,8}}$/.test(roll)) return showErr(L.errRollInvalid);
    if (!/^\\d{{4,6}}$/.test(pin)) return showErr(L.errPinInvalid);
    body = {{ boardRoll: roll, pin: pin }};
  }} else {{
    var email = document.getElementById('email').value.trim().toLowerCase();
    var password = document.getElementById('password').value;
    if (!email || !password) return showErr(L.errEmailPassword);
    if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email)) return showErr(L.errEmailInvalid);
    body = {{ email: email, password: password }};
  }}
  var reason = document.getElementById('reason').value.trim();
  if (reason) body.reason = reason;
  var btn = document.getElementById('submitBtn');
  btn.disabled = true; btn.textContent = L.submitting;
  fetch('https://api.diplomamate.online/api/account/deletion-request', {{
    method: 'POST', headers: {{ 'Content-Type': 'application/json' }}, body: JSON.stringify(body)
  }}).then(function(r){{ return r.json().catch(function(){{ return {{}}; }}).then(function(d){{ return {{ ok: r.ok, d: d }}; }}); }})
  .then(function(x){{
    if (!x.ok || !x.d.success){{ showErr(x.d.error || L.errFailed); return; }}
    document.getElementById('delForm').hidden = true;
    document.getElementById('okBox').hidden = false;
    window.scrollTo({{ top: 0, behavior: 'smooth' }});
  }})
  .catch(function(){{ showErr(L.errFailed); }})
  .finally(function(){{ btn.disabled = false; btn.textContent = L.submit; }});
}});
applyI18n();
</script>"""
    desc = ("Request deletion of your DiplomaMate account without signing in. "
            "Your personal data is hard-erased; only anonymised academic records are kept.")
    jsonld = {"@context": "https://schema.org", "@graph": [
        {"@type": "WebPage", "name": "Delete My Account — DiplomaMate",
         "url": BASE + "/delete-account", "inLanguage": ["en", "bn"], "description": desc},
        breadcrumb("Delete My Account", "/delete-account")]}
    return page("Delete My Account — DiplomaMate", desc, "/delete-account", body, jsonld)


# ---------------------------------------------------------------------- faq

FAQ = [
    ("What is DiplomaMate?",
     "DiplomaMate is a free app for BTEB Diploma in Engineering students, teachers and class captains in Bangladesh. It brings your class routine, BTEB results, notes, assignments, attendance, community groups, job listings and BTEB notices into one place — on Android and on the web.",
     "DiplomaMate কী?",
     "DiplomaMate বাংলাদেশের BTEB ডিপ্লোমা ইন ইঞ্জিনিয়ারিং শিক্ষার্থী, শিক্ষক ও ক্লাস ক্যাপ্টেনদের জন্য একটি বিনামূল্যের অ্যাপ। এতে ক্লাস রুটিন, BTEB রেজাল্ট, নোট, অ্যাসাইনমেন্ট, উপস্থিতি, কমিউনিটি গ্রুপ, চাকরির তালিকা ও BTEB নোটিশ এক জায়গায় পাওয়া যায় — Android ও ওয়েবে।"),
    ("Is DiplomaMate really free?",
     "Yes. There are no fees, no premium tier and no paywall inside the app. Every feature is free for students and teachers.",
     "DiplomaMate কি সত্যিই বিনামূল্যে?",
     "হ্যাঁ। অ্যাপের ভেতরে কোনো ফি, প্রিমিয়াম স্তর বা পেওয়াল নেই। সব ফিচার শিক্ষার্থী ও শিক্ষকদের জন্য বিনামূল্যে।"),
    ("How do I check my BTEB result?",
     "Open the Results section, choose your regulation and enter your Board Roll. DiplomaMate shows your result from the BTEB Official Gazette (bteb.gov.bd) — the board's own published gazettes — including your GPA, referred subjects and, where BTEB publishes one, your CGPA. The page also links to BTEB Result Zone and the Official BTEB portal so you can cross-check.",
     "আমার BTEB রেজাল্ট কীভাবে দেখব?",
     "Results বিভাগে গিয়ে আপনার রেগুলেশন বেছে বোর্ড রোল দিন। DiplomaMate BTEB-এর নিজস্ব প্রকাশিত গেজেট (bteb.gov.bd) থেকে আপনার রেজাল্ট দেখায় — GPA, রেফার্ড বিষয় এবং BTEB প্রকাশ করলে CGPA-সহ। যাচাই করার জন্য পাতায় BTEB Result Zone ও অফিসিয়াল BTEB পোর্টালের লিংকও থাকে।"),
    ("How is the CGPA calculated?",
     "The CGPA calculator uses BTEB's official semester weights for your regulation (2022, 2016 or 2010). Enter the GPAs you have; only the semesters you enter are counted, weighted by the regulation's percentages.",
     "CGPA কীভাবে হিসাব করা হয়?",
     "CGPA ক্যালকুলেটরে আপনার রেগুলেশনের (২০২২, ২০১৬ বা ২০১০) অফিসিয়াল BTEB সেমিস্টার ওজন ব্যবহার হয়। আপনার পাওয়া GPA গুলো দিন; শুধু দেওয়া সেমিস্টারগুলোই রেগুলেশনের শতকরা ওজন অনুযায়ী হিসাব করা হয়।"),
    ("Where do the booklists come from?",
     "Booklists show every subject for your technology, semester and regulation with its BTEB subject code, theory/practical hours, credits and marks, from the official BTEB curriculum (2022 and 2016 regulations). The website reads the same live catalogue as the app.",
     "বুকলিস্ট কোথা থেকে আসে?",
     "বুকলিস্টে আপনার টেকনোলজি, সেমিস্টার ও রেগুলেশনের প্রতিটি বিষয় তার BTEB বিষয় কোড, থিওরি/প্র্যাকটিক্যাল ঘণ্টা, ক্রেডিট ও নম্বরসহ দেখানো হয় — অফিসিয়াল BTEB কারিকুলাম (২০২২ ও ২০১৬ রেগুলেশন) থেকে। ওয়েবসাইট অ্যাপের একই লাইভ ক্যাটালগ পড়ে।"),
    ("Which polytechnics are listed?",
     "All 54 government polytechnic institutes across Bangladesh. You can search by institute name or district, or filter by division, and see each institute's technologies, seats, EIIN and code.",
     "কোন পলিটেকনিকগুলো তালিকায় আছে?",
     "বাংলাদেশের সব ৫৪টি সরকারি পলিটেকনিক ইনস্টিটিউট। ইনস্টিটিউটের নাম বা জেলা দিয়ে খুঁজতে পারেন, বিভাগ অনুযায়ী ছাঁটতে পারেন, এবং প্রতিটি ইনস্টিটিউটের টেকনোলজি, আসন, EIIN ও কোড দেখতে পারেন।"),
    ("Do I need an account?",
     "Yes — register once with your name and Gmail, verify your email, then add your Board Roll, section and shift (registration number is optional). You can also continue with Google. Your account, routine and community stay saved on the app and the website.",
     "আমার কি অ্যাকাউন্ট লাগবে?",
     "হ্যাঁ — নাম ও Gmail দিয়ে একবার নিবন্ধন করুন, ইমেইল যাচাই করুন, তারপর বোর্ড রোল, সেকশন ও শিফট যোগ করুন (রেজিস্ট্রেশন নম্বর ঐচ্ছিক)। Google দিয়েও এগিয়ে যেতে পারেন। আপনার অ্যাকাউন্ট, রুটিন ও কমিউনিটি অ্যাপ ও ওয়েবসাইটে সংরক্ষিত থাকবে।"),
    ("How do I delete my account?",
     "In the app: Settings → Delete my account. Or use the public page at www.diplomamate.online/delete-account with your email and password — no sign-in needed. Your personal data is hard-erased; only anonymised academic records are kept.",
     "আমার অ্যাকাউন্ট কীভাবে মুছব?",
     "অ্যাপে: Settings → Delete my account। অথবা সাইন ইন ছাড়াই www.diplomamate.online/delete-account পাতায় ইমেইল ও পাসওয়ার্ড দিয়ে অনুরোধ করুন। আপনার ব্যক্তিগত ডেটা পুরোপুরি মুছে ফেলা হয়; শুধু নামবিহীন একাডেমিক রেকর্ড রাখা হয়।"),
    ("Which devices does DiplomaMate work on?",
     "Android 9 and newer (direct APK download; Google Play listing on the way). On iPhone and computer, use the web app at app.diplomamate.online — on iPhone, tap Share → Add to Home Screen to install it like an app.",
     "DiplomaMate কোন ডিভাইসে চলে?",
     "Android ৯ ও তার নতুন সংস্করণে (সরাসরি APK ডাউনলোড; Google Play তালিকা শীঘ্রই আসছে)। iPhone ও কম্পিউটারে app.diplomamate.online-এর ওয়েব অ্যাপ ব্যবহার করুন — iPhone-এ Share → Add to Home Screen চাপলে অ্যাপের মতো ইনস্টল হয়ে যাবে।"),
    ("Is my data safe?",
     "Your password is stored only as a strong salted hash, your account data lives in a Supabase database, and DiplomaMate runs no advertising or analytics. Read the full Privacy Policy for exactly what is collected, where it is stored and how to delete it.",
     "আমার ডেটা কি নিরাপদ?",
     "আপনার পাসওয়ার্ড শুধু শক্তিশালী সল্টেড হ্যাশ হিসেবে থাকে, অ্যাকাউন্টের ডেটা Supabase ডেটাবেসে থাকে, এবং DiplomaMate কোনো বিজ্ঞাপন বা অ্যানালিটিক্স চালায় না। কী সংগ্রহ করা হয়, কোথায় থাকে ও কীভাবে মুছবেন — পুরোটা গোপনীয়তা নীতিতে পড়ুন।"),
]


def build_faq_page():
    en_items = "\n".join(
        f"<details><summary>{esc(q)}</summary><p>{esc(a)}</p></details>" for q, a, _, _ in FAQ)
    bn_items = "\n".join(
        f"<details><summary>{esc(q)}</summary><p>{esc(a)}</p></details>" for _, _, q, a in FAQ)
    body = f"""<p class="crumb"><a href="/" data-bn="হোম">Home</a> &rsaquo; FAQ</p>
<div class="card">
{LANG_TOGGLE}
<div data-lang-block="en"><h1>Frequently Asked Questions</h1>
<p class="updated">Short answers about DiplomaMate — results, CGPA, booklists, accounts and your data.</p>
<div class="faq">{en_items}</div></div>
<div data-lang-block="bn" lang="bn" hidden><h1>সাধারণ জিজ্ঞাসা</h1>
<p class="updated">DiplomaMate সম্পর্কে সংক্ষিপ্ত উত্তর — রেজাল্ট, CGPA, বুকলিস্ট, অ্যাকাউন্ট ও আপনার ডেটা।</p>
<div class="faq">{bn_items}</div></div>
</div>
{LANG_JS}"""
    desc = ("Answers about DiplomaMate: BTEB results from the official gazette, CGPA calculation, "
            "booklists, the 54 government polytechnics, accounts and data deletion.")
    jsonld = {"@context": "https://schema.org", "@graph": [
        {"@type": "FAQPage", "url": BASE + "/faq", "inLanguage": ["en", "bn"],
         "mainEntity": [
             {"@type": "Question", "name": q,
              "acceptedAnswer": {"@type": "Answer", "text": a}} for q, a, _, _ in FAQ]},
        breadcrumb("FAQ", "/faq")]}
    return page("FAQ — DiplomaMate", desc, "/faq", body, jsonld)


def build_404_page():
    body = """<div class="card" style="text-align:center;padding:44px 24px">
<p class="big404">404</p>
<h1 style="margin-top:10px" data-bn="এই পেজটি খুঁজে পাওয়া যায়নি">This page could not be found</h1>
<p style="color:var(--muted)" data-bn="আপনি যে পেজটি খুঁজছেন সেটি হয়তো সরিয়ে ফেলা হয়েছে, অথবা লিংকটি ভুল।">The page you are looking for may have moved, or the link may be wrong.</p>
<p style="margin-top:20px"><a class="btn" href="/" data-bn="হোমে যান">Go to Home</a></p>
<p style="margin-top:16px;font-size:14.5px"><a href="/booklists/" data-bn="বইয়ের তালিকা">Booklists</a> &middot; <a href="/cgpa/" data-bn="সিজিপিএ ক্যালকুলেটর">CGPA Calculator</a> &middot; <a href="/results/" data-bn="রেজাল্ট দেখুন">Check Results</a> &middot; <a href="/polytechnics/" data-bn="পলিটেকনিক">Polytechnics</a> &middot; <a href="/faq" data-bn="জিজ্ঞাসা">FAQ</a></p>
</div>"""
    return page("Page Not Found — DiplomaMate",
                "This page could not be found. Go to the DiplomaMate home page, booklists, CGPA calculator or results.",
                "/404", body)


# -------------------------------------------------------------------- images

def build_images():
    from PIL import Image, ImageDraw, ImageFont
    logo_src = Image.open(ROOT / "public/diploma-mate-logo.png").convert("RGBA")
    icons = DIST / "icons"
    icons.mkdir(parents=True, exist_ok=True)
    for size in (72, 192, 512):
        logo_src.resize((size, size), Image.LANCZOS).save(icons / f"logo-{size}.png")
    fav = logo_src.resize((48, 48), Image.LANCZOS)
    fav.save(DIST / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])

    # OG image 1200x630: brand-blue canvas, logo card, name + tagline.
    W, H = 1200, 630
    img = Image.new("RGB", (W, H), (0, 88, 176))
    d = ImageDraw.Draw(img)
    for y in range(H):  # soft vertical gradient
        t = y / H
        d.line([(0, y), (W, y)], fill=(int(0 + 10 * t), int(88 + 30 * t), int(176 + 40 * t)))
    card = Image.new("RGBA", (340, 340), (255, 255, 255, 255))
    logo340 = logo_src.resize((340, 340), Image.LANCZOS)
    img.paste(card, (90, 145), card)
    img.paste(logo340, (90, 145), logo340)
    d = ImageDraw.Draw(img)
    def fit_font(path, size, text, max_w):
        while size > 18:
            f = ImageFont.truetype(path, size)
            if d.textlength(text, font=f) <= max_w:
                return f
            size -= 2
        return ImageFont.truetype(path, size)
    max_w = W - 480 - 60
    f_title = fit_font("/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf", 92, "DiplomaMate", max_w)
    f_sub = fit_font("/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf", 44, "BTEB Diploma Students' App", max_w)
    f_bn = fit_font("/usr/share/fonts/truetype/noto/NotoSansBengali-Bold.ttf", 42, "ডিপ্লোমা শিক্ষার্থীদের সবকিছু — এক অ্যাপে।", max_w)
    f_feat = fit_font("/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf", 40, "Results · Routine · Notes · Community", max_w)
    d.text((480, 180), "DiplomaMate", font=f_title, fill=(255, 255, 255))
    d.text((482, 295), "BTEB Diploma Students' App", font=f_sub, fill=(214, 234, 255))
    d.text((482, 365), "ডিপ্লোমা শিক্ষার্থীদের সবকিছু — এক অ্যাপে।", font=f_bn, fill=(214, 234, 255))
    d.text((482, 445), "Results · Routine · Notes · Community", font=f_feat, fill=(255, 255, 255))
    img.save(DIST / "og-image.png")


# ------------------------------------------------------------------- phase 1
# Generated SEO pages (2026-12-20, Phase 1): one static page per
# technology/semester/regulation booklist, one per government polytechnic,
# plus standalone /cgpa/ and /results/. Subjects come from the live catalog
# API at build time (the app's source of truth) with the static website/data
# files as fallback; only combos that have subjects get a page.

import re as _re
import urllib.request
from concurrent.futures import ThreadPoolExecutor

API_BASE = "https://api.diplomamate.online"

P1_CSS = """
.lead{color:#222;font-size:17px}
.bn-line{color:var(--muted);font-size:15px;margin-bottom:14px}
.meta-chips{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}
.chip{background:var(--tint);border:1px solid #c7def7;color:var(--primary-dark);border-radius:999px;padding:5px 12px;font-size:13.5px;font-weight:700}
.switcher{margin:18px 0}
.switcher h2{font-size:14px;margin:0 0 8px;color:var(--muted);letter-spacing:.03em;text-transform:uppercase}
.pills{display:flex;gap:8px;flex-wrap:wrap}
.pill{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:8px 14px;border:1px solid var(--line);border-radius:12px;background:#fff;font-weight:700;font-size:14.5px;color:var(--ink)}
.pill:hover{border-color:var(--primary);text-decoration:none}
.pill.on{background:var(--primary);border-color:var(--primary);color:#fff}
.pill small{font-weight:600;color:var(--muted);margin-left:6px}
.pill.on small{color:#dbeafe}
.table-wrap{overflow-x:auto;margin:16px 0;border:1px solid var(--line);border-radius:14px}
table.data{width:100%;border-collapse:collapse;font-size:15px;background:#fff}
table.data th{background:var(--tint);color:var(--primary-dark);text-align:left;padding:10px 12px;font-size:13px;letter-spacing:.03em;white-space:nowrap}
table.data td{padding:9px 12px;border-top:1px solid var(--line)}
table.data tr.total td{font-weight:800;background:#f8fafc}
table.data td.num,table.data th.num{text-align:center}
.src-note{color:var(--muted);font-size:13.5px;margin-top:14px}
.cta-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:22px 0}
@media(max-width:720px){.cta-grid{grid-template-columns:1fr}}
.cta-card{border:1px solid var(--line);border-radius:16px;padding:16px;background:#fff}
.cta-card h3{font-size:16px;margin-bottom:6px}
.cta-card p{color:var(--muted);font-size:14px;margin-bottom:10px}
.tech-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px;margin:18px 0}
.tech-card{display:block;border:1px solid var(--line);border-radius:16px;padding:16px;background:#fff;color:var(--ink)}
.tech-card:hover{border-color:var(--primary);text-decoration:none}
.tech-card h2{font-size:16.5px;margin-bottom:4px}
.tech-card .bn{color:var(--muted);font-size:14px}
.tech-card .meta{color:var(--muted);font-size:13.5px;margin-top:8px}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0}
.fact{border:1px solid var(--line);border-radius:14px;padding:12px 14px;background:#fff}
.fact .k{font-size:12px;font-weight:800;color:var(--muted);letter-spacing:.05em;text-transform:uppercase}
.fact .v{font-size:16.5px;font-weight:700;margin-top:2px}
.dept-chips{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
.search-row{margin:16px 0}
.search-row input{width:100%;font:inherit;font-size:16px;border:1px solid #d1d1d6;border-radius:12px;padding:12px 14px;min-height:48px;background:#fff}
.div-head{font-size:20px;margin:26px 0 10px}
"""

ORDINAL = {1: "1st", 2: "2nd", 3: "3rd", 4: "4th", 5: "5th", 6: "6th", 7: "7th", 8: "8th"}
BN_ORDINAL = {1: "১ম", 2: "২য়", 3: "৩য়", 4: "৪র্থ", 5: "৫ম", 6: "৬ষ্ঠ", 7: "৭ম", 8: "৮ম"}
BN_DIGITS = str.maketrans("0123456789", "০১২৩৪৫৬৭৮৯")

TECH_SLUGS = {
    "tech_civil": "civil", "tech_electrical": "electrical", "tech_mechanical": "mechanical",
    "tech_cst": "cst", "tech_electronics": "electronics", "tech_architecture": "architecture",
    "tech_automobile": "automobile", "tech_power": "power", "tech_rac": "rac",
    "tech_telecom": "telecommunication", "tech_chemical": "chemical", "tech_food": "food",
    "tech_environmental": "environmental", "tech_electromedical": "electro-medical",
    "tech_mechatronics": "mechatronics", "tech_dtnt": "dtnt",
    "tech_instrumentation": "instrumentation", "tech_mining": "mining",
    "tech_construction": "construction",
}
DEPT_CODE_TO_API_TECH = {
    "61": "tech_architecture", "62": "tech_civil", "63": "tech_construction",
    "64": "tech_civil", "66": "tech_telecom", "67": "tech_electrical",
    "68": "tech_electronics", "69": "tech_power", "70": "tech_mechanical",
    "71": "tech_automobile", "72": "tech_rac", "73": "tech_chemical",
    "74": "tech_food", "75": "tech_environmental", "79": "tech_mechatronics",
    "80": "tech_instrumentation", "81": "tech_mining", "85": "tech_cst",
    "86": "tech_dtnt", "87": "tech_electromedical",
}
DEPT_NAME_TO_SLUG = {
    "Architecture": "architecture", "Automobile Technology": "automobile",
    "Chemical Technology": "chemical", "Civil Technology": "civil",
    "Computer Science & Technology": "cst", "Construction Technology": "construction",
    "Data Telecommunication & Network": "dtnt", "Electrical Technology": "electrical",
    "Electro-Medical Technology": "electro-medical", "Electromedical Technology": "electro-medical",
    "Electronics Technology": "electronics", "Environmental Technology": "environmental",
    "Food Technology": "food", "Mechanical Technology": "mechanical",
    "Mining and Mine Survey": "mining", "Power Technology": "power",
    "Refrigeration & Air Conditioning": "rac", "Telecommunication": "telecommunication",
}


_API_CACHE_FILE = SITE / ".api-cache.json"
_API_CACHE = {}
if _API_CACHE_FILE.exists():
    try:
        _API_CACHE = json.loads(_API_CACHE_FILE.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        _API_CACHE = {}
_CACHE_MAX_AGE = 6 * 3600


def _save_api_cache():
    try:
        _API_CACHE_FILE.write_text(json.dumps(_API_CACHE), encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass


def fetch_json(url, retries=4):
    # curl (not urllib): the sandbox egress proxy closes urllib connections.
    # Responses are cached on disk for 6h so rebuilds stay far below the
    # API rate limit; DM_FRESH=1 bypasses the cache.
    import os
    if os.environ.get("DM_FRESH") != "1":
        hit = _API_CACHE.get(url)
        if hit and time.time() - hit.get("ts", 0) < _CACHE_MAX_AGE:
            return hit["data"]
    err = ""
    for i in range(retries):
        try:
            out = subprocess.run(
                ["curl", "-s", "--max-time", "30", "-w", "\n%{http_code}",
                 "-H", "User-Agent: DiplomaMate-website-build", url],
                capture_output=True, text=True, timeout=40)
            body, _, code = out.stdout.rpartition("\n")
            if code.strip() == "429":
                err = "429 rate limited"
                time.sleep(20)
                continue
            if out.returncode == 0 and body.strip():
                data = json.loads(body)
                _API_CACHE[url] = {"ts": time.time(), "data": data}
                return data
            err = out.stderr.strip()[:120]
        except Exception as e:  # noqa: BLE001 - caller decides how to handle None
            err = str(e)
        if i < retries - 1:
            time.sleep(2)
    print(f"  fetch failed {url}: {err}")
    return None


def load_static_data():
    node = shutil.which("node")
    script = (
        "const fs=require('fs'),vm=require('vm');const ctx={};vm.createContext(ctx);"
        "const run=(f,capture)=>{vm.runInContext(fs.readFileSync(f,'utf8')+capture,ctx);};"
        "run(process.argv[1],';globalThis.__T=TECHNOLOGIES_DATA;globalThis.__S=SYLLABUS_DATA;');"
        "run(process.argv[2],';globalThis.__P=POLYTECHNIC_DATA;');"
        "process.stdout.write(JSON.stringify({T:ctx.__T,S:ctx.__S,P:ctx.__P}));"
    )
    out = subprocess.run(
        [node, "-e", script, str(SITE / "data" / "syllabusData.js"), str(SITE / "data" / "polytechnics.js")],
        capture_output=True, text=True, check=True)
    d = json.loads(out.stdout)
    return d["T"], d["S"], d["P"]


def fmt_num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return str(v)
    return str(int(f)) if f == int(f) else ("%g" % f)


def slugify(name):
    s = _re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return s or "institute"


CRUMB_BN = {"Home": "হোম", "Booklists": "বইয়ের তালিকা", "Polytechnics": "পলিটেকনিক"}


def crumb_html(items):
    parts = []
    for i, item in enumerate(items):
        label, href = item[0], item[1]
        bn = item[2] if len(item) > 2 else CRUMB_BN.get(label)
        attr = f' data-bn="{bn}"' if bn else ""
        if href and i < len(items) - 1:
            parts.append(f'<a href="{href}"{attr}>{esc(label)}</a>')
        else:
            parts.append(f'<span{attr}>{esc(label)}</span>' if bn else esc(label))
    return '<nav class="crumb" aria-label="Breadcrumb">' + " &rsaquo; ".join(parts) + "</nav>"


def crumb_ld(items):
    return {"@type": "BreadcrumbList", "itemListElement": [
        {"@type": "ListItem", "position": i + 1, "name": label, "item": BASE + href}
        for i, (label, href) in enumerate(items)]}


def cta_grid():
    return """<div class="cta-grid">
<div class="cta-card"><h3 data-bn="সিজিপিএ ক্যালকুলেটর">CGPA Calculator</h3><p data-bn="আপনার রেগুলেশনের অফিসিয়াল BTEB সেমিস্টার ওয়েট দিয়ে CGPA হিসাব করুন।">Work out your CGPA with the official BTEB semester weights for your regulation.</p><a class="btn" href="/cgpa/" data-bn="CGPA হিসাব করুন">Calculate CGPA</a></div>
<div class="cta-card"><h3 data-bn="রেজাল্ট দেখুন">Check Your Result</h3><p data-bn="বোর্ড রোল দিয়ে ডিপ্লোমা ইন ইঞ্জিনিয়ারিং গেজেট রেজাল্ট দেখুন।">See your Diploma in Engineering gazette result by Board Roll.</p><a class="btn" href="/results/" data-bn="রেজাল্ট দেখুন">Check Result</a></div>
<div class="cta-card"><h3 data-bn="DiplomaMate অ্যাপ">DiplomaMate App</h3><p data-bn="রুটিন, হাজিরা, নোটিশ, নোট ও রেজাল্ট — BTEB ডিপ্লোমা শিক্ষার্থীদের জন্য ফ্রি।">Routines, attendance, notices, notes and results — free for BTEB diploma students.</p><a class="btn" href="https://app.diplomamate.online/" data-bn="অ্যাপ খুলুন">Open App</a></div>
</div>"""


def norm_subject(r):
    return {
        "code": str(r.get("subject_code") or r.get("code") or ""),
        "name": str(r.get("subject_name") or r.get("name") or r.get("title") or ""),
        "t": r.get("theory_per_week", r.get("t", 0)),
        "p": r.get("practical_per_week", r.get("p", 0)),
        "c": r.get("credits", r.get("credit", r.get("c", 0))),
        "marks": r.get("marks", 0),
    }


def build_phase1_pages():
    files = {}
    urls = []
    techs_static, syllabus_static, poly_static = load_static_data()
    static_by_api = {}
    for t in techs_static:
        api_key = DEPT_CODE_TO_API_TECH.get(str(t.get("code", "")))
        if api_key:
            static_by_api[api_key] = t

    coverage = fetch_json(API_BASE + "/api/catalog/coverage", retries=6)
    techs = []
    if not (coverage and coverage.get("technologies")):
        raise SystemExit("catalog coverage API unavailable — build aborted rather than deploy a degraded site")
    if coverage and coverage.get("technologies"):
        for t in coverage["technologies"]:
            key = t["technology_key"]
            meta = static_by_api.get(key, {})
            techs.append({
                "key": key, "slug": TECH_SLUGS.get(key, slugify(t["technology"])),
                "name": t["technology"], "short": t.get("shortCode") or meta.get("short") or "",
                "bn_name": meta.get("bn_name", ""), "description": meta.get("description", ""),
                "total2022": meta.get("totalCredits2022"), "total2016": meta.get("totalCredits2016"),
                "regs": {reg: sorted(v.get("availableSemesters") or [])
                         for reg, v in (t.get("regulations") or {}).items()},
                "static_id": meta.get("id"),
            })
    else:
        print("  coverage API unavailable — deriving combos from static data")
        for t in techs_static:
            api_key = DEPT_CODE_TO_API_TECH.get(str(t.get("code", "")))
            if not api_key:
                continue
            regs = {}
            for reg, by_tech in syllabus_static.items():
                sems = sorted(int(s) for s, items in (by_tech.get(t["id"]) or {}).items() if items)
                if sems:
                    regs[reg] = sems
            techs.append({
                "key": api_key, "slug": TECH_SLUGS.get(api_key, t["id"]),
                "name": t["name"], "short": t.get("short", ""), "bn_name": t.get("bn_name", ""),
                "description": t.get("description", ""), "total2022": t.get("totalCredits2022"),
                "total2016": t.get("totalCredits2016"), "regs": regs, "static_id": t["id"],
            })

    combos = [(t, reg, sem) for t in techs for reg, sems in t["regs"].items() for sem in sems]

    def load_combo(combo):
        t, reg, sem = combo
        subs = []
        d = fetch_json(f"{API_BASE}/api/catalog/subjects?technology={t['key']}&regulation={reg}&semester={sem}")
        fetch_failed = d is None
        if d and d.get("records"):
            subs = [norm_subject(r) for r in d["records"]]
        if not subs and t.get("static_id"):
            raw = (syllabus_static.get(reg, {}).get(t["static_id"], {}) or {}).get(str(sem)) or []
            subs = [norm_subject(r) for r in raw]
        subs = [s for s in subs if s["code"] and s["name"]]
        subs.sort(key=lambda s: s["code"])
        return combo, subs, fetch_failed

    booklists = {}
    retry_combos = []
    with ThreadPoolExecutor(max_workers=4) as ex:
        for combo, subs, fetch_failed in ex.map(load_combo, combos):
            if subs:
                booklists[(combo[0]["key"], combo[1], combo[2])] = subs
            elif fetch_failed:
                retry_combos.append(combo)
    still_failed = []
    for combo in retry_combos:
        _, subs, fetch_failed = load_combo(combo)
        if subs:
            booklists[(combo[0]["key"], combo[1], combo[2])] = subs
        elif fetch_failed:
            still_failed.append((combo[0]["key"], combo[1], combo[2]))
    _save_api_cache()
    if still_failed:
        raise SystemExit(f"subjects fetch failed for {still_failed} — build aborted rather than deploy missing pages")
    print(f"  booklist combos with subjects: {len(booklists)} of {len(combos)}")
    missing = [(t["key"], reg, sem) for t, reg, sem in combos if (t["key"], reg, sem) not in booklists]
    if missing:
        print(f"  combos with no subjects in API or static data (no page generated): {missing}")

    def bl_url(t, reg, sem):
        return f"/booklists/{t['slug']}/{ORDINAL[sem]}-semester/{reg}/"

    def has(t, reg, sem):
        return (t["key"], reg, sem) in booklists

    # --- individual booklist pages
    for (key, reg, sem), subs in sorted(booklists.items(), key=lambda kv: (kv[0][0], kv[0][1], kv[0][2])):
        t = next(x for x in techs if x["key"] == key)
        url = bl_url(t, reg, sem)
        total_c = sum(float(s["c"] or 0) for s in subs)
        total_m = sum(float(s["marks"] or 0) for s in subs)
        rows = "".join(
            f'<tr><td>{esc(s["code"])}</td><td>{esc(s["name"])}</td>'
            f'<td class="num">{fmt_num(s["t"])}</td><td class="num">{fmt_num(s["p"])}</td>'
            f'<td class="num">{fmt_num(s["c"])}</td><td class="num">{fmt_num(s["marks"])}</td></tr>'
            for s in subs)
        sem_pills = "".join(
            f'<span class="pill on" aria-current="page" data-bn="{BN_ORDINAL[s]}">{ORDINAL[s]}</span>' if s == sem else
            f'<a class="pill" href="{bl_url(t, reg, s)}" data-bn="{BN_ORDINAL[s]}">{ORDINAL[s]}</a>'
            for s in t["regs"].get(reg, []) if has(t, reg, s))
        other_reg = "2016" if reg == "2022" else "2022"
        reg_pills = f'<span class="pill on" aria-current="page">{reg}</span>'
        if has(t, other_reg, sem):
            reg_pills += f'<a class="pill" href="{bl_url(t, other_reg, sem)}">{other_reg}</a>'
        tech_pills = "".join(
            f'<a class="pill" href="{bl_url(o, reg, sem) if has(o, reg, sem) else "/booklists/" + o["slug"] + "/"}">{esc(o["short"] or o["name"])}</a>'
            for o in techs if o["key"] != t["key"])
        bn_line = ""
        if t["bn_name"]:
            bn_line = (f'<p class="bn-line" lang="bn">{esc(t["bn_name"])} — {BN_ORDINAL[sem]} সেমিস্টার '
                       f'বইয়ের তালিকা ({reg.translate(BN_DIGITS)} রেগুলেশন)</p>')
        title = f"{t['short']} {ORDINAL[sem]} Semester Booklist {reg} — {t['name']} | DiplomaMate"
        desc = (f"{t['name']} {ORDINAL[sem]} semester subject list for BTEB Regulation {reg}: "
                f"{len(subs)} subjects with codes, credits and marks ({fmt_num(total_c)} credits, "
                f"{fmt_num(total_m)} marks).")
        ld = {"@context": "https://schema.org", "@graph": [
            crumb_ld([("Home", "/"), ("Booklists", "/booklists/"), (t["name"], f"/booklists/{t['slug']}/"),
                      (f"{ORDINAL[sem]} Semester {reg}", url)]),
            {"@type": "ItemList", "name": f"{t['name']} {ORDINAL[sem]} Semester Subjects ({reg})",
             "numberOfItems": len(subs),
             "itemListElement": [{"@type": "ListItem", "position": i + 1,
                                  "name": f"{s['code']} {s['name']}"} for i, s in enumerate(subs)]},
        ]}
        body = f"""{crumb_html([("Home", "/"), ("Booklists", "/booklists/"), (t["name"], f"/booklists/{t['slug']}/", t["bn_name"] or t["name"]), (f"{ORDINAL[sem]} Semester {reg}", url, f"{BN_ORDINAL[sem]} সেমিস্টার {reg.translate(BN_DIGITS)}")])}
<div class="card">
<h1 data-bn="{esc(t['bn_name'] or t['name'])} — {BN_ORDINAL[sem]} সেমিস্টার বইয়ের তালিকা ({reg.translate(BN_DIGITS)} রেগুলেশন)">{esc(t['name'])} — {ORDINAL[sem]} Semester Booklist ({reg} Regulation)</h1>
{bn_line}
<p class="lead" data-bn="BTEB {reg.translate(BN_DIGITS)} রেগুলেশনে {esc(t['bn_name'] or t['name'])} {BN_ORDINAL[sem]} সেমিস্টারের সব {str(len(subs)).translate(BN_DIGITS)}টি বিষয় — বিষয়ের কোড, সাপ্তাহিক থিওরি/প্র্যাকটিক্যাল পিরিয়ড, ক্রেডিট ও নম্বরসহ।">All {len(subs)} subjects of {esc(t['name'])} {ORDINAL[sem]} semester under the BTEB {reg} regulation, with subject codes, weekly theory/practical periods, credits and marks.</p>
<div class="meta-chips"><span class="chip">{len(subs)} <span data-bn="টি বিষয়">subjects</span></span><span class="chip">{fmt_num(total_c)} <span data-bn="ক্রেডিট">credits</span></span><span class="chip">{fmt_num(total_m)} <span data-bn="মোট নম্বর">total marks</span></span><span class="chip"><span data-bn="রেগুলেশন">Regulation</span> {reg}</span></div>
<div class="table-wrap" tabindex="0" role="region" aria-label="Subject list table"><table class="data">
<thead><tr><th data-bn="কোড">Code</th><th data-bn="বিষয়">Subject</th><th class="num">T</th><th class="num">P</th><th class="num">C</th><th class="num" data-bn="নম্বর">Marks</th></tr></thead>
<tbody>{rows}<tr class="total"><td colspan="4"><span data-bn="মোট">Total</span> — {len(subs)} <span data-bn="টি বিষয়">subjects</span></td><td class="num">{fmt_num(total_c)}</td><td class="num">{fmt_num(total_m)}</td></tr></tbody>
</table></div>
<p class="src-note" data-bn="T = সপ্তাহে থিওরি পিরিয়ড, P = সপ্তাহে প্র্যাকটিক্যাল পিরিয়ড, C = ক্রেডিট। সূত্র: BTEB কারিকুলাম (bteb.gov.bd), DiplomaMate অ্যাপে যেমন দেখানো হয়। সেশনভিত্তিক পরিবর্তনের জন্য সবসময় আপনার ইনস্টিটিউটের নোটিশ বোর্ডে মিলিয়ে নিন।">T = theory periods/week, P = practical periods/week, C = credits. Source: BTEB curriculum (bteb.gov.bd), as shown in the DiplomaMate app. Always confirm with your institute's notice board for session-specific changes.</p>
<div class="switcher"><h2 data-bn="সেমিস্টার">Semester</h2><div class="pills">{sem_pills}</div></div>
<div class="switcher"><h2 data-bn="রেগুলেশন">Regulation</h2><div class="pills">{reg_pills}</div></div>
<div class="switcher"><h2 data-bn="অন্যান্য টেকনোলজি">Other technologies</h2><div class="pills">{tech_pills}</div></div>
</div>
{cta_grid()}"""
        files[url.lstrip("/") + "index.html"] = page(title, desc, url, body, jsonld=ld, extra_css=P1_CSS)
        urls.append(url)

    # --- technology index pages
    for t in techs:
        url = f"/booklists/{t['slug']}/"
        rows = ""
        for sem in range(1, 9):
            cells = ""
            for reg in ("2022", "2016"):
                subs = booklists.get((t["key"], reg, sem))
                if subs:
                    cells += f'<td><a href="{bl_url(t, reg, sem)}" data-bn="{BN_ORDINAL[sem]} সেমিস্টার — {str(len(subs)).translate(BN_DIGITS)}টি বিষয়">{ORDINAL[sem]} semester — {len(subs)} subjects</a></td>'
                else:
                    cells += '<td class="num">—</td>'
            rows += f'<tr><td data-bn="{BN_ORDINAL[sem]}">{ORDINAL[sem]}</td>{cells}</tr>'
        total_subs = sum(len(v) for (kk, _, _), v in booklists.items() if kk == t["key"])
        bn_line = f'<p class="bn-line" lang="bn">{esc(t["bn_name"])} — সব সেমিস্টারের বইয়ের তালিকা</p>' if t["bn_name"] else ""
        desc_text = f'<p class="lead">{esc(t["description"])}</p>' if t["description"] else ""
        credit_note = ""
        if t.get("total2022"):
            credit_note = f'<span class="chip">2022: {fmt_num(t["total2022"])} <span data-bn="মোট ক্রেডিট">total credits</span></span>'
        if t.get("total2016"):
            credit_note += f'<span class="chip">2016: {fmt_num(t["total2016"])} <span data-bn="মোট ক্রেডিট">total credits</span></span>'
        other = "".join(f'<a class="pill" href="/booklists/{o["slug"]}/">{esc(o["short"] or o["name"])}</a>'
                        for o in techs if o["key"] != t["key"])
        title = f"{t['name']} Booklists — All Semesters (2022 & 2016) | DiplomaMate"
        desc = (f"{t['name']} subject lists for every semester under BTEB Regulation 2022 and 2016 — "
                f"{total_subs} subjects with codes, credits and marks.")
        ld = {"@context": "https://schema.org", "@graph": [
            crumb_ld([("Home", "/"), ("Booklists", "/booklists/"), (t["name"], url)])]}
        body = f"""{crumb_html([("Home", "/"), ("Booklists", "/booklists/"), (t["name"], url, t["bn_name"] or t["name"])])}
<div class="card">
<h1 data-bn="{esc(t['bn_name'] or t['name'])} বইয়ের তালিকা">{esc(t['name'])} Booklists</h1>
{bn_line}{desc_text}
<div class="meta-chips"><span class="chip">{total_subs} <span data-bn="টি বিষয় তালিকাভুক্ত">subjects listed</span></span>{credit_note}</div>
<div class="table-wrap" tabindex="0" role="region" aria-label="Semester booklists table"><table class="data">
<thead><tr><th data-bn="সেমিস্টার">Semester</th><th data-bn="রেগুলেশন ২০২২">Regulation 2022</th><th data-bn="রেগুলেশন ২০১৬">Regulation 2016</th></tr></thead>
<tbody>{rows}</tbody></table></div>
<p class="src-note" data-bn="বিষয়ের তালিকা ডিপ্লোমা ইন ইঞ্জিনিয়ারিংয়ের BTEB কারিকুলাম অনুযায়ী। রেগুলেশন ২০২২-এ সেমিস্টার ১–৮ আছে; রেগুলেশন ২০১৬-এর তালিকা বোর্ড যেখানে প্রকাশ করে সেখানে দেখানো হয়েছে।">Subject lists follow the BTEB curriculum for Diploma in Engineering. Regulation 2022 covers semesters 1–8; Regulation 2016 lists are shown where the board publishes them.</p>
<div class="switcher"><h2 data-bn="অন্যান্য টেকনোলজি">Other technologies</h2><div class="pills">{other}</div></div>
</div>
{cta_grid()}"""
        files[url.lstrip("/") + "index.html"] = page(title, desc, url, body, jsonld=ld, extra_css=P1_CSS)
        urls.append(url)

    # --- booklists index
    cards = ""
    for t in sorted(techs, key=lambda x: x["name"]):
        n_pages = sum(1 for (kk, _, _) in booklists if kk == t["key"])
        n_subs = sum(len(v) for (kk, _, _), v in booklists.items() if kk == t["key"])
        bn = f'<div class="bn" lang="bn">{esc(t["bn_name"])}</div>' if t["bn_name"] else ""
        cards += (f'<a class="tech-card" href="/booklists/{t["slug"]}/"><h2>{esc(t["name"])}</h2>{bn}'
                  f'<div class="meta">{n_pages} <span data-bn="টি সেমিস্টার তালিকা">semester lists</span> &middot; {n_subs} <span data-bn="টি বিষয়">subjects</span></div></a>')
    title = "BTEB Diploma Booklists — All Technologies & Semesters | DiplomaMate"
    desc = ("Subject lists (booklists) for every BTEB Diploma in Engineering technology and semester — "
            "Regulation 2022 and 2016, with subject codes, credits and marks.")
    ld = {"@context": "https://schema.org", "@graph": [crumb_ld([("Home", "/"), ("Booklists", "/booklists/")])]}
    body = f"""{crumb_html([("Home", "/"), ("Booklists", "/booklists/")])}
<div class="card">
<h1 data-bn="BTEB ডিপ্লোমা বইয়ের তালিকা">BTEB Diploma Booklists</h1>
<p class="bn-line" lang="bn">সব টেকনোলজি ও সেমিস্টারের বইয়ের তালিকা — বিষয়ের কোড, ক্রেডিট ও নম্বরসহ।</p>
<p class="lead" data-bn="আপনার টেকনোলজি বেছে নিন — BTEB রেগুলেশন ২০২২ ও ২০১৬-এর প্রতিটি সেমিস্টারের বিষয়ের তালিকা দেখুন: বিষয়ের কোড, সাপ্তাহিক পিরিয়ড, ক্রেডিট ও নম্বর, ঠিক যেমন DiplomaMate অ্যাপে দেখানো হয়।">Pick your technology to see the subject list of every semester under BTEB Regulation 2022 and 2016 — subject codes, weekly periods, credits and marks, exactly as the DiplomaMate app shows them.</p>
<div class="tech-grid">{cards}</div>
<p class="src-note" data-bn="সূত্র: BTEB কারিকুলাম (bteb.gov.bd)। তালিকাগুলো অ্যাপের একই ক্যাটালগ থেকে তৈরি।">Source: BTEB curriculum (bteb.gov.bd). Lists are generated from the same catalog the app uses.</p>
</div>
{cta_grid()}"""
    files["booklists/index.html"] = page(title, desc, "/booklists/", body, jsonld=ld, extra_css=P1_CSS)
    urls.append("/booklists/")

    # --- polytechnics
    poly = fetch_json(API_BASE + "/api/polytechnics")
    institutes = (poly or {}).get("institutes") or poly_static
    slugs = {}
    seen = set()
    for inst in institutes:
        s = slugify(inst.get("name", ""))
        if s in seen:
            s = slugify(inst.get("id") or s + "-2")
        seen.add(s)
        slugs[inst.get("id") or s] = s

    def inst_url(inst):
        return f"/polytechnics/{slugs[inst.get('id') or slugify(inst.get('name',''))]}/"

    for inst in institutes:
        url = inst_url(inst)
        name = inst.get("name", "")
        bn_name = inst.get("bn_name", "")
        contact = inst.get("contact") or {}
        facts = ""
        FACT_BN = {"Division": "বিভাগ", "District": "জেলা", "Established": "প্রতিষ্ঠিত", "EIIN": "EIIN",
                   "Institute code": "ইনস্টিটিউট কোড", "Total seats": "মোট আসন"}
        for k, v in (("Division", inst.get("division")), ("District", inst.get("district")),
                     ("Established", inst.get("established")), ("EIIN", inst.get("eiin")),
                     ("Institute code", inst.get("code")), ("Total seats", inst.get("totalSeats"))):
            if v not in (None, "", 0):
                facts += f'<div class="fact"><div class="k" data-bn="{FACT_BN[k]}">{k}</div><div class="v">{esc(v)}</div></div>'
        hist = ""
        if inst.get("history_en"):
            hist += f'<h2 data-bn="পরিচিতি">About</h2><p>{esc(inst["history_en"])}</p>'
        if inst.get("history"):
            hist += f'<p lang="bn">{esc(inst["history"])}</p>'
        dept_rows = ""
        for dep in inst.get("departments") or []:
            if isinstance(dep, dict):
                dname = dep.get("name", "")
                seats = dep.get("seats") or {}
                s1, s2 = seats.get("shift1"), seats.get("shift2")
            else:
                dname, s1, s2 = str(dep), None, None
            slug = DEPT_NAME_TO_SLUG.get(dname)
            label = f'<a href="/booklists/{slug}/">{esc(dname)}</a>' if slug else esc(dname)
            dept_rows += (f'<tr><td>{label}</td><td class="num">{fmt_num(s1) if s1 else "—"}</td>'
                          f'<td class="num">{fmt_num(s2) if s2 else "—"}</td></tr>')
        dept_html = ""
        if dept_rows:
            dept_html = ('<h2 data-bn="টেকনোলজি ও আসন">Technologies &amp; seats</h2>'
                         '<div class="table-wrap" tabindex="0" role="region" aria-label="Technologies and seats table"><table class="data"><thead><tr><th data-bn="টেকনোলজি">Technology</th>'
                         '<th class="num" data-bn="১ম শিফটের আসন">1st shift seats</th><th class="num" data-bn="২য় শিফটের আসন">2nd shift seats</th></tr></thead>'
                         f"<tbody>{dept_rows}</tbody></table></div>"
                         '<p class="src-note" data-bn="টেকনোলজির নামে ক্লিক করলে তার BTEB বইয়ের তালিকা খুলবে। আসন সংখ্যা শিফট অনুযায়ী প্রকাশিত ভর্তির আসন।">Technology names link to their BTEB booklists. Seat numbers are the published admission seats per shift.</p>')
        fac = inst.get("facilities")
        fac_html = ""
        if isinstance(fac, list) and fac:
            fac_html = '<h2 data-bn="সুযোগ-সুবিধা">Facilities</h2><p>' + esc(", ".join(str(x) for x in fac)) + "</p>"
        elif isinstance(fac, str) and fac:
            fac_html = f'<h2 data-bn="সুযোগ-সুবিধা">Facilities</h2><p>{esc(fac)}</p>'
        contact_html = ""
        cparts = []
        if contact.get("address"):
            cparts.append(f'<p><strong data-bn="ঠিকানা:">Address:</strong> {esc(contact["address"])}</p>')
        if contact.get("phone"):
            cparts.append(f'<p><strong data-bn="ফোন:">Phone:</strong> <a href="tel:{esc(contact["phone"])}">{esc(contact["phone"])}</a></p>')
        if contact.get("email"):
            cparts.append(f'<p><strong data-bn="ইমেইল:">Email:</strong> <a href="mailto:{esc(contact["email"])}">{esc(contact["email"])}</a></p>')
        if contact.get("website"):
            cparts.append(f'<p><strong data-bn="ওয়েবসাইট:">Website:</strong> <a href="{esc(contact["website"])}" target="_blank" rel="noopener">{esc(contact["website"])}</a></p>')
        if cparts:
            contact_html = '<h2 data-bn="যোগাযোগ">Contact</h2>' + "".join(cparts)
        same_div = [o for o in institutes if o is not inst and o.get("division") == inst.get("division")]
        same_html = ""
        if same_div:
            links = "".join(f'<a class="pill" href="{inst_url(o)}">{esc(o.get("name",""))}</a>' for o in same_div)
            DIV_BN = {"Barishal": "বরিশাল", "Chattogram": "চট্টগ্রাম", "Dhaka": "ঢাকা", "Khulna": "খুলনা", "Mymensingh": "ময়মনসিংহ", "Rajshahi": "রাজশাহী", "Rangpur": "রংপুর", "Sylhet": "সিলেট"}
            same_html = f'<div class="switcher"><h2 data-bn="{DIV_BN.get(inst.get("division",""), esc(inst.get("division","")))} বিভাগে আরও">More in {esc(inst.get("division",""))} Division</h2><div class="pills">{links}</div></div>'
        bn_line = f'<p class="bn-line" lang="bn">{esc(bn_name)}</p>' if bn_name else ""
        title = f"{name} — {inst.get('district','')} | DiplomaMate"
        desc = (f"{name} ({inst.get('district','')}, {inst.get('division','')} Division): technologies, seats, "
                f"EIIN {inst.get('eiin','')}, contact and admission info for BTEB diploma students.")
        org = {"@type": "CollegeOrUniversity", "name": name, "url": BASE + url}
        if bn_name:
            org["alternateName"] = bn_name
        if inst.get("established"):
            org["foundingDate"] = str(inst["established"])
        addr = {"@type": "PostalAddress", "addressCountry": "BD"}
        if inst.get("district"):
            addr["addressLocality"] = inst["district"]
        if inst.get("division"):
            addr["addressRegion"] = inst["division"]
        if contact.get("address"):
            addr["streetAddress"] = contact["address"]
        org["address"] = addr
        coords = inst.get("coordinates")
        if isinstance(coords, (list, tuple)) and len(coords) == 2:
            org["geo"] = {"@type": "GeoCoordinates", "latitude": coords[0], "longitude": coords[1]}
        if contact.get("phone"):
            org["telephone"] = contact["phone"]
        if contact.get("email"):
            org["email"] = contact["email"]
        ld = {"@context": "https://schema.org", "@graph": [
            crumb_ld([("Home", "/"), ("Polytechnics", "/polytechnics/"), (name, url)]), org]}
        body = f"""{crumb_html([("Home", "/"), ("Polytechnics", "/polytechnics/"), (name, url, bn_name or name)])}
<div class="card">
<h1>{esc(name)}</h1>
{bn_line}
<div class="facts">{facts}</div>
{hist}{dept_html}{fac_html}{contact_html}
{same_html}
</div>
{cta_grid()}"""
        files[url.lstrip("/") + "index.html"] = page(title, desc, url, body, jsonld=ld, extra_css=P1_CSS)
        urls.append(url)

    divisions = []
    for inst in institutes:
        if inst.get("division") and inst["division"] not in divisions:
            divisions.append(inst["division"])
    sections = ""
    for div in divisions:
        cards = ""
        for inst in [i for i in institutes if i.get("division") == div]:
            search = esc((inst.get("name", "") + " " + inst.get("bn_name", "") + " " +
                          inst.get("district", "") + " " + div).lower())
            n_dept = len(inst.get("departments") or [])
            bn = f'<div class="bn" lang="bn">{esc(inst.get("bn_name",""))}</div>' if inst.get("bn_name") else ""
            cards += (f'<a class="tech-card poly-card" data-search="{search}" href="{inst_url(inst)}">'
                      f'<h2>{esc(inst.get("name",""))}</h2>{bn}'
                      f'<div class="meta">{esc(inst.get("district",""))} &middot; <span data-bn="প্রতিষ্ঠিত">Est.</span> {esc(inst.get("established",""))} &middot; {n_dept} <span data-bn="টি টেকনোলজি">technologies</span></div></a>')
        DIV_BN = {"Barishal": "বরিশাল", "Chattogram": "চট্টগ্রাম", "Dhaka": "ঢাকা", "Khulna": "খুলনা", "Mymensingh": "ময়মনসিংহ", "Rajshahi": "রাজশাহী", "Rangpur": "রংপুর", "Sylhet": "সিলেট"}
        sections += f'<div class="div-block"><h2 class="div-head" data-bn="{DIV_BN.get(div, esc(div))} বিভাগ">{esc(div)} Division</h2><div class="tech-grid">{cards}</div></div>'
    title = "54 Government Polytechnic Institutes in Bangladesh | DiplomaMate"
    desc = ("All 54 government polytechnic institutes of Bangladesh by division — technologies, seats, "
            "EIIN, established year and contact details for BTEB diploma admission.")
    ld = {"@context": "https://schema.org", "@graph": [crumb_ld([("Home", "/"), ("Polytechnics", "/polytechnics/")])]}
    filter_js = """<script>
(function(){
  var input = document.getElementById('polySearch');
  if (!input) return;
  input.addEventListener('input', function(){
    var q = input.value.trim().toLowerCase();
    document.querySelectorAll('.poly-card').forEach(function(c){
      c.style.display = (!q || c.getAttribute('data-search').indexOf(q) !== -1) ? '' : 'none';
    });
    document.querySelectorAll('.div-block').forEach(function(b){
      var any = false;
      b.querySelectorAll('.poly-card').forEach(function(c){ if (c.style.display !== 'none') any = true; });
      b.style.display = any ? '' : 'none';
    });
  });
})();
</script>"""
    body = f"""{crumb_html([("Home", "/"), ("Polytechnics", "/polytechnics/")])}
<div class="card">
<h1 data-bn="সরকারি পলিটেকনিক ইনস্টিটিউট">Government Polytechnic Institutes</h1>
<p class="bn-line" lang="bn">বাংলাদেশের ৫৪টি সরকারি পলিটেকনিক ইনস্টিটিউট — বিভাগ অনুযায়ী।</p>
<p class="lead" data-bn="বাংলাদেশের সব {str(len(institutes)).translate(BN_DIGITS)}টি সরকারি পলিটেকনিক ইনস্টিটিউট। একটি ইনস্টিটিউট খুললে তার টেকনোলজি, শিফট অনুযায়ী আসন, EIIN ও যোগাযোগের তথ্য পাবেন।">All {len(institutes)} government polytechnic institutes across Bangladesh. Open an institute for its technologies, shift-wise seats, EIIN and contact details.</p>
<div class="search-row"><input type="search" id="polySearch" placeholder="Search by institute name or district…" data-bn-ph="ইনস্টিটিউটের নাম বা জেলা দিয়ে খুঁজুন…" aria-label="Search polytechnic institutes"></div>
{sections}
</div>
{cta_grid()}
{filter_js}"""
    files["polytechnics/index.html"] = page(title, desc, "/polytechnics/", body, jsonld=ld, extra_css=P1_CSS)
    urls.append("/polytechnics/")

    # --- standalone /cgpa/ and /results/ (extracted from the home page)
    index_src = (SITE / "index.html").read_text(encoding="utf-8")
    style = index_src.split("<style>", 1)[1].split("</style>", 1)[0]
    sprite = index_src[index_src.index('<svg width="0"'):index_src.index("</defs></svg>") + len("</defs></svg>")]
    header = index_src[index_src.index("<header>"):index_src.index("</header>") + len("</header>")]
    footer = index_src[index_src.index("<footer"):index_src.index("</footer>") + len("</footer>")]
    tabbar = index_src[index_src.index('<nav id="tabbar"'):index_src.index("</nav>", index_src.index('<nav id="tabbar"')) + len("</nav>")]
    helpers = """var API = 'https://api.diplomamate.online';
function esc(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
function show(el, msg, isErr){ if (!el) return; el.textContent = msg; el.hidden = false; el.style.color = isErr ? '#a33' : ''; }
"""

    def standalone(view, section_html, js_block, title, desc, path, ld, extra_body=""):
        # Section anchors (#home, #notices, #features...) belong to the home
        # page; point them there from these standalone pages.
        section_html = section_html.replace('href="#home"', 'href="/"')
        hdr = header.replace('href="#', 'href="/#')
        hdr = hdr.replace(f'<a href="/{view}/">', f'<a href="/{view}/" aria-current="page">', 1)
        ftr = footer.replace('href="#', 'href="/#')
        tab = tabbar.replace('href="#', 'href="/#').replace(' aria-current="page"', "")
        tab = tab.replace(f'data-tab="{view}"', f'class="on" data-tab="{view}" aria-current="page"')
        ld_html = ('<script type="application/ld+json">' + json.dumps(ld, ensure_ascii=False) + "</script>\n") if ld else ""
        return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>{esc(title)}</title>
<meta name="description" content="{esc(desc)}">
<link rel="canonical" href="{BASE}{path}">
<meta property="og:title" content="{esc(title)}">
<meta property="og:description" content="{esc(desc)}">
<meta property="og:type" content="website">
<meta property="og:url" content="{BASE}{path}">
<meta property="og:site_name" content="DiplomaMate">
<meta property="og:image" content="{BASE}/og-image.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{esc(title)}">
<meta name="twitter:description" content="{esc(desc)}">
<meta name="twitter:image" content="{BASE}/og-image.png">
<meta name="theme-color" content="#0066cc">
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" type="image/png" href="/icons/logo-192.png" sizes="192x192">
<link rel="apple-touch-icon" href="/icons/logo-192.png">
<link rel="manifest" href="/manifest.webmanifest">
{ld_html}<style>{style}
footer{{display:block}}
.cgpa-info h2.panel-h2{{font-size:19px;font-weight:800;margin-bottom:4px}}
.dl-card h2.dl-h2{{font-size:20px;margin-bottom:8px}}
.dl-card h2.dl-h2 svg{{width:22px;height:22px;vertical-align:-4px;margin-right:6px;color:var(--primary)}}
p a{{text-decoration:underline;text-underline-offset:2px}}
</style>
</head>
<body data-view="{view}">
<a class="skip-link" href="#main">Skip to content</a>
{sprite}
{hdr}
<main id="main">
{section_html}
{extra_body}
</main>
{ftr}
{tab}
{I18N_JS}
<script>
document.addEventListener('DOMContentLoaded', function(){{
{helpers}{js_block}
}});
</script>
</body>
</html>
"""

    cgpa_section = index_src[index_src.index('<section id="cgpa"'):index_src.index('<section id="results"')]
    cgpa_section = cgpa_section.replace('<h2 class="view-title" data-bn="সিজিপিএ ক্যালকুলেটর">CGPA Calculator</h2>',
                                        '<h1 class="view-title" data-bn="BTEB সিজিপিএ ক্যালকুলেটর">BTEB CGPA Calculator</h1>')
    cgpa_section = cgpa_section.replace("<h3>", '<h2 class="panel-h2">').replace("</h3>", "</h2>")
    for label in ("Worked GPA example table", "BTEB grade scale table", "Semester weights table"):
        cgpa_section = cgpa_section.replace(
            '<div class="table-wrap">',
            f'<div class="table-wrap" tabindex="0" role="region" aria-label="{label}">', 1)
    cgpa_js = index_src[index_src.index("/* ---------- CGPA calculator"):index_src.index("/* ---------- Results: gazette lookup")]
    cgpa_ld = {"@context": "https://schema.org", "@graph": [
        crumb_ld([("Home", "/"), ("CGPA Calculator", "/cgpa/")]),
        {"@type": "WebApplication", "name": "DiplomaMate BTEB CGPA Calculator",
         "url": BASE + "/cgpa/", "applicationCategory": "EducationApplication",
         "operatingSystem": "Web", "offers": {"@type": "Offer", "price": "0", "priceCurrency": "BDT"}}]}
    files["cgpa/index.html"] = standalone(
        "cgpa", cgpa_section, cgpa_js,
        "BTEB CGPA Calculator — Diploma in Engineering | DiplomaMate",
        "Calculate your BTEB Diploma in Engineering CGPA with the official semester weights for Regulation 2022, 2016 and 2010. Enter semester GPAs and get your CGPA instantly — free.",
        "/cgpa/", cgpa_ld)
    urls.append("/cgpa/")

    results_section = index_src[index_src.index('<section id="results"'):index_src.index('<section id="notices"')]
    results_section = results_section.replace('<h2 class="view-title" data-bn="রেজাল্ট দেখুন">Check Your Results</h2>',
                                              '<h1 class="view-title" data-bn="BTEB রেজাল্ট যাচাই">BTEB Result Check</h1>')
    results_section = results_section.replace("<h3>", '<h2 class="dl-h2">').replace("</h3>", "</h2>")
    results_js = index_src[index_src.index("/* ---------- Results: gazette lookup"):index_src.index("/* ---------- Live BTEB notices")]
    results_js = (results_js.replace("<h3 style=", "@@H2@@").replace("</h3>", "@@/H2@@")
                  .replace("<h4 style=", "<h3 style=").replace("</h4>", "</h3>")
                  .replace("@@H2@@", "<h2 style=").replace("@@/H2@@", "</h2>"))
    results_extra = """<section style="padding:28px 0 8px"><div class="wrap">
<div class="panel cgpa-info">
<h2 class="panel-h2" data-bn="আপনার রেজাল্ট যেভাবে পাওয়া যায়">How your result is found</h2>
<p data-bn-html="উপরে আপনার ৬-সংখ্যার বোর্ড রোল বসান — DiplomaMate <strong>BTEB Official Gazette</strong> (bteb.gov.bd)-এ খুঁজবে, অর্থাৎ বোর্ডের নিজের প্রকাশিত রেজাল্ট ফাইলে। প্রতিটি সেমিস্টারের GPA ও অবস্থা (পাস, রেফার্ড বা ড্রপআউট) গেজেটে যেমন আছে ঠিক তেমনই দেখবেন। DiplomaMate নিজে কোনো রেজাল্ট প্রকাশ করে না এবং কখনো অনুমান করে রেজাল্ট দেখায় না।">Enter your 6-digit Board Roll above and DiplomaMate looks it up in the <strong>BTEB Official Gazette</strong> (bteb.gov.bd) — the board's own published result files. You will see each semester's GPA and status (Passed, Referred, or Dropped out) exactly as the gazette records it. DiplomaMate publishes no results of its own and never guesses a result.</p>
<p data-bn-html="আরও দুটি অফিসিয়াল জায়গায় একই রেজাল্ট প্রকাশিত হয়, প্রতিটির কৃতিত্ব তার জায়গায় দেওয়া: <a href=&quot;https://btebresultszone.com&quot; target=&quot;_blank&quot; rel=&quot;noopener&quot;>BTEB Result Zone</a> এবং <a href=&quot;https://result.bteb.gov.bd/result-search&quot; target=&quot;_blank&quot; rel=&quot;noopener&quot;>Official BTEB</a> পোর্টাল। কোনো রোল গেজেটে এখনো না থাকলে চেকার সেটাই জানায় — ভুল কিছু দেখায় না।">Two other official places publish the same results, each credited where it appears: <a href="https://btebresultszone.com" target="_blank" rel="noopener">BTEB Result Zone</a> and the <a href="https://result.bteb.gov.bd/result-search" target="_blank" rel="noopener">Official BTEB</a> portal. If a roll is not in the gazette yet, the checker says so instead of showing anything wrong.</p>
</div>
<div class="panel cgpa-info">
<h2 class="panel-h2" data-bn="রেজাল্ট নিয়ে প্রশ্ন">Result questions</h2>
<p data-bn-html="<strong>রেফার্ড মানে কী?</strong> সেই সেমিস্টারের এক বা একাধিক বিষয়ে পাস হয়নি — সেগুলোতে সেই সেমিস্টারের পরের পরীক্ষায় আবার বসতে হবে। চেকার গেজেট থেকে রেফার্ড বিষয়ের কোডগুলো দেখায়।"><strong>What does Referred mean?</strong> You did not pass one or more subjects of that semester and must sit them again in the next examination of that semester. The checker lists the referred subject codes from the gazette.</p>
<p data-bn-html="<strong>নতুন রেজাল্ট কখন আসে?</strong> BTEB গেজেট প্রকাশের পর। DiplomaMate নতুন গেজেট প্রকাশনা ইনডেক্স করে, পুনঃনিরীক্ষণের (বোর্ড চ্যালেঞ্জ) রেজাল্টসহ — তাই সংশোধিত রেজাল্ট পুরনোটির জায়গা নেয়।"><strong>When does a new result appear?</strong> After BTEB publishes the gazette. DiplomaMate indexes new gazette publications, including re-scrutiny (board challenge) results, so a corrected result replaces the old one.</p>
<p data-bn-html="<strong>সেমিস্টার GPA থেকে CGPA কীভাবে হিসাব হয়?</strong> রেগুলেশনের সেমিস্টার ওয়েট দিয়ে — আপনারটা হিসাব করতে <a href=&quot;/cgpa/&quot;>CGPA ক্যালকুলেটর ব্যবহার করুন</a>।"><strong>How is CGPA calculated from semester GPAs?</strong> With the regulation's semester weights — <a href="/cgpa/">use the CGPA calculator</a> to work yours out.</p>
</div>
</div></section>"""
    results_ld = {"@context": "https://schema.org", "@graph": [
        crumb_ld([("Home", "/"), ("Check Results", "/results/")]),
        {"@type": "WebPage", "name": "BTEB Result Check — Diploma in Engineering",
         "url": BASE + "/results/"}]}
    files["results/index.html"] = standalone(
        "results", results_section, results_js,
        "BTEB Result Check — Diploma in Engineering Gazette Result | DiplomaMate",
        "Check your BTEB Diploma in Engineering result by Board Roll — semester GPAs and Passed/Referred status from the BTEB Official Gazette, with BTEB Result Zone and Official BTEB cross-checks.",
        "/results/", results_ld, extra_body=results_extra)
    urls.append("/results/")

    print(f"  phase 1 pages: {len(files)}")
    return files, urls


# ---------------------------------------------------------------------- main

def main():
    if DIST.exists():
        shutil.rmtree(DIST)
    (DIST / "data").mkdir(parents=True)

    # Hashed self-hosted data files
    hashes = {}
    for name in ("syllabusData", "polytechnics"):
        data = (SITE / "data" / f"{name}.js").read_bytes()
        h = hashlib.sha256(data).hexdigest()[:8]
        hashes[name] = h
        (DIST / "data" / f"{name}.{h}.js").write_bytes(data)

    index = (SITE / "index.html").read_text(encoding="utf-8")
    index = index.replace("data/syllabusData.js", f"data/syllabusData.{hashes['syllabusData']}.js")
    index = index.replace("data/polytechnics.js", f"data/polytechnics.{hashes['polytechnics']}.js")
    (DIST / "index.html").write_text(index, encoding="utf-8")

    (DIST / "privacy.html").write_text(build_legal_page("privacy"), encoding="utf-8")
    (DIST / "terms.html").write_text(build_legal_page("terms"), encoding="utf-8")
    (DIST / "delete-account.html").write_text(build_delete_page(), encoding="utf-8")
    (DIST / "faq.html").write_text(build_faq_page(), encoding="utf-8")
    (DIST / "404.html").write_text(build_404_page(), encoding="utf-8")

    manifest = {
        "name": "DiplomaMate — BTEB Diploma Students' App",
        "short_name": "DiplomaMate",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "background_color": "#f2f2f7",
        "theme_color": "#0066cc",
        "icons": [
            {"src": "/icons/logo-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "/icons/logo-512.png", "sizes": "512x512", "type": "image/png"},
        ],
    }
    (DIST / "manifest.webmanifest").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    phase1_files, phase1_urls = build_phase1_pages()
    for rel, content in phase1_files.items():
        dest = DIST / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content, encoding="utf-8")

    urls = ["/", "/privacy", "/terms", "/delete-account", "/faq"] + phase1_urls
    sitemap = ('<?xml version="1.0" encoding="UTF-8"?>\n'
               '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
               + "".join(f"  <url><loc>{BASE}{u}</loc><lastmod>{TODAY}</lastmod></url>\n" for u in urls)
               + "</urlset>\n")
    (DIST / "sitemap.xml").write_text(sitemap, encoding="utf-8")
    (DIST / "robots.txt").write_text(
        f"User-agent: *\nDisallow: /api/\nSitemap: {BASE}/sitemap.xml\n", encoding="utf-8")

    # CSP without 'unsafe-inline' for scripts: allow exactly the inline
    # scripts this build produced, by SHA-256 hash (recomputed every build).
    import base64 as _b64
    script_hashes = set()
    for html_file in DIST.rglob("*.html"):
        text = html_file.read_text(encoding="utf-8")
        assert "onclick=" not in text and "onload=" not in text, f"inline handler in {html_file}"
        for m in _re.findall(r"<script>(.*?)</script>", text, _re.S):
            digest = _b64.b64encode(hashlib.sha256(m.encode("utf-8")).digest()).decode()
            script_hashes.add(f"'sha256-{digest}'")
    script_src = "'self' https://static.cloudflareinsights.com " + " ".join(sorted(script_hashes))
    print(f"  CSP script hashes: {len(script_hashes)}")
    (DIST / "_headers").write_text(f"""/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains; preload
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Cross-Origin-Opener-Policy: same-origin
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; script-src {script_src}; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' https://api.diplomamate.online https://raw.githubusercontent.com https://cloudflareinsights.com; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'

/data/*
  Cache-Control: public, max-age=31536000, immutable

/icons/*
  Cache-Control: public, max-age=31536000, immutable

/booklists/*
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400

/polytechnics/*
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400

/cgpa/*
  Cache-Control: public, max-age=300, stale-while-revalidate=3600

/results/*
  Cache-Control: public, max-age=300, stale-while-revalidate=3600

/og-image.png
  Cache-Control: public, max-age=86400

/favicon.ico
  Cache-Control: public, max-age=86400
""", encoding="utf-8")

    build_images()

    # Self-checks
    built = {p.relative_to(DIST).as_posix(): p.stat().st_size
             for p in DIST.rglob("*") if p.is_file()}
    print(f"built {len(built)} files into {DIST}:")
    for k in sorted(built):
        print(f"  {k}  {built[k]} B")
    idx = (DIST / "index.html").read_text(encoding="utf-8")
    for bad in ("cdn.jsdelivr.net", "raw.githubusercontent.com/its-tanjim/DiplomaMate/main/public"):
        assert bad not in idx, f"stale reference remains: {bad}"
    for f in ("privacy.html", "terms.html", "delete-account.html", "faq.html"):
        t = (DIST / f).read_text(encoding="utf-8")
        assert "PLACEHOLDER" not in t, f"placeholder leaked into {f}"
        assert 'rel="canonical"' in t, f"canonical missing in {f}"
    priv = (DIST / "privacy.html").read_text(encoding="utf-8")
    assert "2026-12-20" in priv and "Tanjim Khan" in priv
    # Phase 1 self-checks
    titles = set()
    for rel in phase1_files:
        t = (DIST / rel).read_text(encoding="utf-8")
        assert "PLACEHOLDER" not in t, rel
        visible = _re.sub(r"<script.*?</script>", "", t, flags=_re.S)
        assert "undefined" not in visible and "NaN" not in visible, rel
        assert 'rel="canonical"' in t, rel
        m = _re.search(r"<title>(.*?)</title>", t)
        assert m and m.group(1) not in titles, f"duplicate/missing title: {rel}"
        titles.add(m.group(1))
        for ld in _re.findall(r'application/ld\+json">(.*?)</script>', t, _re.S):
            json.loads(ld)
    assert len(phase1_files) >= 290, len(phase1_files)
    cst4 = (DIST / "booklists/cst/4th-semester/2022/index.html").read_text(encoding="utf-8")
    assert "25831" in cst4 and "Business Communication" in cst4
    assert 'tabindex="0"' in cst4 and 'aria-current="page"' in cst4
    cgpa_html = (DIST / "cgpa/index.html").read_text(encoding="utf-8")
    assert '<h2 class="panel-h2">' in cgpa_html and "<h3>" not in cgpa_html
    headers = (DIST / "_headers").read_text(encoding="utf-8")
    csp_line = next(l for l in headers.splitlines() if "Content-Security-Policy" in l)
    assert "script-src 'self' https://static.cloudflareinsights.com 'sha256-" in csp_line and "'unsafe-inline'" not in csp_line.split("style-src")[0]
    assert "Cross-Origin-Opener-Policy: same-origin" in headers
    assert (DIST / "icons/logo-72.png").exists()
    assert (DIST / "polytechnics/barishal-polytechnic-institute/index.html").exists()
    assert (DIST / "cgpa/index.html").exists() and (DIST / "results/index.html").exists()
    sm = (DIST / "sitemap.xml").read_text(encoding="utf-8")
    assert sm.count("<url>") == len(urls), (sm.count("<url>"), len(urls))
    print("build self-checks passed")


if __name__ == "__main__":
    main()
