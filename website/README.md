# DiplomaMate Website (www.diplomamate.online)

Public landing website for the DiplomaMate app. Built fresh 2026-11-28; rebuilt
as v2 the same day with the syllabus / polytechnic / CGPA sections from the old
portal repo (see "Content sources" below). The old `DiplomaMate-Web-site` repo
itself is not used.

## What it is

A single self-contained page (`index.html`, inline CSS + JS): hero, features,
syllabus explorer, polytechnics directory, CGPA calculator, results, live BTEB
notices, how-it-works, APK download, FAQ, footer. Mobile-first, DiplomaMate
brand colours (primary #3880FF, secondary #F7931E). No CSS framework, no map
library — the page stays self-contained except for the data files and live API
calls below.

## Sections

- **Hero / Features / How it works / Download / FAQ** — as v1.
- **Syllabus Explorer** — pick one of 15 BTEB technologies, 2022 or 2016
  regulation, semester 1–8 → subject table (code, name, T/P/C, marks) with
  totals. Data: `website/data/syllabusData.js`.
- **Government Polytechnics** — search by name/district + division filter over
  all 54 government polytechnic institutes (name, Bangla name, district,
  division, established year, EIIN, code, technologies, seats, website).
  Data: `website/data/polytechnics.js`. No map — cards + filters cover it and
  keep the page light.
- **CGPA Calculator** — 8 semester GPA inputs (0–4.00), official BTEB weights
  (Sem 1–3: 5% each, Sem 4: 10%, Sem 5: 15%, Sem 6: 20%, Sem 7: 25%,
  Sem 8: 15%), letter grade + remark, Clear + Load-sample buttons. Same
  formula as the calculator in the app.
- **Results** — Board Roll input opens your result on **BTEB Result Zone**
  (`btebresultszone.com/results/<roll>?curriculumId=diploma_in_engineering`,
  Diploma in Engineering only), plus a link to the **Official BTEB** portal
  (result.bteb.gov.bd). No result data is invented or stored here.
- **Notices** — latest 6 notices fetched live from the app's API
  (`GET /api/notices/bteb`), each linked to its PDF/notice page, credited to
  Official BTEB. If the fetch fails, the section says so and points to the app
  — it never shows fake notices.

Deliberately NOT included: the old portal's attendance portal (it was
localStorage-only — it would duplicate app data and break the same-data rule),
the stale APK link `diplomamate.bd/download/diplomamate-v2.4.apk` (wrong domain
+ old version), and any link to the Admin Panel (admin stays unlinked publicly).

## Same data as the app — one source of truth

The website has **no database of its own**. All live data comes from the same
backend the app uses:

- **API:** `https://api.diplomamate.online` (Render Node/Express server)
- **Database:** Supabase Postgres (project `DiplomaMate`)
- The page fetches the latest APK version from
  `releases/latest.json` (the same file the in-app updater reads), the live
  server status from `GET /api/health`, and notices from
  `GET /api/notices/bteb`.
- The syllabus + polytechnic data files live in this repo under
  `website/data/` and are loaded at runtime from
  `https://raw.githubusercontent.com/its-tanjim/DiplomaMate/main/website/data/…`
  as plain `<script>` tags. If a data file fails to load, its section shows a
  "couldn't load" note and the rest of the page keeps working.
- A user registering in the app, or an admin publishing a notice/routine,
  changes the same Supabase rows the website reads — so both places update
  together.

## Content sources

- `website/data/syllabusData.js` — BTEB 2016 & 2022 regulation syllabus
  (15 technologies × 8 semesters; copied from the old portal repo, which is
  byte-identical in `DiplomaMate-Web-site---1`). Note: one subject code in
  this file differs from the app's subject catalog — CST Sem 4 lists
  `25831` (Business Communication) where the app catalog has `25837`.
  Flagged, not hand-edited; the file is used as-is.
- `website/data/polytechnics.js` — 54 government polytechnic institutes with
  division/district, EIIN, established year, departments, seats and contact
  (same source).

## Hosting

- **Live at:** https://www.diplomamate.online/
- **Worker:** `diplomamate-website` (Cloudflare Workers, static single-file site)
- **Route:** `www.diplomamate.online/*` → `diplomamate-website`
- The app stays at `diplomamate.online` (Worker `diplomamate`); the admin
  app is separate (Worker `diplomamate-admin`, reached by direct URL only
  — its address is never linked or written in any public document).

## Deploy

Since 2026-12-20 www is a Workers **Static Assets** site (Worker
`diplomamate-website`, `not_found_handling: 404-page`), built by
`website/build_website.py` into `website-dist/` (gitignored):

1. Edit `website/index.html` / `website/data/*` (legal text lives in the
   app screens `src/components/screens/PrivacyPolicyScreen.tsx` and
   `TermsScreen.tsx` — the build extracts it, never edit generated pages).
2. `python3 website/build_website.py` — generates index + /privacy,
   /terms, /delete-account, /faq, 404.html, manifest, sitemap, robots,
   _headers, icons/og-image/favicon, and content-hashed /data/*.js
   (lazy-loaded by the page; no jsDelivr, no hotlinked images).
3. Deploy (sandbox helper, token-based):
   `python3 ~/workspace/custom-connectors/custom.cloudflare/bin/deploy_assets_worker.py deploy --dist website-dist --worker diplomamate-website --not-found-handling 404-page`
4. Verify: `/` 200, `/privacy` `/terms` `/delete-account` `/faq` 200 with
   their own content, a random path returns **404**, `/sitemap.xml`
   lists 5 URLs, `/og-image.png` 200. Apex/admin deploys use the same
   helper with `--not-found-handling single-page-application` so app
   deep links (e.g. /privacy) serve the SPA shell.

The old single-file deploy (`website/deploy-worker.py` and the sandbox
`deploy_website.py`) is retired — do not use it; it returned the
homepage for every path.
