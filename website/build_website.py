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
nav a{color:var(--muted);font-weight:600;font-size:14.5px;padding:8px 2px}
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
.lang-toggle button{font:inherit;font-size:14px;font-weight:700;padding:7px 16px;border:0;background:transparent;color:var(--ink);cursor:pointer;border-radius:8px;min-height:36px}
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
.foot-cols h3{font-size:15px;margin-bottom:10px}
.foot-cols a{display:block;color:var(--muted);font-weight:600;font-size:14.5px;padding:4px 0}
.foot-bottom{margin-top:22px;color:var(--muted);font-size:13.5px;display:flex;gap:16px;flex-wrap:wrap;justify-content:space-between}
.big404{font-size:72px;font-weight:800;color:var(--primary);line-height:1}
"""

NAV = """<header><div class="wrap header-in">
<a class="brand" href="/"><img src="/icons/logo-192.png" alt="DiplomaMate logo" width="36" height="36">DiplomaMate</a>
<nav aria-label="Main">
<a href="/">Home</a><a href="/#booklists">Booklists</a><a href="/#cgpa">CGPA</a><a href="/#results">Results</a><a href="/#polytechnics">Polytechnics</a><a href="/faq">FAQ</a>
<a class="btn" href="https://diplomamate.online/">Open App</a>
</nav></div></header>"""

FOOTER = """<footer><div class="wrap">
<div class="foot-cols">
<div><h3>DiplomaMate</h3><p style="color:var(--muted);font-size:14.5px;max-width:320px">The all-in-one app for BTEB Diploma in Engineering students in Bangladesh.</p>
<p style="color:var(--muted);font-size:14.5px;margin-top:8px">Operated by Tanjim Khan<br>Contact: <a href="mailto:its.tanjim.06@gmail.com" style="display:inline;padding:0">its.tanjim.06@gmail.com</a></p></div>
<div><h3>App</h3><a href="https://diplomamate.online/">Open Web App</a><a href="/#download">Download APK</a><a href="/faq">FAQ</a></div>
<div><h3>Legal</h3><a href="/privacy">Privacy Policy</a><a href="/terms">Terms of Service</a><a href="/delete-account">Delete My Account</a></div>
</div>
<div class="foot-bottom"><span>&copy; 2026 DiplomaMate. All rights reserved.</span><span>Results: BTEB Official Gazette &middot; BTEB Result Zone &middot; Official BTEB</span></div>
</div></footer>"""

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


def page(title, description, path, body, jsonld=None, extra_head=""):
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
{ld}{extra_head}<style>{CSS}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
{NAV}
<main id="main"><div class="wrap">
{body}
</div></main>
{FOOTER}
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
    body = f"""<p class="crumb"><a href="/">Home</a> &rsaquo; {esc(name)}</p>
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
    body = f"""<p class="crumb"><a href="/">Home</a> &rsaquo; Delete My Account</p>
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
     "Android 9 and newer (direct APK download, no Play Store needed). On iPhone and computer, use the web app at diplomamate.online — on iPhone, tap Share → Add to Home Screen to install it like an app.",
     "DiplomaMate কোন ডিভাইসে চলে?",
     "Android ৯ ও তার নতুন সংস্করণে (সরাসরি APK ডাউনলোড, Play Store লাগবে না)। iPhone ও কম্পিউটারে diplomamate.online-এর ওয়েব অ্যাপ ব্যবহার করুন — iPhone-এ Share → Add to Home Screen চাপলে অ্যাপের মতো ইনস্টল হয়ে যাবে।"),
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
    body = f"""<p class="crumb"><a href="/">Home</a> &rsaquo; FAQ</p>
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
<h1 style="margin-top:10px">This page could not be found</h1>
<p style="color:var(--muted)">The page you are looking for may have moved, or the link may be wrong.</p>
<p style="margin-top:20px"><a class="btn" href="/">Go to Home</a></p>
<p style="margin-top:16px;font-size:14.5px"><a href="/#booklists">Booklists</a> &middot; <a href="/#cgpa">CGPA Calculator</a> &middot; <a href="/#results">Check Results</a> &middot; <a href="/#polytechnics">Polytechnics</a> &middot; <a href="/faq">FAQ</a></p>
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
    for size in (192, 512):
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

    urls = ["/", "/privacy", "/terms", "/delete-account", "/faq"]
    sitemap = ('<?xml version="1.0" encoding="UTF-8"?>\n'
               '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
               + "".join(f"  <url><loc>{BASE}{u}</loc><lastmod>{TODAY}</lastmod></url>\n" for u in urls)
               + "</urlset>\n")
    (DIST / "sitemap.xml").write_text(sitemap, encoding="utf-8")
    (DIST / "robots.txt").write_text(
        f"User-agent: *\nDisallow: /api/\nSitemap: {BASE}/sitemap.xml\n", encoding="utf-8")

    (DIST / "_headers").write_text("""/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data:; connect-src 'self' https://api.diplomamate.online https://raw.githubusercontent.com; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'

/data/*
  Cache-Control: public, max-age=31536000, immutable

/icons/*
  Cache-Control: public, max-age=31536000, immutable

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
    print("build self-checks passed")


if __name__ == "__main__":
    main()
