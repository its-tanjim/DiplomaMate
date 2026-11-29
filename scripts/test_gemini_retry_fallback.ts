/**
 * Gemini retry + model-fallback tests (AI chat + document scan).
 *
 * Run:  npx tsx scripts/test_gemini_retry_fallback.ts
 *
 * Covers, with a stubbed fetch and a FAKE key (no real key, no network):
 *  1. Budget arithmetic: per-attempt timeouts keep the worst case
 *     (3 attempts + 2 x 2 s backoff) inside the caller's total budget —
 *     chat 60 s -> 17,000 ms/attempt -> 55 s worst case (+ 5 s margin),
 *     routine scan 90 s -> 27,000 ms/attempt -> 85 s worst case (+ 5 s).
 *     Plus the model chain order: 3.8-flash -> 3.6-flash -> 3.5-flash-lite.
 *  2. Chat: primary 503 -> second 503 -> third 200 returns the reply
 *     (3rd call uses gemini-3.5-flash-lite).
 *  3. Chat: primary timeout -> second timeout -> third 200 returns the
 *     reply, inside budget.
 *  4. Chat: all three attempts fail -> the PRIMARY error is surfaced verbatim,
 *     and EVERY failed attempt was logged with model + elapsed + kind.
 *  5. Chat: 400 invalid key -> NO retry, immediate "rejected the API key".
 *  6. Chat: 404 model not found -> NO retry.
 *  7. Chat: 429 -> retried through the whole chain, third 200 returns reply.
 *  8. Chat: no key -> no fetch call at all.
 *  9. Scan (JSON): primary 503 -> second 503 -> third 200 returns parsed data.
 * 10. Scan: 400 invalid key -> NO retry.
 * 11. GEMINI_MODEL already = gemini-3.6-flash -> chain skips the duplicate
 *     (3.6-flash -> 3.5-flash-lite); GEMINI_MODEL = gemini-3.5-flash-lite
 *     -> chain is lite -> 3.6-flash (the later duplicate is skipped).
 * 12. Timeout messages name the caller's total budget in seconds.
 * 13. thinkingConfig { thinkingLevel: "low" } is sent in the request body
 *     for BOTH the chat call and the scan call.
 *
 * Small timeoutMs values keep the hanging-attempt tests fast (per-attempt
 * floor is 1 s); the real budgets (60 s / 90 s) are covered by the
 * arithmetic checks in (1).
 */
import {
  AI_CHAT_NOT_CONFIGURED_MESSAGE,
  GEMINI_FALLBACK_MODEL,
  GEMINI_FALLBACK_MODEL_2,
  callGeminiJson,
  callGeminiText,
  geminiAttemptTimeoutMs,
  geminiModelChain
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
let bodies: string[] = [];
let errorLogs: string[] = [];

function installFetchStub() {
  (globalThis as any).fetch = async (url: string, init: any) => {
    calls.push(String(url));
    bodies.push(typeof init?.body === 'string' ? init.body : '');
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
  bodies = [];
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

function thinkingLevelOf(bodyJson: string): string | undefined {
  try {
    return (JSON.parse(bodyJson) as any)?.generationConfig?.thinkingConfig?.thinkingLevel;
  } catch {
    return undefined;
  }
}

async function main() {
  installFetchStub();
  console.error = (...args: any[]) => {
    errorLogs.push(args.map(String).join(' '));
  };
  process.env.GEMINI_API_KEY = 'test-fake-key-not-real';
  delete process.env.GEMINI_MODEL;

  console.log('== 1. Budget arithmetic + chain order ==');
  check('60 s budget -> 17,000 ms per attempt', geminiAttemptTimeoutMs(60_000) === 17_000, String(geminiAttemptTimeoutMs(60_000)));
  check(
    'chat worst case 55 s fits the 60 s budget (+ 5 s margin)',
    geminiAttemptTimeoutMs(60_000) * 3 + 2_000 * 2 === 55_000 &&
      geminiAttemptTimeoutMs(60_000) * 3 + 2_000 * 2 + 5_000 === 60_000
  );
  check('90 s budget -> 27,000 ms per attempt', geminiAttemptTimeoutMs(90_000) === 27_000, String(geminiAttemptTimeoutMs(90_000)));
  check(
    'scan worst case 85 s fits the 90 s client wait (+ 5 s margin)',
    geminiAttemptTimeoutMs(90_000) * 3 + 2_000 * 2 === 85_000 &&
      geminiAttemptTimeoutMs(90_000) * 3 + 2_000 * 2 + 5_000 === 90_000
  );
  check(
    'chain is 3.8-flash -> 3.6-flash -> 3.5-flash-lite',
    JSON.stringify(geminiModelChain()) ===
      JSON.stringify(['gemini-3.8-flash', GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_MODEL_2]),
    geminiModelChain().join(' -> ')
  );

  console.log('== 2. Chat: primary 503 -> second 503 -> third 200 ==');
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 503, body: ERR_503 },
    { status: 200, body: CHAT_OK('A loop repeats a block of code.') }
  ]);
  const r2 = await callGeminiText(CHAT_OPTS);
  check('third-model reply returned', r2.ok === true && (r2 as any).reply === 'A loop repeats a block of code.');
  check('fetch called three times', calls.length === 3, `calls=${calls.length}`);
  check('first call used gemini-3.8-flash', calls[0]?.includes('gemini-3.8-flash') === true, calls[0]);
  check('second call used gemini-3.6-flash', calls[1]?.includes(GEMINI_FALLBACK_MODEL) === true, calls[1]);
  check('third call used gemini-3.5-flash-lite', calls[2]?.includes(GEMINI_FALLBACK_MODEL_2) === true, calls[2]);
  check('fallback switch was logged server-side', errorLogs.some(l => l.includes(GEMINI_FALLBACK_MODEL)));

  console.log('== 3. Chat: primary timeout -> second timeout -> third 200 (inside budget) ==');
  resetStub([{ hang: true }, { hang: true }, { status: 200, body: CHAT_OK('Timed out twice, answered third.') }]);
  const t3 = Date.now();
  const r3 = await callGeminiText({ ...CHAT_OPTS, timeoutMs: 9_000 });
  const elapsed3 = Date.now() - t3;
  check('third-model reply returned after timeouts', r3.ok === true && (r3 as any).reply === 'Timed out twice, answered third.');
  check('fetch called three times', calls.length === 3, `calls=${calls.length}`);
  check('total time stayed inside the 9 s budget', elapsed3 < 9_000, `${elapsed3}ms`);

  console.log('== 4. Chat: all three attempts fail -> primary error verbatim, all logged ==');
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 500, body: ERR_500 },
    { status: 503, body: ERR_503 }
  ]);
  const r4 = await callGeminiText(CHAT_OPTS);
  check('failed as expected', r4.ok === false);
  if (!r4.ok) {
    check(
      'primary error first sentence verbatim',
      r4.error.startsWith('Gemini service is temporarily unavailable (HTTP 503).'),
      r4.error
    );
    check('primary error mentions HTTP 503, not the later 500', r4.error.includes('(HTTP 503)'));
  }
  check('fetch called three times', calls.length === 3, `calls=${calls.length}`);
  check(
    'every failed attempt logged with model + elapsed + kind',
    ['gemini-3.8-flash', GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_MODEL_2].every(m =>
      errorLogs.some(l => l.includes(`"${m}"`) && l.includes('elapsed') && l.includes('ms'))
    ),
    errorLogs.join(' || ')
  );
  check(
    'log lines carry the failure kind (HTTP 503)',
    errorLogs.some(l => l.includes('HTTP 503'))
  );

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

  console.log('== 7. Chat: 429 -> retried through the whole chain ==');
  resetStub([
    { status: 429, body: ERR_429 },
    { status: 429, body: ERR_429 },
    { status: 200, body: CHAT_OK('After the rate limits, here is the answer.') }
  ]);
  const r7 = await callGeminiText(CHAT_OPTS);
  check('third-model reply returned after 429s', r7.ok === true && (r7 as any).reply === 'After the rate limits, here is the answer.');
  check('fetch called three times', calls.length === 3, `calls=${calls.length}`);
  check('third call used gemini-3.5-flash-lite', calls[2]?.includes(GEMINI_FALLBACK_MODEL_2) === true, calls[2]);

  console.log('== 8. Chat: no key -> no fetch at all ==');
  delete process.env.GEMINI_API_KEY;
  resetStub([{ status: 200, body: CHAT_OK('should never be fetched') }]);
  const r8 = await callGeminiText(CHAT_OPTS);
  check('failed as expected', r8.ok === false);
  check('fetch never called', calls.length === 0, `calls=${calls.length}`);
  if (!r8.ok) check('error is the not-configured message', r8.error === AI_CHAT_NOT_CONFIGURED_MESSAGE);
  process.env.GEMINI_API_KEY = 'test-fake-key-not-real';

  console.log('== 9. Scan (JSON): primary 503 -> second 503 -> third 200 ==');
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 503, body: ERR_503 },
    { status: 200, body: SCAN_OK(JSON.stringify({ isReadable: true, periods: [] })) }
  ]);
  const r9 = await callGeminiJson<any>(SCAN_OPTS);
  check('third-model data returned', r9.ok === true && (r9 as any).data?.isReadable === true);
  check(
    'fetch called three times, lite model third',
    calls.length === 3 && calls[2]?.includes(GEMINI_FALLBACK_MODEL_2) === true,
    calls.join(' | ')
  );

  console.log('== 10. Scan: 400 invalid key -> NO retry ==');
  resetStub([{ status: 400, body: ERR_400_KEY }]);
  const r10 = await callGeminiJson<any>(SCAN_OPTS);
  check('failed as expected', r10.ok === false);
  check('fetch called exactly once (no retry)', calls.length === 1, `calls=${calls.length}`);
  if (!r10.ok) check('error is the invalid-key message', r10.error.includes('Gemini rejected the API key (API_KEY_INVALID)'));

  console.log('== 11. GEMINI_MODEL override dedupes the chain ==');
  process.env.GEMINI_MODEL = GEMINI_FALLBACK_MODEL;
  check(
    'override 3.6-flash -> chain is 3.6-flash -> 3.5-flash-lite',
    JSON.stringify(geminiModelChain()) === JSON.stringify([GEMINI_FALLBACK_MODEL, GEMINI_FALLBACK_MODEL_2]),
    geminiModelChain().join(' -> ')
  );
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 200, body: CHAT_OK('Duplicate skipped, lite answered.') }
  ]);
  const r11 = await callGeminiText(CHAT_OPTS);
  check('reply returned', r11.ok === true && (r11 as any).reply === 'Duplicate skipped, lite answered.');
  check(
    'only two calls, 3.6-flash then 3.5-flash-lite (no 3.8-flash)',
    calls.length === 2 && calls[0]?.includes(GEMINI_FALLBACK_MODEL) === true &&
      calls[1]?.includes(GEMINI_FALLBACK_MODEL_2) === true && !calls.some(u => u.includes('gemini-3.8-flash')),
    calls.join(' | ')
  );
  process.env.GEMINI_MODEL = GEMINI_FALLBACK_MODEL_2;
  check(
    'override 3.5-flash-lite -> chain is lite -> 3.6-flash (duplicate skipped)',
    JSON.stringify(geminiModelChain()) === JSON.stringify([GEMINI_FALLBACK_MODEL_2, GEMINI_FALLBACK_MODEL]),
    geminiModelChain().join(' -> ')
  );
  resetStub([
    { status: 503, body: ERR_503 },
    { status: 200, body: CHAT_OK('Lite primary, 3.6 fallback worked.') }
  ]);
  const r11b = await callGeminiText(CHAT_OPTS);
  check('fallback reply returned', r11b.ok === true && (r11b as any).reply === 'Lite primary, 3.6 fallback worked.');
  check(
    'calls were lite then 3.6-flash',
    calls.length === 2 && calls[0]?.includes(GEMINI_FALLBACK_MODEL_2) === true &&
      calls[1]?.includes(GEMINI_FALLBACK_MODEL) === true,
    calls.join(' | ')
  );
  delete process.env.GEMINI_MODEL;

  console.log('== 12. Timeout messages name the total budget ==');
  resetStub([{ hang: true }, { hang: true }, { hang: true }]);
  const r12 = await callGeminiText({ ...CHAT_OPTS, timeoutMs: 9_000 });
  check('failed as expected', r12.ok === false);
  if (!r12.ok) {
    check(
      'chat timeout message says 9 seconds (the budget)',
      r12.error.startsWith('Gemini took too long to answer (9 seconds).'),
      r12.error
    );
  }
  resetStub([{ hang: true }, { hang: true }, { hang: true }]);
  const r12b = await callGeminiJson<any>({ ...SCAN_OPTS, timeoutMs: 9_000 });
  check('scan timed out as expected', r12b.ok === false);
  if (!r12b.ok) {
    check(
      'scan timeout message says 9 seconds (the budget)',
      r12b.error.startsWith('Gemini scan timed out after 9 seconds.'),
      r12b.error
    );
  }

  console.log('== 13. thinkingConfig low is sent on both paths ==');
  resetStub([{ status: 200, body: CHAT_OK('Low thinking reply.') }]);
  const r13 = await callGeminiText(CHAT_OPTS);
  check('chat call succeeded', r13.ok === true);
  check(
    'chat request has thinkingLevel "low"',
    thinkingLevelOf(bodies[0]) === 'low',
    bodies[0]?.slice(0, 200)
  );
  resetStub([{ status: 200, body: SCAN_OK(JSON.stringify({ isReadable: true, periods: [] })) }]);
  const r13b = await callGeminiJson<any>(SCAN_OPTS);
  check('scan call succeeded', r13b.ok === true);
  check(
    'scan request has thinkingLevel "low"',
    thinkingLevelOf(bodies[0]) === 'low',
    bodies[0]?.slice(0, 200)
  );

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
