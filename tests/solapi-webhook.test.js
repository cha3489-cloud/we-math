import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { handleSolapiWebhook, WEBHOOK_SIGNATURE_HEADER } from '../supabase/functions/solapi-webhook/handler.ts';

const root = resolve(import.meta.dirname, '..');
const SECRET = 'fixture-webhook-secret';
const NOW = 4_100_000_000;
const sign = (ts, raw, secret = SECRET) => {
  const key = createHash('sha1').update(secret, 'utf8').digest('hex');
  return createHmac('sha256', key).update(Buffer.concat([Buffer.from(`${ts}.`), Buffer.from(raw)])).digest('hex');
};
const request = (raw, { ts = NOW, signature, signatureHeader, method = 'POST' } = {}) => new Request('https://example.invalid/functions/v1/solapi-webhook', {
  method,
  headers: { 'content-type': 'application/json', [WEBHOOK_SIGNATURE_HEADER]: signatureHeader ?? `t=${ts},v1=${signature ?? sign(ts, raw)}` },
  body: method === 'POST' ? raw : undefined,
});
function harness({ env = { SOLAPI_WEBHOOK_SECRET: SECRET }, receipt = async () => ({ data: 'recorded', error: null }) } = {}) {
  const calls = [];
  const logs = [];
  const deps = {
    env, nowSeconds: () => NOW, log: (...a) => logs.push(a),
    rpc: async (name, args) => { calls.push({ name, args }); return receipt(args); },
  };
  return { calls, logs, handle: (req) => handleSolapiWebhook(req, deps) };
}
const body = async (res) => ({ status: res.status, json: await res.json() });

describe('solapi-webhook', () => {
  it('records a correctly signed delivered receipt by provider message id', async () => {
    const raw = '[{"messageId":"M4V-FIXTURE-1","statusCode":"4000","to":"01098765432"}]';
    const h = harness();
    expect(await body(await h.handle(request(raw)))).toEqual({ status: 200, json: { received: 1, recorded: 1, duplicate: 0, ignored: 0, unmatched: 0 } });
    expect(h.calls).toEqual([{ name: 'service_record_solapi_receipt', args: { p_provider_message_id: 'M4V-FIXTURE-1', p_outcome: 'delivered', p_result_code: 'solapi_4000' } }]);
  });

  it('rejects invalid, stale, future and missing signatures before parsing or touching the database', async () => {
    const raw = '[{"messageId":"M1","statusCode":"4000"}]';
    const h = harness();
    const cases = [
      request(raw, { signature: sign(NOW, raw, 'wrong') }),
      request(raw, { ts: NOW - 301 }),
      request(raw, { ts: NOW + 301 }),
      request(raw, { signatureHeader: `t=${NOW},v1=` }),
      request(raw, { signatureHeader: `v1=${sign(NOW, raw)}` }),
      request(raw, { signatureHeader: `t=${NOW}` }),
      request(raw, { signatureHeader: `t=${NOW},t=${NOW},v1=${sign(NOW, raw)}` }),
      request(raw, { signatureHeader: `t=${NOW},v1=${sign(NOW, raw)},v1=${sign(NOW, raw)}` }),
      new Request('https://example.invalid/', { method: 'POST', body: raw }),
    ];
    for (const req of cases) expect(await body(await h.handle(req))).toEqual({ status: 401, json: { error: 'invalid signature' } });
    expect(h.calls).toEqual([]);
  });

  it('verifies the raw bytes: a semantically equal reserialized body with the original signature fails', async () => {
    const raw = '[{"messageId":"M1","statusCode":"4000"}]';
    const reserialized = JSON.stringify(JSON.parse(raw), null, 2);
    const h = harness();
    const res = await h.handle(request(reserialized, { signature: sign(NOW, raw) }));
    expect(res.status).toBe(401);
    expect(h.calls).toEqual([]);
  });

  it('is disabled (503, no database call) without the webhook secret, and only accepts POST', async () => {
    const raw = '[]';
    const off = harness({ env: {} });
    expect((await off.handle(request(raw))).status).toBe(503);
    expect(off.calls).toEqual([]);
    expect((await harness().handle(request(raw, { method: 'GET' }))).status).toBe(405);
  });

  it('is duplicate-safe and reports out-of-order terminal events without regressing state', async () => {
    const results = ['recorded', 'duplicate', 'ignored_terminal'];
    const h = harness({ receipt: async () => ({ data: results.shift(), error: null }) });
    const raw = JSON.stringify([
      { messageId: 'M1', statusCode: '4000' },
      { messageId: 'M1', statusCode: '4000' },
      { messageId: 'M1', statusCode: '3104' },
      { messageId: 'M2', statusCode: '3000' },
      { messageId: 'bad id', statusCode: '4000' },
    ]);
    expect(await body(await h.handle(request(raw)))).toEqual({ status: 200, json: { received: 5, recorded: 1, duplicate: 1, ignored: 3, unmatched: 0 } });
    expect(h.calls.map((c) => c.args.p_outcome)).toEqual(['delivered', 'delivered', 'failed']);
  });

  it('asks the provider to retry (500) when a receipt could not be stored, logging only a fixed line', async () => {
    const h = harness({ receipt: async () => ({ data: null, error: { message: 'db down M1 01098765432' } }) });
    const raw = '[{"messageId":"M1","statusCode":"4000"}]';
    expect(await body(await h.handle(request(raw)))).toEqual({ status: 500, json: { error: 'receipt not recorded' } });
    expect(h.logs).toEqual([['solapi receipt not recorded']]);
  });

  it('returns 500 for an unmatched receipt so callback-before-acceptance persistence is retried safely', async () => {
    const outcomes = ['unmatched', 'recorded'];
    const h = harness({ receipt: async () => ({ data: outcomes.shift(), error: null }) });
    const raw = '[{"messageId":"M-RACE-1","statusCode":"4000"}]';
    expect(await body(await h.handle(request(raw)))).toEqual({ status: 500, json: { error: 'receipt not yet matched' } });
    expect(h.logs).toEqual([['solapi receipt not yet matched']]);
    expect(await body(await h.handle(request(raw)))).toEqual({ status: 200, json: { received: 1, recorded: 1, duplicate: 0, ignored: 0, unmatched: 0 } });
    expect(h.calls).toHaveLength(2);
  });

  it('rejects malformed or oversized bodies after signature verification', async () => {
    const h = harness();
    expect((await h.handle(request('not json'))).status).toBe(400);
    expect((await h.handle(request(JSON.stringify(Array.from({ length: 101 }, () => ({ messageId: 'M', statusCode: '4000' })))))).status).toBe(400);
    expect((await h.handle(request('x'.repeat(70_000)))).status).toBe(413);
    const declaredOversize = request('[]');
    declaredOversize.headers.set('content-length', '70000');
    expect((await h.handle(declaredOversize)).status).toBe(413);
    expect(h.calls).toEqual([]);
  });

  it('is registered with JWT verification off (signature-authenticated) and deployed by the operations workflow', () => {
    const config = readFileSync(resolve(root, 'supabase/config.toml'), 'utf8');
    expect(config).toMatch(/\[functions\.solapi-webhook\]\nverify_jwt = false/);
    const workflow = readFileSync(resolve(root, '.github/workflows/supabase-operations-functions.yml'), 'utf8');
    expect(workflow).toContain('supabase/functions/solapi-webhook/**');
    expect(workflow).toContain('npx --yes deno check supabase/functions/solapi-webhook/index.ts');
    expect(workflow).toContain('npx supabase functions deploy solapi-webhook');
    const index = readFileSync(resolve(root, 'supabase/functions/solapi-webhook/index.ts'), 'utf8');
    expect(index).toContain("Deno.env.get('SOLAPI_WEBHOOK_SECRET')");
    expect(index).not.toMatch(/console\./);
  });
});
