// Cache + circuit-breaker harness.
//
// Covers the pure cache/breaker state machines with fake clocks, the
// public-vs-authenticated Cache-Control decision, gazette cache-key
// separation, the Gemini logical-call breaker accounting with a
// stubbed fetch, and static checks that every write/sync hook in
// server.ts / gazetteIndexer.ts invalidates the right cache.
//
// Run: npx tsx scripts/test_cache_breaker.ts (exit 0 = all green).
import { readFileSync } from 'node:fs';
import {
  TtlCache,
  cacheControlForPublicGet,
  hasAuthenticatedCacheMarker,
  stableCacheKey
} from '../server/responseCache';
import { CircuitBreaker } from '../server/circuitBreaker';
import {
  callGeminiText,
  getGeminiCircuitBreakerSnapshot,
  resetGeminiCircuitBreakers
} from '../src/services/geminiClient';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}

console.log('TTL cache');
{
  let now = 1_000;
  const cache = new TtlCache<string>({ maxEntries: 3, now: () => now });
  cache.set('a', 'A', 500);
  check('hit before expiry', cache.get('a') === 'A');
  now += 499;
  check('still hit at TTL-1ms', cache.get('a') === 'A');
  now += 1;
  check('expired at TTL', cache.get('a') === undefined);
  check('expired entry pruned', cache.size === 0);

  cache.set('catalog:subjects:1', 'one', 10_000);
  cache.set('catalog:coverage:1', 'two', 10_000);
  cache.set('results:gazette:1', 'three', 10_000);
  check('bounded size evicts oldest', cache.size === 3);
  cache.set('jobs:enriched-all', 'jobs', 10_000);
  check('oldest evicted on overflow', cache.get('catalog:subjects:1') === undefined && cache.size === 3);

  const removed = cache.invalidatePrefix('catalog:');
  check('prefix invalidation removes only its family', removed === 1 && cache.get('results:gazette:1') === 'three');
  check('exact invalidation removes jobs list', cache.invalidateExact('jobs:enriched-all') === 1 && cache.get('jobs:enriched-all') === undefined);
  check('invalidate falls back to prefix', cache.invalidate('results:') === 1 && cache.size === 0);
}

console.log('Cache keys + headers');
{
  const rollA = stableCacheKey('results:gazette', { roll: '843906' });
  const rollB = stableCacheKey('results:gazette', { roll: '843900' });
  const rollAReordered = stableCacheKey('results:gazette', { extra: 'x', roll: '843906' });
  const rollAReordered2 = stableCacheKey('results:gazette', { roll: '843906', extra: 'x' });
  check('different rolls do not collide', rollA !== rollB);
  check('extra params change the key', rollA !== rollAReordered);
  check('object key order does not change the key', rollAReordered === rollAReordered2);
  check(
    'array params stay order-sensitive',
    stableCacheKey('results:individual', { semester: ['1', '2'] }) !==
      stableCacheKey('results:individual', { semester: ['2', '1'] })
  );
  check(
    'admin catalog visibility is a distinct key dimension',
    stableCacheKey('catalog:subjects', { query: {}, allowInactive: true }) !==
      stableCacheKey('catalog:subjects', { query: {}, allowInactive: false })
  );

  check(
    'unauthed public GET gets public Cache-Control',
    cacheControlForPublicGet({}, 'dm_session', 600) === 'public, max-age=600, stale-while-revalidate=300'
  );
  check(
    'Authorization header keeps no-store (null public header)',
    cacheControlForPublicGet({ authorization: 'Bearer x' }, 'dm_session', 600) === null
  );
  check(
    'session cookie keeps no-store (null public header)',
    cacheControlForPublicGet({ cookie: 'theme=dark; dm_session=abc' }, 'dm_session', 600) === null
  );
  check(
    'unrelated cookie still counts as public',
    cacheControlForPublicGet({ cookie: 'theme=dark' }, 'dm_session', 60) ===
      'public, max-age=60, stale-while-revalidate=300'
  );
  check('auth marker helper mirrors middleware rule', hasAuthenticatedCacheMarker({ cookie: 'dm_session=' }, 'dm_session'));
}

console.log('Circuit breaker');
{
  let now = 10_000;
  const transitions: string[] = [];
  const breaker = new CircuitBreaker({
    name: 'Test',
    failureThreshold: 3,
    cooldownMs: 1_800_000,
    now: () => now,
    logger: (m) => transitions.push(m)
  });
  check('closed admits calls', breaker.tryAcquire() === true);
  breaker.recordFailure();
  breaker.recordFailure();
  check('two failures stay closed', breaker.getState() === 'closed' && breaker.tryAcquire() === true);
  breaker.recordFailure();
  check('third consecutive failure opens', breaker.getState() === 'open');
  check('open rejects calls', breaker.tryAcquire() === false);
  now += 1_799_999;
  check('still open before cooldown ends', breaker.getState() === 'open' && breaker.tryAcquire() === false);
  now += 1;
  check('cooldown elapsed -> half-open', breaker.getState() === 'half-open');
  check('half-open admits one probe', breaker.tryAcquire() === true);
  check('second concurrent probe rejected', breaker.tryAcquire() === false);
  breaker.recordSuccess();
  check('probe success closes', breaker.getState() === 'closed' && breaker.snapshot().consecutiveFailures === 0);

  breaker.recordFailure();
  breaker.recordFailure();
  breaker.recordFailure();
  check('re-opens after 3 new failures', breaker.getState() === 'open');
  now += 1_800_000;
  check('second probe admitted', breaker.tryAcquire() === true);
  breaker.recordFailure();
  check('probe failure re-opens', breaker.getState() === 'open');
  check('re-opened breaker rejects', breaker.tryAcquire() === false);
  check('operator bypass admits one probe', breaker.tryAcquire({ bypassOpen: true }) === true);
  check('bypass probe is still single-flight', breaker.tryAcquire({ bypassOpen: true }) === false);
  breaker.recordSuccess();
  check('bypass probe success closes', breaker.getState() === 'closed');
  check(
    'transitions logged once each',
    transitions.filter(t => t.includes('closed -> open')).length === 2 &&
      transitions.filter(t => t.includes('half-open -> closed')).length === 2,
    transitions.join(' | ')
  );
  check('paused message names retry time', breaker.pausedMessage('Sync').includes('paused after repeated failures'));
}

console.log('Static wiring checks');
{
  const server = readFileSync('server.ts', 'utf-8');
  const indexer = readFileSync('server/gazetteIndexer.ts', 'utf-8');
  const gemini = readFileSync('src/services/geminiClient.ts', 'utf-8');

  check('middleware no-store rule untouched', server.includes("res.setHeader('Cache-Control', 'no-store')"));
  check('X-Cache diagnostic header wired', server.includes("res.setHeader('X-Cache', cacheStatus)"));
  check('catalog TTL 3600', server.includes('CATALOG_CACHE_TTL_SECONDS = 3600'));
  check('notices TTL 300', server.includes('BTEB_NOTICES_CACHE_TTL_SECONDS = 300'));
  check('jobs TTL 60', server.includes('JOBS_LIST_CACHE_TTL_SECONDS = 60'));
  check('results TTL 600', server.includes('RESULT_CACHE_TTL_SECONDS = 600'));
  check('catalog key carries allowInactive', server.includes("stableCacheKey('catalog:subjects', { query: req.query, allowInactive })"));
  check('catalog writes invalidate', (server.match(/invalidateCatalogCache\(\)/g) || []).length >= 4);
  check('jobs list cached, filters per request', server.includes('jobsListCache.get(JOBS_LIST_CACHE_KEY)') && server.includes('const filtered = enrichedAll.filter'));
  check('job writes invalidate', (server.match(/invalidateJobsCache\(\)/g) || []).length >= 8);
  check('notices key carries sync fingerprint', server.includes('lastSyncAttemptAt: btebNoticesCache.lastSyncAttemptAt'));
  check('notices sync invalidates', server.includes('btebNoticesCircuitBreaker.recordSuccess();\n    invalidateBtebNoticesCache();'));
  check('BTEB admin bypass wired', server.includes('bypassCircuitBreaker: adminForceBypass') && server.includes("bypassCircuitBreaker: syncSession.role === 'system_admin'"));
  check('Careerjet paused message wired', server.includes("careerjetCircuitBreaker.pausedMessage('Careerjet API sync')"));
  check('Careerjet fetch failure counts, local failure does not', server.includes('if (!careerjetFetchSucceeded) careerjetCircuitBreaker.recordFailure();'));
  check('Resend fails fast through false path', server.includes('Resend circuit open; failing fast') && server.includes('resendCircuitBreaker.recordFailure();'));
  check('result import/delete invalidate', (server.match(/invalidateResultCaches\(\)/g) || []).length >= 3);
  check('gazette unavailable answers not cached', server.includes("return res.status(200).json({ success: true, available: false, reason: lookup.status, source: 'bteb_gazette' });"));
  check('indexer notifies on full build', indexer.includes('notifyGazetteIndexUpdated();\n  log(\'done\''));
  check('indexer notifies per chunk file write', indexer.includes('if (written > 0) notifyGazetteIndexUpdated();'));
  check('indexer notifies on partial-write failure', indexer.includes('if (fileWriteAttempted) notifyGazetteIndexUpdated();'));
  check('server registers gazette invalidation', server.includes('onGazetteIndexUpdated(() => {\n  invalidateResultCaches();\n});'));
  check('Gemini breaker wraps JSON + text calls', (gemini.match(/breaker\.tryAcquire\(\)/g) || []).length === 2);
  check('Gemini logical outcome recorded once per call', (gemini.match(/recordGeminiBreakerOutcome\(result, backend, breaker\)/g) || []).length === 2);
}

console.log('Gemini breaker accounting (stubbed fetch)');
async function geminiChecks() {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  let fetchCalls = 0;
  let mode: 'fail503' | 'badkey' | 'ok' = 'fail503';
  (globalThis as any).fetch = async () => {
    fetchCalls += 1;
    if (mode === 'ok') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok reply' }] } }] })
      };
    }
    if (mode === 'badkey') {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } })
      };
    }
    return {
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ error: { message: 'The service is currently unavailable.' } })
    };
  };
  console.error = () => {};
  process.env.GEMINI_API_KEY = 'dummy-key-for-harness-only';
  delete process.env.VERTEX_PROJECT_ID;
  delete process.env.VERTEX_SERVICE_ACCOUNT_JSON;
  resetGeminiCircuitBreakers();

  const opts = { contents: [{ role: 'user' as const, parts: [{ text: 'hi' }] }], timeoutMs: 30_000 };
  const r1 = await callGeminiText(opts);
  check('logical call 1 fails after model chain', r1.ok === false && fetchCalls === 3, `calls=${fetchCalls}`);
  check('one logical failure counted once', getGeminiCircuitBreakerSnapshot().consecutiveFailures === 1);
  const r2 = await callGeminiText(opts);
  check('logical call 2 counted', r2.ok === false && getGeminiCircuitBreakerSnapshot().consecutiveFailures === 2);
  const r3 = await callGeminiText(opts);
  check('third logical failure opens breaker', r3.ok === false && getGeminiCircuitBreakerSnapshot().state === 'open');
  const callsBeforeOpenCall = fetchCalls;
  const r4 = await callGeminiText(opts);
  check('open breaker fails fast without fetch', r4.ok === false && fetchCalls === callsBeforeOpenCall);
  check('open failure is a 503 service error', r4.ok === false && (r4 as any).status === 503 && String((r4 as any).error).includes('temporarily unavailable'));

  resetGeminiCircuitBreakers();
  mode = 'badkey';
  const r5 = await callGeminiText(opts);
  check('AI Studio bad-key still fails immediately', r5.ok === false && (r5 as any).retryable === false);
  check('AI Studio bad-key does not pause later calls', getGeminiCircuitBreakerSnapshot().state === 'closed');
  mode = 'ok';
  const r6 = await callGeminiText(opts);
  check('call after bad-key still reaches upstream', r6.ok === true);

  console.error = originalError;
  globalThis.fetch = originalFetch;
  delete process.env.GEMINI_API_KEY;
  resetGeminiCircuitBreakers();
}

geminiChecks()
  .then(() => {
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error('HARNESS CRASH:', err);
    process.exit(1);
  });
