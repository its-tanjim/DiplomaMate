import React from 'react';
import { useApp } from '../../context/AppContext';
import { useLanguage } from '../../context/LanguageContext';
import { ArrowLeft, ShieldCheck } from 'lucide-react';

// Privacy Policy — version 2026-12-20.
// Grounded ONLY in real app behaviour. Updated 2026-12-20 for the public
// website legal pages: email+password accounts (PIN is migration-only),
// Supabase Postgres as the store, the old public GitHub account-store
// backup is OFF and its credential files were purged from repo history
// (Dec 2026), Google sign-in live, Resend for verification/reset email,
// no SMS, no analytics SDK.

type Section = { h: string; b: string[] };

const EN: { title: string; updated: string; intro: string[]; storageTitle: string; storage: string[]; sections: Section[] } = {
  title: 'Privacy Policy',
  updated: 'Last updated: 20 December 2026 · Version 2026-12-20',
  intro: [
    'DiplomaMate is an app for BTEB Diploma in Engineering students, teachers, class captains and administrators of polytechnic institutes in Bangladesh. It helps students follow their class routine, results, notes, assignments, jobs and community groups.',
    'Data controller / operator: Tanjim Khan. Privacy contact: its.tanjim.06@gmail.com. If you have a question about your data, contact us at that address.',
    'This policy explains what data DiplomaMate collects, why, where it is stored, who can see it, how long it is kept, and how you can ask for it to be deleted.'
  ],
  storageTitle: 'Where your data lives',
  storage: [
    'Your account and academic data is stored in a Supabase Postgres database (Singapore region), and the DiplomaMate server runs on Render. Files you upload (such as profile photos and community files) are stored in Supabase Storage.',
    'An earlier version of DiplomaMate automatically copied its account store into a public GitHub repository. That backup is OFF, the credential files were removed from the repository history in December 2026, and the public repository now contains only the app’s code — no account data and no password hashes.',
    'Your password is never stored in plain text. We store only a strong salted hash of it (see Security below).'
  ],
  sections: [
    {
      h: '1. Data we collect',
      b: [
        'Account data: your name, Gmail address, Board Roll, registration number (optional), college, department, semester, shift, section and session, phone number (if you give one), and a profile photo (if you upload one).',
        'Login credential: the password you choose. We store only a strong salted hash of your password (PBKDF2), never the password itself. If you sign in with Google, Google confirms your email address to us; we use it only to match your existing DiplomaMate account.',
        'Old accounts: a small number of accounts created before passwords existed can still sign in with their old PIN until they set a password. Setting a password deletes the old PIN permanently.',
        'Content you create: community messages and files, notes, assignments and submissions, job posts, campus notices, reminders, attendance records, and marks / GPA you save.',
        'Result lookups: when you look up a gazette result we send your board roll (and regulation) to the server for the lookup. Roll queries for gazette lookup are not saved to disk.',
        'Device / usage data: we do not run any analytics or crash-reporting SDK in the app. The app does store your profile, session token, routines and notes on your own device (local storage) so it works offline. The Android app asks for notification permission only if you turn on class reminders.',
        'What we do NOT collect: the app asks for no location, contacts or microphone permission. Files are picked with the normal file picker.'
      ]
    },
    {
      h: '2. How we use your data',
      b: [
        'To identify your account and enforce one board roll = one account.',
        'To show you the right cohort — your college, department, semester, shift and section — for routines, rosters, attendance and communities.',
        'To run the class-captain verification workflow (your request goes to your semester’s guide teacher and the admin) and teacher endorsement.',
        'To deliver community membership, messages, notes, assignments, jobs and notices to the right people.',
        'We do not sell your data and we do not use it for advertising.'
      ]
    },
    {
      h: '3. Where your data is stored and who processes it',
      b: [
        'Supabase (database and file storage): your account and academic records are stored in Supabase Postgres (Singapore region), and files you upload are stored in Supabase Storage.',
        'Render (server hosting): the DiplomaMate server runs on Render.',
        'Resend (email): your Gmail verification and password-reset emails are sent through Resend, which receives your email address to deliver them.',
        'Cloudflare (hosting and bot check): the website and web app are served through Cloudflare, and the sign-in and sign-up screens use Cloudflare Turnstile to stop automated abuse.',
        'Google (sign-in, AI and fonts): Google sign-in confirms your email address only. When you use document scanning or AI study features, the document or text is sent to Google Gemini / Vertex AI for processing. The app loads its fonts from Google Fonts, which sees the usual request details (IP address, browser) when your device fetches them.',
        'BTEB Official Gazette (bteb.gov.bd): results are shown only from BTEB’s own published gazettes. DiplomaMate downloads and indexes the gazette PDFs on its own server — no result is shown from any other website, and the roll you type is sent only to DiplomaMate’s own result service.',
        'SMS: DiplomaMate does not use SMS. Sign-up verification is by Gmail, and no SMS provider receives your phone number.'
      ]
    },
    {
      h: '4. Who can see your data',
      b: [
        'Your guide teacher and the institute admin can see captain verification requests and the accounts in their cohort.',
        'Community members can see the messages and files you post in their groups.',
        'Teachers and class captains can see the roster, attendance and notes for their cohort.',
        'Marks and GPA you save are private to your account and enforced on the server.',
        'Nobody else inside the app can see your personal data, and your account data is not published anywhere.'
      ]
    },
    {
      h: '5. How long we keep your data, and deletion',
      b: [
        'We keep your account data while your account exists, and delete it when your account is deleted.',
        'To delete your account, use Settings → “Delete my account” while signed in, or open the public page at www.diplomamate.online/delete-account and verify with your email and password (old accounts without a password yet: Board Roll and PIN). Teachers delete their account from inside the app. Your request is queued for the admin, and your personal data is then hard-erased.',
        'What is kept after deletion: only anonymised academic records (for example attendance or result records with personal details removed). No name, roll, registration number, phone, email or password hash is kept.',
        'Admin deactivation is different from deletion: an admin can deactivate an account, but deactivation keeps the account record. Full erasure happens only through a deletion request.'
      ]
    },
    {
      h: '6. Your rights and choices',
      b: [
        'You can view and edit your profile information in the app (Profile → Edit).',
        'You can ask for a copy of your data, for a correction, or for deletion by contacting the privacy contact above or by using the in-app deletion request.',
        'You can sign out at any time; signing out does not delete your account.',
        'If you do not agree to this policy, do not create an account.'
      ]
    },
    {
      h: '7. Security',
      b: [
        'Passwords are stored only as strong salted hashes (PBKDF2), never in plain text.',
        'Sign-in uses session tokens, auth routes are rate-limited, and academic data is scoped to your cohort (college / department / semester / shift / section). All traffic between the app and the server uses HTTPS.',
        'Admin sign-in is additionally protected: 5 failed admin password attempts lock the account for 15 minutes, and 3 wrong admin PINs lock the admin panel for 5 hours.',
        'Choose a password you do not use anywhere else. If you think someone else knows your password, reset it from the sign-in screen as soon as you can.'
      ]
    },
    {
      h: '8. Children and students',
      b: [
        'DiplomaMate is made for BTEB diploma students and teachers of polytechnic institutes.',
        'If you are under 18, please ask a parent or guardian before creating an account.'
      ]
    },
    {
      h: '9. Changes to this policy',
      b: [
        'If this policy changes in an important way, we will show the new version in the app and on the website. The version date at the top of this page tells you which version you are reading.'
      ]
    },
    {
      h: '10. Contact',
      b: [
        'Data controller / operator: Tanjim Khan.',
        'Privacy contact email: its.tanjim.06@gmail.com.',
        'For account deletion, use Settings → “Delete my account” or the public page at www.diplomamate.online/delete-account.'
      ]
    }
  ]
};

const BN: typeof EN = {
  title: 'গোপনীয়তা নীতি',
  updated: 'সর্বশেষ হালনাগাদ: ২০ ডিসেম্বর ২০২৬ · সংস্করণ 2026-12-20',
  intro: [
    'DiplomaMate বাংলাদেশের পলিটেকনিক ইনস্টিটিউটের BTEB ডিপ্লোমা ইন ইঞ্জিনিয়ারিং শিক্ষার্থী, শিক্ষক, ক্লাস ক্যাপ্টেন এবং অ্যাডমিনদের জন্য একটি অ্যাপ। এটি শিক্ষার্থীদের ক্লাস রুটিন, রেজাল্ট, নোট, অ্যাসাইনমেন্ট, চাকরি এবং কমিউনিটি গ্রুপ অনুসরণ করতে সাহায্য করে।',
    'ডেটা নিয়ন্ত্রক / পরিচালক: Tanjim Khan। গোপনীয়তা যোগাযোগ: its.tanjim.06@gmail.com। আপনার ডেটা সম্পর্কে কোনো প্রশ্ন থাকলে ওই ঠিকানায় যোগাযোগ করুন।',
    'এই নীতিতে বলা হয়েছে DiplomaMate কী ডেটা সংগ্রহ করে, কেন করে, কোথায় সংরক্ষণ করে, কে দেখতে পারে, কতদিন রাখা হয় এবং কীভাবে মুছে ফেলার অনুরোধ করবেন।'
  ],
  storageTitle: 'আপনার ডেটা কোথায় থাকে',
  storage: [
    'আপনার অ্যাকাউন্ট ও একাডেমিক ডেটা Supabase Postgres ডেটাবেসে (সিঙ্গাপুর অঞ্চল) সংরক্ষিত থাকে, আর DiplomaMate সার্ভার Render-এ চলে। আপনার আপলোড করা ফাইল (যেমন প্রোফাইল ছবি ও কমিউনিটি ফাইল) Supabase Storage-এ থাকে।',
    'DiplomaMate-এর আগের সংস্করণে অ্যাকাউন্টের তথ্য স্বয়ংক্রিয়ভাবে একটি পাবলিক GitHub রিপোজিটরিতে কপি হতো। সেই ব্যাকআপ এখন বন্ধ, ২০২৬ সালের ডিসেম্বরে রিপোজিটরির ইতিহাস থেকে পরিচয়পত্রের ফাইলগুলো সরিয়ে দেওয়া হয়েছে, এবং পাবলিক রিপোজিটরিতে এখন শুধু অ্যাপের কোড আছে — কোনো অ্যাকাউন্ট ডেটা বা পাসওয়ার্ড হ্যাশ নেই।',
    'আপনার পাসওয়ার্ড কখনোই সরল টেক্সটে সংরক্ষণ করা হয় না। আমরা শুধু এর শক্তিশালী সল্টেড হ্যাশ রাখি (নিচে নিরাপত্তা দেখুন)।'
  ],
  sections: [
    {
      h: '১. আমরা কী ডেটা সংগ্রহ করি',
      b: [
        'অ্যাকাউন্টের ডেটা: আপনার নাম, Gmail ঠিকানা, বোর্ড রোল, রেজিস্ট্রেশন নম্বর (ঐচ্ছিক), কলেজ, বিভাগ, সেমিস্টার, শিফট, সেকশন ও সেশন, ফোন নম্বর (যদি দেন), এবং প্রোফাইল ছবি (যদি আপলোড করেন)।',
        'লগইন তথ্য: আপনার বেছে নেওয়া পাসওয়ার্ড। আমরা শুধু পাসওয়ার্ডের শক্তিশালী সল্টেড হ্যাশ (PBKDF2) সংরক্ষণ করি, পাসওয়ার্ড সরল টেক্সটে কখনোই রাখি না। Google দিয়ে সাইন ইন করলে Google আপনার ইমেইল ঠিকানা আমাদের নিশ্চিত করে; আমরা তা শুধু আপনার বিদ্যমান DiplomaMate অ্যাকাউন্টের সঙ্গে মেলাতে ব্যবহার করি।',
        'পুরনো অ্যাকাউন্ট: পাসওয়ার্ড চালু হওয়ার আগে তৈরি কিছু অ্যাকাউন্ট পাসওয়ার্ড সেট না করা পর্যন্ত পুরনো PIN দিয়ে সাইন ইন করতে পারে। পাসওয়ার্ড সেট করলেই পুরনো PIN স্থায়ীভাবে মুছে যায়।',
        'আপনার তৈরি কনটেন্ট: কমিউনিটি মেসেজ ও ফাইল, নোট, অ্যাসাইনমেন্ট ও জমা, চাকরির পোস্ট, ক্যাম্পাস নোটিশ, রিমাইন্ডার, উপস্থিতির রেকর্ড এবং আপনার সংরক্ষিত নম্বর / GPA।',
        'রেজাল্ট খোঁজা: গেজেট রেজাল্ট খুঁজতে আপনার বোর্ড রোল (ও রেগুলেশন) সার্ভারে পাঠানো হয়। গেজেট খোঁজার রোল ডিস্কে সংরক্ষণ করা হয় না।',
        'ডিভাইস / ব্যবহারের ডেটা: অ্যাপে কোনো অ্যানালিটিক্স বা ক্র্যাশ-রিপোর্টিং SDK চলে না। অ্যাপটি অফলাইনে কাজ করার জন্য আপনার প্রোফাইল, সেশন টোকেন, রুটিন ও নোট আপনার ডিভাইসে (লোকাল স্টোরেজ) রাখে। Android অ্যাপে ক্লাস রিমাইন্ডার চালু করলেই কেবল নোটিফিকেশনের অনুমতি চাওয়া হয়।',
        'যা আমরা সংগ্রহ করি না: অ্যাপটি লোকেশন, কনট্যাক্ট বা মাইক্রোফোনের অনুমতি চায় না। ফাইল সাধারণ ফাইল পিকার দিয়ে বেছে নেওয়া হয়।'
      ]
    },
    {
      h: '২. আপনার ডেটা কীভাবে ব্যবহার করি',
      b: [
        'আপনার অ্যাকাউন্ট শনাক্ত করতে এবং এক বোর্ড রোল = এক অ্যাকাউন্ট নিয়ম মানতে।',
        'আপনার সঠিক কোহর্ট — কলেজ, বিভাগ, সেমিস্টার, শিফট ও সেকশন — অনুযায়ী রুটিন, রোস্টার, উপস্থিতি ও কমিউনিটি দেখাতে।',
        'ক্লাস ক্যাপ্টেন যাচাইকরণ প্রক্রিয়া চালাতে (আপনার অনুরোধ আপনার সেমিস্টারের গাইড শিক্ষক ও অ্যাডমিনের কাছে যায়) এবং শিক্ষকের অনুমোদন নিতে।',
        'সঠিক মানুষের কাছে কমিউনিটি সদস্যপদ, মেসেজ, নোট, অ্যাসাইনমেন্ট, চাকরি ও নোটিশ পৌঁছে দিতে।',
        'আমরা আপনার ডেটা বিক্রি করি না এবং বিজ্ঞাপনের জন্য ব্যবহার করি না।'
      ]
    },
    {
      h: '৩. আপনার ডেটা কোথায় সংরক্ষিত হয় এবং কে প্রক্রিয়া করে',
      b: [
        'Supabase (ডেটাবেস ও ফাইল স্টোরেজ): আপনার অ্যাকাউন্ট ও একাডেমিক রেকর্ড Supabase Postgres-এ (সিঙ্গাপুর অঞ্চল) থাকে, আর আপলোড করা ফাইল Supabase Storage-এ সংরক্ষিত হয়।',
        'Render (সার্ভার হোস্টিং): DiplomaMate সার্ভার Render-এ চলে।',
        'Resend (ইমেইল): আপনার Gmail যাচাইকরণ ও পাসওয়ার্ড রিসেটের ইমেইল Resend দিয়ে পাঠানো হয়; পৌঁছে দেওয়ার জন্য Resend আপনার ইমেইল ঠিকানা পায়।',
        'Cloudflare (হোস্টিং ও বট যাচাই): ওয়েবসাইট ও ওয়েব অ্যাপ Cloudflare দিয়ে পরিবেশন করা হয়, এবং স্বয়ংক্রিয় অপব্যবহার ঠেকাতে সাইন-ইন ও সাইন-আপ পর্দায় Cloudflare Turnstile যাচাই ব্যবহার হয়।',
        'Google (সাইন-ইন, AI ও ফন্ট): Google সাইন-ইন শুধু আপনার ইমেইল ঠিকানা নিশ্চিত করে। ডকুমেন্ট স্ক্যান বা AI স্টাডি ফিচার ব্যবহার করলে ডকুমেন্ট বা টেক্সট প্রক্রিয়াকরণের জন্য Google Gemini / Vertex AI-তে পাঠানো হয়। অ্যাপ তার ফন্ট Google Fonts থেকে লোড করে; আপনার ডিভাইস ফন্ট আনতে গেলে Google সাধারণ অনুরোধের তথ্য (IP ঠিকানা, ব্রাউজার) দেখতে পায়।',
        'BTEB অফিসিয়াল গেজেট (bteb.gov.bd): ফলাফল শুধু BTEB-এর নিজস্ব প্রকাশিত গেজেট থেকে দেখানো হয়। DiplomaMate গেজেট PDF নিজের সার্ভারে ডাউনলোড করে ইনডেক্স করে — অন্য কোনো ওয়েবসাইট থেকে ফলাফল দেখানো হয় না, এবং আপনি যে রোল টাইপ করেন তা শুধু DiplomaMate-এর নিজের ফলাফল সেবায় পাঠানো হয়।',
        'SMS: DiplomaMate SMS ব্যবহার করে না। সাইন-আপ যাচাইকরণ Gmail দিয়ে হয়, এবং কোনো SMS প্রদানকারীর কাছে আপনার ফোন নম্বর যায় না।'
      ]
    },
    {
      h: '৪. আপনার ডেটা কে দেখতে পারে',
      b: [
        'আপনার গাইড শিক্ষক ও ইনস্টিটিউটের অ্যাডমিন ক্যাপ্টেন যাচাইকরণের অনুরোধ এবং তাদের কোহর্টের অ্যাকাউন্ট দেখতে পারেন।',
        'কমিউনিটির সদস্যরা তাদের গ্রুপে আপনার পোস্ট করা মেসেজ ও ফাইল দেখতে পারেন।',
        'শিক্ষক ও ক্লাস ক্যাপ্টেনরা তাদের কোহর্টের রোস্টার, উপস্থিতি ও নোট দেখতে পারেন।',
        'আপনার সংরক্ষিত নম্বর ও GPA শুধু আপনার অ্যাকাউন্টের জন্য ব্যক্তিগত এবং সার্ভারে তা কার্যকর করা হয়।',
        'অ্যাপের ভেতরে আর কেউ আপনার ব্যক্তিগত ডেটা দেখতে পারে না, এবং আপনার অ্যাকাউন্টের ডেটা কোথাও প্রকাশ করা হয় না।'
      ]
    },
    {
      h: '৫. আপনার ডেটা কতদিন রাখা হয়, এবং মুছে ফেলা',
      b: [
        'আপনার অ্যাকাউন্ট থাকা পর্যন্ত আমরা আপনার অ্যাকাউন্টের ডেটা রাখি, আর অ্যাকাউন্ট মুছে ফেললে তা মুছে ফেলা হয়।',
        'অ্যাকাউন্ট মুছতে সাইন ইন অবস্থায় Settings → “Delete my account” ব্যবহার করুন, অথবা পাবলিক পাতা www.diplomamate.online/delete-account-এ গিয়ে ইমেইল ও পাসওয়ার্ড দিয়ে যাচাই করুন (পাসওয়ার্ডবিহীন পুরনো অ্যাকাউন্ট: বোর্ড রোল ও PIN)। শিক্ষকরা অ্যাপের ভেতর থেকেই অ্যাকাউন্ট মুছতে পারেন। আপনার অনুরোধ অ্যাডমিনের কাছে সারিতে যায়, তারপর আপনার ব্যক্তিগত ডেটা পুরোপুরি মুছে ফেলা হয়।',
        'মুছে ফেলার পর যা রাখা হয়: শুধু নামবিহীন (anonymised) একাডেমিক রেকর্ড (যেমন ব্যক্তিগত তথ্য সরানো উপস্থিতি বা রেজাল্টের রেকর্ড)। নাম, রোল, রেজিস্ট্রেশন নম্বর, ফোন, ইমেইল বা পাসওয়ার্ড হ্যাশ কিছুই রাখা হয় না।',
        'অ্যাডমিনের নিষ্ক্রিয় করা আর মুছে ফেলা এক নয়: অ্যাডমিন অ্যাকাউন্ট নিষ্ক্রিয় করতে পারেন, কিন্তু তাতে অ্যাকাউন্টের রেকর্ড থেকে যায়। পুরো মুছে ফেলা শুধু মুছে ফেলার অনুরোধের মাধ্যমেই হয়।'
      ]
    },
    {
      h: '৬. আপনার অধিকার ও পছন্দ',
      b: [
        'অ্যাপে (Profile → Edit) আপনার প্রোফাইলের তথ্য দেখতে ও বদলাতে পারেন।',
        'উপরের গোপনীয়তা যোগাযোগের মাধ্যমে বা অ্যাপের ভেতরের মুছে ফেলার অনুরোধ দিয়ে আপনার ডেটার কপি, সংশোধন বা মুছে ফেলার অনুরোধ করতে পারেন।',
        'যেকোনো সময় সাইন আউট করতে পারেন; সাইন আউট করলে অ্যাকাউন্ট মুছে যায় না।',
        'এই নীতিতে রাজি না হলে অ্যাকাউন্ট খুলবেন না।'
      ]
    },
    {
      h: '৭. নিরাপত্তা',
      b: [
        'পাসওয়ার্ড শুধু শক্তিশালী সল্টেড হ্যাশ (PBKDF2) হিসেবে সংরক্ষণ করা হয়, সরল টেক্সটে কখনোই নয়।',
        'সাইন-ইনে সেশন টোকেন ব্যবহার হয়, লগইন রুটে হার-সীমা (rate limit) আছে, এবং একাডেমিক ডেটা আপনার কোহর্টের (কলেজ / বিভাগ / সেমিস্টার / শিফট / সেকশন) মধ্যে সীমাবদ্ধ। অ্যাপ ও সার্ভারের মধ্যে সব যোগাযোগ HTTPS দিয়ে হয়।',
        'অ্যাডমিন সাইন-ইনে অতিরিক্ত সুরক্ষা আছে: ৫ বার ভুল অ্যাডমিন পাসওয়ার্ড দিলে অ্যাকাউন্ট ১৫ মিনিটের জন্য লক হয়, আর ৩ বার ভুল অ্যাডমিন PIN দিলে অ্যাডমিন প্যানেল ৫ ঘণ্টার জন্য লক হয়।',
        'এমন পাসওয়ার্ড বেছে নিন যা আপনি আর কোথাও ব্যবহার করেন না। অন্য কেউ আপনার পাসওয়ার্ড জেনে গেছে মনে হলে যত তাড়াতাড়ি সম্ভব সাইন-ইন পর্দা থেকে পাসওয়ার্ড রিসেট করুন।'
      ]
    },
    {
      h: '৮. শিশু ও শিক্ষার্থী',
      b: [
        'DiplomaMate পলিটেকনিক ইনস্টিটিউটের BTEB ডিপ্লোমা শিক্ষার্থী ও শিক্ষকদের জন্য তৈরি।',
        'আপনার বয়স ১৮ বছরের কম হলে অ্যাকাউন্ট খোলার আগে বাবা-মা বা অভিভাবকের কাছে জিজ্ঞাসা করুন।'
      ]
    },
    {
      h: '৯. এই নীতির পরিবর্তন',
      b: [
        'এই নীতিতে গুরুত্বপূর্ণ পরিবর্তন হলে নতুন সংস্করণ অ্যাপে ও ওয়েবসাইটে দেখানো হবে। এই পাতার উপরের সংস্করণের তারিখ দেখে বুঝবেন আপনি কোন সংস্করণ পড়ছেন।'
      ]
    },
    {
      h: '১০. যোগাযোগ',
      b: [
        'ডেটা নিয়ন্ত্রক / পরিচালক: Tanjim Khan।',
        'গোপনীয়তা যোগাযোগের ইমেইল: its.tanjim.06@gmail.com।',
        'অ্যাকাউন্ট মুছতে Settings → “Delete my account” ব্যবহার করুন অথবা পাবলিক পাতা www.diplomamate.online/delete-account ব্যবহার করুন।'
      ]
    }
  ]
};

export const PrivacyPolicyScreen: React.FC = () => {
  const { isLoggedIn, setActiveScreen } = useApp();
  const { lang } = useLanguage();
  const L = lang === 'bn' ? BN : EN;

  return (
    <div className="min-h-screen bg-app-bg flex flex-col py-8 px-4 sm:px-6 lg:px-8">
      <div className="sm:mx-auto sm:w-full sm:max-w-2xl">
        <button
          type="button"
          onClick={() => setActiveScreen(isLoggedIn ? 'home' : 'welcome')}
          className="mb-4 inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-text-primary cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>{lang === 'bn' ? 'ফিরে যান' : 'Back'}</span>
        </button>

        <div className="dm-card p-5 sm:p-6 space-y-5">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-brand-blue flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-text-primary">{L.title}</h1>
              <p className="text-[11px] text-slate-500 mt-0.5">{L.updated}</p>
            </div>
          </div>

          <div className="space-y-2 text-xs leading-relaxed text-slate-700">
            {L.intro.map((p, i) => (
              <p key={i}>{p}</p>
            ))}
          </div>

          <div className="p-3.5 rounded-xl bg-blue-50 border border-blue-200 text-blue-900 space-y-2">
            <p className="text-xs font-bold flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              {L.storageTitle}
            </p>
            {L.storage.map((p, i) => (
              <p key={i} className="text-[11px] leading-relaxed">{p}</p>
            ))}
          </div>

          {L.sections.map((s) => (
            <section key={s.h} className="space-y-2">
              <h2 className="text-sm font-bold text-text-primary">{s.h}</h2>
              <div className="space-y-1.5 text-xs leading-relaxed text-slate-700">
                {s.b.map((p, i) => (
                  <p key={i}>{p}</p>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
};
