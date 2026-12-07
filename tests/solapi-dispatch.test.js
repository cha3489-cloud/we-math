import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { selectProvider, runDispatch, loadSolapiConfig, MANUAL_RECONCILE_LOG, RECORD_FAILURE_LOG } from '../supabase/functions/parent-message-dispatch/domain.ts';

const root = resolve(import.meta.dirname, '..');
// Fixture values only: none of these are real credentials, identifiers, tokens or phone numbers.
const SECRET = 'fixture-secret-VALUE-0001';
const API_KEY = 'FIXTUREKEY0001';
const NONCE = 'c'.repeat(64);
const TOKEN = 'Q2xhdWRlLXRlc3QtdG9rZW4tbm90LWEtc2VjcmV0LXg';
const PHONE = '010-9876-5432';
const NAME = '김하나';
const LIVE_ENV = Object.freeze({
  PARENT_MESSAGE_PROVIDER: 'kakao_alimtalk',
  SOLAPI_LIVE_ENABLED: 'true',
  SOLAPI_API_KEY: API_KEY,
  SOLAPI_API_SECRET: SECRET,
  SOLAPI_PF_ID: 'KA01PF-FIXTURE',
  SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID: 'KA01TP-FIXTURE',
  SOLAPI_SENDER_NUMBER: '0212345678',
  SOLAPI_RECIPIENT_ALLOWLIST: '010-9876-5432, 01011112222',
  SOLAPI_REPORT_BASE_URL: 'https://sequencemath.co.kr/report/',
});
const claim = (patch = {}) => ({
  message_id: '00000000-0000-4000-8000-000000000001', attempt_no: 1, claim_nonce: NONCE, lease_expires_at: '2099-11-18T10:05:00Z',
  template_code: 'daily_report', template_version: 1, recipient_phone: PHONE, student_name: NAME, lesson_date: '2099-11-18', report_token: TOKEN,
  ...patch,
});
const accepted = () => ({ status: 200, text: async () => JSON.stringify({ messageList: [{ messageId: 'M4V-FIXTURE-1', statusCode: '2000' }], failedMessageList: [] }) });

function harness({ env = LIVE_ENV, claims = [claim()], fetchImpl = async () => accepted(), recordImpl = async () => ({ data: 'sent', error: null }) } = {}) {
  const fetches = [];
  const rpcs = [];
  const logs = [];
  const deps = {
    env,
    now: () => Date.parse('2099-11-18T10:00:00Z'),
    randomBytes: (n) => new Uint8Array(n).fill(7),
    fetch: async (url, init) => { fetches.push({ url, init }); return fetchImpl(url, init); },
    rpc: async (name, args) => {
      rpcs.push({ name, args });
      if (name.startsWith('service_claim')) return { data: claims, error: null };
      if (name === 'service_record_delivery_result') return recordImpl(args);
      return { data: null, error: { message: 'unexpected rpc' } };
    },
    log: (...args) => logs.push(args),
  };
  return { deps, fetches, rpcs, logs, run: () => runDispatch(deps) };
}
const recordCalls = (rpcs) => rpcs.filter((c) => c.name === 'service_record_delivery_result').map((c) => c.args);

describe('live provider gates (no fetch unless every gate passes)', () => {
  it('keeps network-free dry_run as the default', async () => {
    const h = harness({ env: {}, claims: [{ message_id: 'm', attempt_no: 1, claim_nonce: NONCE, template_code: 'attendance_present', template_version: 1, body: 'x', recipient_phone: PHONE, idempotency_key: 'k' }] });
    const out = await h.run();
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ dry_run: true, sent: 1 });
    expect(h.fetches).toEqual([]);
    expect(h.rpcs[0]).toEqual({ name: 'service_claim_parent_messages', args: { p_provider: 'dry_run', p_limit: 20 } });
    expect(selectProvider({}).name).toBe('dry_run');
  });

  const missing = [
    ['provider flag absent', { PARENT_MESSAGE_PROVIDER: undefined }],
    ['live flag absent', { SOLAPI_LIVE_ENABLED: undefined }],
    ['live flag not exactly true', { SOLAPI_LIVE_ENABLED: 'TRUE' }],
    ['api key missing', { SOLAPI_API_KEY: '' }],
    ['api key malformed', { SOLAPI_API_KEY: 'bad key!' }],
    ['api secret missing', { SOLAPI_API_SECRET: undefined }],
    ['pfId missing', { SOLAPI_PF_ID: undefined }],
    ['pfId malformed', { SOLAPI_PF_ID: 'bad pf id!' }],
    ['template mapping missing', { SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID: undefined }],
    ['template mapping malformed', { SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID: 'bad template!' }],
    ['sender missing', { SOLAPI_SENDER_NUMBER: undefined }],
    ['sender malformed rather than silently normalized', { SOLAPI_SENDER_NUMBER: '02-1234-5678' }],
    ['allowlist missing', { SOLAPI_RECIPIENT_ALLOWLIST: undefined }],
    ['allowlist has an invalid entry', { SOLAPI_RECIPIENT_ALLOWLIST: '010-9876-5432,abc' }],
    ['report URL missing', { SOLAPI_REPORT_BASE_URL: undefined }],
    ['report URL not approved', { SOLAPI_REPORT_BASE_URL: 'https://evil.example/report/' }],
    ['report URL alternate path', { SOLAPI_REPORT_BASE_URL: 'https://sequencemath.co.kr/admin/' }],
  ];
  for (const [label, patch] of missing) {
    it(`${label} => no claim, no fetch, fixed value-free error`, async () => {
      const env = { ...LIVE_ENV, ...patch };
      const h = harness({ env });
      const out = await h.run();
      expect(h.fetches).toEqual([]);
      if (env.PARENT_MESSAGE_PROVIDER === undefined) {
        // Provider flag absent means the default dry_run path: still never touches SOLAPI.
        expect(h.rpcs[0].name).toBe('service_claim_parent_messages');
      } else {
        expect(out.status).toBe(503);
        expect(h.rpcs).toEqual([]);
        expect(Object.keys(out.body).sort()).toEqual(['code', 'error']);
        expect(out.body.code).toMatch(/^solapi_[a-z_]+$/);
        expect(JSON.stringify(out.body)).not.toMatch(/FIXTURE|fixture|9876|0212|evil/);
      }
    });
  }

  it('refuses the live provider when only the provider flag is set', () => {
    expect(() => selectProvider({ PARENT_MESSAGE_PROVIDER: 'kakao_alimtalk' })).toThrow(/not enabled/);
    expect(() => selectProvider({ PARENT_MESSAGE_PROVIDER: 'sms' })).toThrow(/unsupported/);
    let error;
    try { loadSolapiConfig({ ...LIVE_ENV, SOLAPI_LIVE_ENABLED: 'false' }); } catch (e) { error = e; }
    expect(error.code).toBe('solapi_live_disabled');
    expect(String(error.message)).not.toContain(SECRET);
  });
});

describe('live claim selection', () => {
  it('claims only approved daily_report v1 rows for allowlisted recipients through the dedicated RPC', async () => {
    const h = harness();
    await h.run();
    expect(h.rpcs[0]).toEqual({
      name: 'service_claim_solapi_daily_reports',
      args: { p_template_code: 'daily_report', p_template_version: 1, p_allowlist: ['01098765432', '01011112222'], p_limit: 10 },
    });
    expect(h.rpcs.some((c) => c.name === 'service_claim_parent_messages')).toBe(false);
  });

  it('never fetches for a claimed row with an unknown template code/version, non-allowlisted recipient or missing canonical field', async () => {
    const bad = [
      claim({ template_code: 'attendance_present' }),
      claim({ template_version: 2 }),
      claim({ recipient_phone: '010-5555-6666' }),
      claim({ student_name: null }),
      claim({ lesson_date: null }),
      claim({ report_token: null }),
    ];
    const h = harness({ claims: bad });
    const out = await h.run();
    expect(h.fetches).toEqual([]);
    expect(recordCalls(h.rpcs).map((r) => [r.p_outcome, r.p_result_code])).toEqual([
      ['failed', 'unsupported_template'], ['failed', 'unsupported_template'], ['failed', 'recipient_not_allowlisted'],
      ['failed', 'invalid_student_name'], ['failed', 'invalid_lesson_date'], ['failed', 'invalid_report_url'],
    ]);
    expect(out.body).toMatchObject({ claimed: 6, failed: 6, sent: 0 });
  });
});

describe('live send', () => {
  it('posts exactly the approved payload with HMAC auth and records the provider messageId before reporting sent', async () => {
    const order = [];
    const h = harness({
      fetchImpl: async () => { order.push('fetch'); return accepted(); },
      recordImpl: async () => { order.push('record'); return { data: 'sent', error: null }; },
    });
    const out = await h.run();
    expect(h.fetches).toHaveLength(1);
    const { url, init } = h.fetches[0];
    expect(url).toBe('https://api.solapi.com/messages/v4/send-many/detail');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers.Authorization).toMatch(new RegExp(`^HMAC-SHA256 apiKey=${API_KEY}, date=2099-11-18T10:00:00\\.000Z, salt=(07){16}, signature=[0-9a-f]{64}$`));
    const body = JSON.parse(init.body);
    expect(body).toEqual({
      messages: [{
        to: '01098765432', from: '0212345678', type: 'ATA',
        kakaoOptions: { pfId: 'KA01PF-FIXTURE', templateId: 'KA01TP-FIXTURE', disableSms: true,
          variables: { '#{학생명}': NAME, '#{수업일}': '11월 18일', '#{button-url-01}': `sequencemath.co.kr/report/#access=${TOKEN}` } },
        customFields: { ref: '00000000-0000-4000-8000-000000000001' },
      }],
      strict: true, showMessageList: true,
    });
    expect(init.body).not.toContain(NONCE);
    expect(init.body).not.toContain(SECRET);
    expect(order).toEqual(['fetch', 'record']);
    expect(recordCalls(h.rpcs)).toEqual([{
      p_message_id: '00000000-0000-4000-8000-000000000001', p_attempt_no: 1, p_claim_nonce: NONCE, p_outcome: 'sent',
      p_result_code: 'accepted', p_provider_request_id: 'M4V-FIXTURE-1', p_dry_run: false,
    }]);
    expect(out).toEqual({ status: 200, body: { claimed: 1, sent: 1, failed: 0, retryable: 0, manual_reconcile: 0, unrecorded: 0, dry_run: false } });
  });

  const matrix = [
    ['2xx + failedMessageList', { status: 200, text: async () => JSON.stringify({ messageList: [], failedMessageList: [{ statusCode: '3034' }] }) }, 'failed', 'solapi_3034'],
    ['2xx without messageId', { status: 200, text: async () => JSON.stringify({ groupInfo: {} }) }, 'unknown', 'accepted_without_message_id'],
    ['400 template failure', { status: 400, text: async () => JSON.stringify({ errorCode: 'ValidationError' }) }, 'failed', 'http_400'],
    ['429 proven not accepted', { status: 429, text: async () => JSON.stringify({ errorCode: 'TooManyRequests' }) }, 'retryable', 'http_429'],
    ['503 structured error is still ambiguous', { status: 503, text: async () => JSON.stringify({ errorCode: 'Unavailable' }) }, 'unknown', 'http_503_unproven'],
    ['502 unproven', { status: 502, text: async () => '<html>' }, 'unknown', 'http_502_unproven'],
    ['response body lost', { status: 200, text: async () => { throw new Error('aborted'); } }, 'unknown', 'response_lost'],
  ];
  for (const [label, response, outcome, code] of matrix) {
    it(`${label} => ${outcome}`, async () => {
      const h = harness({ fetchImpl: async () => response });
      const out = await h.run();
      expect(h.fetches).toHaveLength(1);
      expect(recordCalls(h.rpcs).map((r) => [r.p_outcome, r.p_result_code, r.p_provider_request_id])).toEqual([[outcome, code, null]]);
      expect(out.body.sent).toBe(0);
      if (outcome === 'unknown') expect(out.body.manual_reconcile).toBe(1);
    });
  }

  it('network error or timeout => manual reconciliation, exactly one fetch, no retry', async () => {
    for (const error of [new TypeError('fetch failed'), Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' })]) {
      const h = harness({ fetchImpl: async () => { throw error; } });
      const out = await h.run();
      expect(h.fetches).toHaveLength(1);
      expect(recordCalls(h.rpcs).map((r) => [r.p_outcome, r.p_result_code])).toEqual([['unknown', 'network_unknown']]);
      expect(out.body).toMatchObject({ sent: 0, retryable: 0, manual_reconcile: 1 });
      expect(h.fetches[0].init.signal).toBeDefined();
    }
  });

  it('acceptance followed by a DB record failure => manual reconciliation with the provider id kept, no retry', async () => {
    const h = harness({ recordImpl: async (args) => (args.p_outcome === 'sent' ? { data: null, error: { message: 'db down 010-9876-5432' } } : { data: 'failed', error: null }) });
    const out = await h.run();
    expect(h.fetches).toHaveLength(1);
    expect(recordCalls(h.rpcs).map((r) => [r.p_outcome, r.p_result_code, r.p_provider_request_id])).toEqual([
      ['sent', 'accepted', 'M4V-FIXTURE-1'], ['unknown', 'record_failed_after_send', 'M4V-FIXTURE-1'],
    ]);
    expect(out.status).toBe(502);
    expect(out.body).toMatchObject({ sent: 0, unrecorded: 1, manual_reconcile: 1 });
    expect(h.logs).toEqual([[RECORD_FAILURE_LOG], [MANUAL_RECONCILE_LOG]]);
  });

  it('never puts secrets, recipients, names, tokens or claim nonces into logs or responses', async () => {
    const scenarios = [
      async () => { throw new Error(`boom ${SECRET} ${PHONE} ${NAME} ${TOKEN} ${NONCE}`); },
      async () => ({ status: 500, text: async () => `${SECRET} ${PHONE} ${NAME}` }),
    ];
    for (const fetchImpl of scenarios) {
      const h = harness({ fetchImpl, recordImpl: async () => ({ data: null, error: { message: `${PHONE} ${NAME}` } }) });
      const out = await h.run();
      const text = JSON.stringify([out, h.logs, recordCalls(h.rpcs).map(({ p_claim_nonce, ...rest }) => rest)]);
      for (const canary of [SECRET, API_KEY, '9876', NAME, TOKEN, NONCE]) expect([canary, text.includes(canary)]).toEqual([canary, false]);
    }
  });
});

describe('source hygiene', () => {
  it('builds no SMS/LMS message and reads credentials only from server env in the edge function', () => {
    const shared = readFileSync(resolve(root, 'supabase/functions/_shared/solapi.ts'), 'utf8');
    const domain = readFileSync(resolve(root, 'supabase/functions/parent-message-dispatch/domain.ts'), 'utf8');
    const index = readFileSync(resolve(root, 'supabase/functions/parent-message-dispatch/index.ts'), 'utf8');
    // The only SMS mention allowed is the explicit disable flag.
    expect(shared.match(/sms|lms/gi)).toEqual(['Sms']);
    expect(shared).toContain('disableSms: true');
    expect(domain).not.toMatch(/sms|lms/i);
    expect(index).toContain('Deno.env.toObject()');
    for (const src of [shared, domain, index]) {
      expect(src).not.toMatch(/console\.(log|error|warn|info)\([^)]*(secret|phone|name|token|nonce|error)/i);
      expect(src).not.toMatch(/KA01[A-Z]{2}[0-9]/);
    }
  });
});
