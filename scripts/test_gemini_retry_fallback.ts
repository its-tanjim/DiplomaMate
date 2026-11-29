/**
 * Gemini retry + model-fallback tests (AI chat + document scan).
 *
 * Run:  npx tsx scripts/test_gemini_retry_fallback.ts
 *
 * Covers, with a stubbed fetch and a FAKE key (no real key, no network):
 *  1. Budget arithmetic: per-attempt timeouts keep the worst case
 *     (attempt + 2 s backoff + attempt) inside the caller's total budget —
 *     chat 60 s -> 55 s worst case, routine scan 90 s -> 85 s worst case.
 *  2. Chat: primary 503 -> fallback 200 returns the reply (2nd call uses
 *     gemini-3.6-flash).
 *  3. Chat: primary timeout -> fallback 200 returns the reply, inside budget.
 *  4. Chat: both attempts fail -> the PRIMARY error is surfaced verbatim.
 *  5. Chat: 400 invalid key -> NO retry, immediate "rejected the API key".
 *  6. Chat: 404 model not found -> NO retry.
 *  7. Chat: 429 -> retried, fallback 200 returns the reply.
 *  8. Chat: no key -> no fetch call at all.
 *  9. Scan (JSON): primary 503 -> fallback 200 returns parsed data.
 * 10. Scan: 400 invalid key -> NO retry.
 * 11. GEMINI_MODEL already = fallback -> retry uses the same model once.
 * 12. Timeout messages name the caller's total budget in seconds.
 *
 * Small timeoutMs values keep the hanging-attempt tests fast (per-attempt
 * floor is 1 s); the real budgets (60 s / 90 s) are covered by the
 * arithmetic checks in (1).
 */
import {
  AI_CHAT_NOT_CONFIGURED_MESSAGE,
  GEMINI_FALLBACK_MODEL,
  callGeminiJson,
  callGeminiText,
  geminiAttemptTimeoutMs
} from '../src/services/geminiClient';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

type Scripted =
  | { status: number; body: string }
  | { hang: true }
  | { error: Error };

const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
let script: Scripted[] = [];
let calls: string[] = [];
let errorLogs: string[] = [];

function installFetchStub() {
  (globalThis as any).fetch = async (url: string, init: any) => {
    calls.push(String(url));
    const next = script.shift();
    if (!next) throw new Error('fetch stub ran out of scripted responses');
    if ('hang' in next) {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        const onAbort = () =>
          reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
        if (!signal) return; // never aborts — test would hang; callers always pass a signal
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    if ('error' in next) throw next.error;
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      text: async () => next.body
    };
  };
}

function resetStub(responses: Scripted[]) {
  script = [...responses];
  calls = [];
  errorLogs = [];
}

const CHAT_OK = (text: string) =>
  JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] });
const SCAN_OK = (innerJson: string) =>
  JSON.stringify({ candidates: [{ content: { parts: [{ text: innerJson }] } }] });
const ERR_503 = JSON.stringify({
  error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' }
});
const ERR_500 = JSON.stringify({
  error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' }
});
const ERR_429 = JSON.stringify({
  error: { code: 429, message: 'Quota exceeded for quota metric.', status: 'RESOURCE_EXHAUSTED' }
});
const ERR_400_KEY = JSON.stringify({
  error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' }
});
const ERR_404 = JSON.stringify({
  error: { code: 404, message: 'models/gemini-3.8-flash is not found for API version v1beta.', status: 'NOT_FOUND' }
});

const CHAT_OPTS = {
  systemInstruction: 'You are a study assistant.',
  contents: [{ role: 'user' as const, parts: [{ text: 'Java-te loop bujhiye dao' }] }],
  maxOutputTokens: 1024
};
const SCAN_OPTS = {
  prompt: 'Extract the routine as JSON.',
  inlineData: { data: 'aGVsbG8=', mimeType: 'image/png' },
  responseSchema: { type: 'OBJECT', properties: { isReadable: { type: 'BOOLEAN' } } }
};

async function main() {
  installFetchStub();
  console.error = (...args: any[]) => {
    errorLogs.push(args.map(String).join(' '));
  };
  process.env.GEMINI_API_KEY = 'test-fake-key-not-real';
  delete process.env.GEMINI_MODEL;

  console.log('== 1. Budget arithmetic ==');
  check('60 s budget -> 26,500 ms per attempt', geminiAttemptTimeoutMs(60_000) === 26_500, String(geminiAttemptTimeoutMs(60_000)));
  check(
    'chat worst case 55 s fits the 60 s budget',
    geminiAttemptTimeoutMs(60_000) * 2 + 2_000 === 55_000
  );
  check('90 s budget -> 41,500 ms per attempt', geminiAttemptTimeoutMs(90_000) === 41_500, String(geminiAttemptTimeoutMs(90_000)));
  check(
    'scan worst case 85 s fits the 90 s client wait',
    geminiAttemptTimeoutMs(90_000) * 2 + 2_000 === 85_000
  );

  console.log('== 2. Chat: primary 503 -> fallback 200 ==');
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 200, body: CHAT_OK('A loop repeats a block of code.') }
  ]);
  const r2 = await callGeminiText(CHAT_OPTS);
  check('fallback reply returned', r2.ok === true && (r2 as any).reply === 'A loop repeats a block of code.');
  check('fetch called twice', calls.length === 2, `calls=${calls.length}`);
  check('first call used gemini-3.8-flash', calls[0]?.includes('gemini-3.8-flash') === true, calls[0]);
  check('second call used fallback gemini-3.6-flash', calls[1]?.includes(GEMINI_FALLBACK_MODEL) === true, calls[1]);
  check('fallback switch was logged server-side', errorLogs.some(l => l.includes(GEMINI_FALLBACK_MODEL)));

  console.log('== 3. Chat: primary timeout -> fallback 200 (inside budget) ==');
  resetStub([{ hang: true }, { status: 200, body: CHAT_OK('Timed out first, answered second.') }]);
  const t3 = Date.now();
  const r3 = await callGeminiText({ ...CHAT_OPTS, timeoutMs: 9_000 });
  const elapsed3 = Date.now() - t3;
  check('fallback reply returned after timeout', r3.ok === true && (r3 as any).reply === 'Timed out first, answered second.');
  check('total time stayed inside the 9 s budget', elapsed3 < 9_000, `${elapsed3}ms`);

  console.log('== 4. Chat: both attempts fail -> primary error verbatim ==');
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 500, body: ERR_500 }
  ]);
  const r4 = await callGeminiText(CHAT_OPTS);
  check('failed as expected', r4.ok === false);
  if (!r4.ok) {
    check(
      'primary error first sentence verbatim',
      r4.error.startsWith('Gemini service is temporarily unavailable (HTTP 503).'),
      r4.error
    );
    check('primary error mentions HTTP 503, not the fallback 500', r4.error.includes('(HTTP 503)'));
  }

  console.log('== 5. Chat: 400 invalid key -> NO retry ==');
  resetStub([{ status: 400, body: ERR_400_KEY }]);
  const r5 = await callGeminiText(CHAT_OPTS);
  check('failed as expected', r5.ok === false);
  check('fetch called exactly once (no retry)', calls.length === 1, `calls=${calls.length}`);
  if (!r5.ok) {
    check('error is the invalid-key message', r5.error.includes('Gemini rejected the API key (API_KEY_INVALID)'), r5.error);
    check('invalid key is not retryable', r5.retryable === false);
  }

  console.log('== 6. Chat: 404 model not found -> NO retry ==');
  resetStub([{ status: 404, body: ERR_404 }]);
  const r6 = await callGeminiText(CHAT_OPTS);
  check('failed as expected', r6.ok === false);
  check('fetch called exactly once (no retry)', calls.length === 1, `calls=${calls.length}`);
  if (!r6.ok) {
    check('error is the model-not-found message', r6.error.includes('was not found (HTTP 404)'), r6.error);
    check('404 is not retryable', r6.retryable === false);
  }

  console.log('== 7. Chat: 429 -> retried, fallback 200 ==');
  resetStub([
    { status: 429, body: ERR_429 },
    { status: 200, body: CHAT_OK('After the rate limit, here is the answer.') }
  ]);
  const r7 = await callGeminiText(CHAT_OPTS);
  check('fallback reply returned after 429', r7.ok === true && (r7 as any).reply === 'After the rate limit, here is the answer.');
  check('fetch called twice', calls.length === 2, `calls=${calls.length}`);

  console.log('== 8. Chat: no key -> no fetch at all ==');
  delete process.env.GEMINI_API_KEY;
  resetStub([{ status: 200, body: CHAT_OK('should never be fetched') }]);
  const r8 = await callGeminiText(CHAT_OPTS);
  check('failed as expected', r8.ok === false);
  check('fetch never called', calls.length === 0, `calls=${calls.length}`);
  if (!r8.ok) check('error is the not-configured message', r8.error === AI_CHAT_NOT_CONFIGURED_MESSAGE);
  process.env.GEMINI_API_KEY = 'test-fake-key-not-real';

  console.log('== 9. Scan (JSON): primary 503 -> fallback 200 ==');
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 200, body: SCAN_OK(JSON.stringify({ isReadable: true, periods: [] })) }
  ]);
  const r9 = await callGeminiJson<any>(SCAN_OPTS);
  check('fallback data returned', r9.ok === true && (r9 as any).data?.isReadable === true);
  check('fetch called twice, fallback model second', calls.length === 2 && calls[1]?.includes(GEMINI_FALLBACK_MODEL) === true);

  console.log('== 10. Scan: 400 invalid key -> NO retry ==');
  resetStub([{ status: 400, body: ERR_400_KEY }]);
  const r10 = await callGeminiJson<any>(SCAN_OPTS);
  check('failed as expected', r10.ok === false);
  check('fetch called exactly once (no retry)', calls.length === 1, `calls=${calls.length}`);
  if (!r10.ok) check('error is the invalid-key message', r10.error.includes('Gemini rejected the API key (API_KEY_INVALID)'));

  console.log('== 11. GEMINI_MODEL already = fallback -> same-model retry ==');
  process.env.GEMINI_MODEL = GEMINI_FALLBACK_MODEL;
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 200, body: CHAT_OK('Same-model retry worked.') }
  ]);
  const r11 = await callGeminiText(CHAT_OPTS);
  check('reply returned', r11.ok === true && (r11 as any).reply === 'Same-model retry worked.');
  check(
    'both calls used gemini-3.6-flash (no second fallback model)',
    calls.length === 2 && calls.every(u => u.includes(GEMINI_FALLBACK_MODEL)),
    calls.join(' | ')
  );
  delete process.env.GEMINI_MODEL;

  console.log('== 12. Timeout messages name the total budget ==');
  resetStub([{ hang: true }, { hang: true }]);
  const r12 = await callGeminiText({ ...CHAT_OPTS, timeoutMs: 9_000 });
  check('failed as expected', r12.ok === false);
  if (!r12.ok) {
    check(
      'chat timeout message says 9 seconds (the budget)',
      r12.error.startsWith('Gemini took too long to answer (9 seconds).'),
      r12.error
    );
  }
  resetStub([{ hang: true }, { hang: true }]);
  const r12b = await callGeminiJson<any>({ ...SCAN_OPTS, timeoutMs: 9_000 });
  check('scan timed out as expected', r12b.ok === false);
  if (!r12b.ok) {
    check(
      'scan timeout message says 9 seconds (the budget)',
      r12b.error.startsWith('Gemini scan timed out after 9 seconds.'),
      r12b.error
    );
  }

  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  console.log(`\n${passed} passed, ${failed} failed.`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  console.error('Test script crashed:', err);
  process.exit(1);
});
