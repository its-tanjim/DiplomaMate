/**
 * Harness: Vertex AI backend for the Gemini client (2026-12-07).
 * Verifies, WITHOUT any real credential or network call to Gemini:
 *  1. Unconfigured (no Vertex env, no API key) -> NOT_CONFIGURED, no fetch.
 *  2. AI Studio path unchanged: dummy key, no Vertex env -> aistudio
 *     target with the generativelanguage URL + x-goog-api-key header.
 *  3. Vertex env gating: project + location + synthetic service-account
 *     JSON -> isVertexConfigured() true; endpoint URL is the regional
 *     Vertex URL; a token mint with the fake key fails gracefully
 *     (non-retryable 503, no crash, no secret in the error).
 *  4. Model chain unchanged (3.8-flash -> 3.6-flash -> 3.5-flash-lite).
 *  5. Invalid Vertex JSON (bad JSON / missing fields) -> not configured,
 *     no crash.
 * Run: npx tsx scripts/test_vertex.ts
 */
import {
  getGeminiRequestTarget,
  getVertexEndpoint,
  getVertexServiceAccount,
  isGeminiConfigured,
  isVertexConfigured,
  callGeminiText,
  geminiModelChain,
  AI_CHAT_NOT_CONFIGURED_MESSAGE
} from '../src/services/geminiClient';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) {
    pass++;
    console.log(`PASS: ${name}`);
  } else {
    fail++;
    console.log(`FAIL: ${name}${extra ? ' — ' + extra : ''}`);
  }
}

const FAKE_SA = JSON.stringify({
  type: 'service_account',
  project_id: 'diplomamate-516006',
  private_key_id: 'fake-key-id-for-harness-only',
  private_key: '-----BEGIN PRIVATE KEY-----\nMIIFakeKeyForHarnessOnlyNotARealCredential1234567890\n-----END PRIVATE KEY-----\n',
  client_email: 'diplomamate-vertex@diplomamate-516006.iam.gserviceaccount.com',
  client_id: '1234567890',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token'
});

function clearEnv() {
  delete process.env.VERTEX_PROJECT_ID;
  delete process.env.VERTEX_LOCATION;
  delete process.env.VERTEX_SERVICE_ACCOUNT_JSON;
  delete process.env.GEMINI_API_KEY;
}

async function main() {
  // 1. Unconfigured.
  clearEnv();
  check('1. unconfigured -> isGeminiConfigured() false', isGeminiConfigured() === false);
  check('1. unconfigured -> isVertexConfigured() false', isVertexConfigured() === false);
  const uncfg = await callGeminiText({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    timeoutMs: 5000
  });
  check(
    '1. unconfigured -> callGeminiText returns NOT_CONFIGURED, no fetch',
    uncfg.ok === false && (uncfg as any).error === AI_CHAT_NOT_CONFIGURED_MESSAGE && (uncfg as any).status === 503,
    JSON.stringify(uncfg).slice(0, 200)
  );

  // 2. AI Studio path unchanged.
  clearEnv();
  process.env.GEMINI_API_KEY = 'dummy-key-for-harness-only';
  check('2. aistudio -> isVertexConfigured() false', isVertexConfigured() === false);
  check('2. aistudio -> isGeminiConfigured() true', isGeminiConfigured() === true);
  const t2 = await getGeminiRequestTarget('gemini-3.8-flash');
  check(
    '2. aistudio -> target backend aistudio',
    t2 !== null && t2.backend === 'aistudio',
    JSON.stringify(t2)?.slice(0, 200)
  );
  check(
    '2. aistudio -> URL is the generativelanguage endpoint',
    t2 !== null && t2.url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    t2?.url
  );
  check(
    '2. aistudio -> header carries the API key, no Bearer token',
    t2 !== null && (t2.headers as any)['x-goog-api-key'] === 'dummy-key-for-harness-only' && !('Authorization' in t2.headers),
    JSON.stringify(t2?.headers)
  );

  // 3. Vertex env gating + endpoint shape (no token mint yet).
  clearEnv();
  process.env.VERTEX_PROJECT_ID = 'diplomamate-516006';
  process.env.VERTEX_LOCATION = 'us-central1';
  process.env.VERTEX_SERVICE_ACCOUNT_JSON = FAKE_SA;
  check('3. vertex -> isVertexConfigured() true', isVertexConfigured() === true);
  check('3. vertex -> service account parses (client_email present)', (getVertexServiceAccount() as any)?.client_email === 'diplomamate-vertex@diplomamate-516006.iam.gserviceaccount.com');
  check(
    '3. vertex -> endpoint is the regional Vertex URL',
    getVertexEndpoint('gemini-3.8-flash') === 'https://us-central1-aiplatform.googleapis.com/v1/projects/diplomamate-516006/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent',
    getVertexEndpoint('gemini-3.8-flash')
  );
  check(
    '3. vertex -> default location is us-central1 when VERTEX_LOCATION unset',
    (() => {
      delete process.env.VERTEX_LOCATION;
      const u = getVertexEndpoint('gemini-3.6-flash');
      process.env.VERTEX_LOCATION = 'us-central1';
      return u.startsWith('https://us-central1-aiplatform.googleapis.com/');
    })()
  );

  // 3b. Fake key cannot mint a token -> graceful non-retryable failure, no secret leaked.
  const t3 = await getGeminiRequestTarget('gemini-3.8-flash');
  check('3b. vertex fake key -> target is null (token mint failed, no crash)', t3 === null);
  const chat3 = await callGeminiText({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    timeoutMs: 30000
  });
  check(
    '3b. vertex fake key -> callGeminiText fails non-retryable with a Vertex message',
    chat3.ok === false && (chat3 as any).status === 503 && (chat3 as any).retryable === false && String((chat3 as any).error || '').includes('Vertex'),
    JSON.stringify(chat3).slice(0, 300)
  );
  check(
    '3b. vertex fake key -> error leaks no credential material',
    !String((chat3 as any).error || '').includes('MIIFakeKey') && !String((chat3 as any).error || '').includes('private_key'),
    String((chat3 as any).error || '').slice(0, 300)
  );

  // 4. Model chain unchanged.
  check(
    '4. model chain unchanged (3.8 -> 3.6 -> 3.5-lite)',
    JSON.stringify(geminiModelChain()) === JSON.stringify(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']),
    JSON.stringify(geminiModelChain())
  );

  // 5. Invalid Vertex JSON -> not configured, no crash.
  clearEnv();
  process.env.VERTEX_PROJECT_ID = 'diplomamate-516006';
  process.env.VERTEX_SERVICE_ACCOUNT_JSON = '{not-json';
  check('5. bad Vertex JSON -> isVertexConfigured() false', isVertexConfigured() === false);
  process.env.VERTEX_SERVICE_ACCOUNT_JSON = JSON.stringify({ type: 'service_account' });
  check('5. Vertex JSON without client_email/private_key -> isVertexConfigured() false', isVertexConfigured() === false);

  clearEnv();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(err => {
  console.error('HARNESS CRASH:', err);
  process.exit(1);
});
