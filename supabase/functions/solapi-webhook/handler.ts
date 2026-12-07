// SOLAPI delivery-report webhook. Authenticated only by the SOLAPI signature over the raw request
// bytes (never re-serialized JSON) with a five-minute replay window. Receipts are matched by the
// provider message id persisted at acceptance; the database RPC is duplicate-safe and never lets a
// later or out-of-order event regress a terminal state. Logs are fixed and identifier-free.

import { normalizeReportStatus, parseSolapiSignatureHeader, verifySolapiWebhook } from '../_shared/solapi.ts';

// Header names are centralised here. Confirm them against the SOLAPI console before activation.
export const WEBHOOK_SIGNATURE_HEADER = 'x-solapi-signature';
export const MAX_BODY_BYTES = 65_536;
export const MAX_EVENTS = 100;
export const RECEIPT_FAILURE_LOG = 'solapi receipt not recorded';
export const RECEIPT_UNMATCHED_LOG = 'solapi receipt not yet matched';

type Rpc = (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
export type WebhookDeps = {
  env: Record<string, string | undefined>;
  nowSeconds: () => number;
  rpc: Rpc;
  log?: (...args: unknown[]) => void;
};

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,120}$/;

async function readBodyWithinLimit(request: Request): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function handleSolapiWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  const log = deps.log ?? console.error;
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  const secret = deps.env.SOLAPI_WEBHOOK_SECRET;
  if (!secret) return json({ error: 'webhook disabled' }, 503);

  const raw = await readBodyWithinLimit(request);
  if (raw === null) return json({ error: 'payload too large' }, 413);
  const signature = parseSolapiSignatureHeader(request.headers.get(WEBHOOK_SIGNATURE_HEADER));
  const valid = signature !== null && await verifySolapiWebhook({
    rawBody: raw,
    signature: signature.signature,
    timestamp: signature.timestamp,
    secret,
    nowSeconds: deps.nowSeconds(),
  });
  if (!valid) return json({ error: 'invalid signature' }, 401);

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    return json({ error: 'invalid payload' }, 400);
  }
  const events = Array.isArray(parsed) ? parsed : [parsed];
  if (events.length > MAX_EVENTS) return json({ error: 'invalid payload' }, 400);

  const counts = { received: events.length, recorded: 0, duplicate: 0, ignored: 0, unmatched: 0 };
  for (const event of events) {
    const e = event && typeof event === 'object' ? (event as Record<string, unknown>) : {};
    const status = normalizeReportStatus(e.statusCode);
    if (typeof e.messageId !== 'string' || !MESSAGE_ID.test(e.messageId) || (status !== 'delivered' && status !== 'failed')) {
      counts.ignored += 1;
      continue;
    }
    const { data, error } = await deps.rpc('service_record_solapi_receipt', {
      p_provider_message_id: e.messageId, p_outcome: status, p_result_code: 'solapi_' + e.statusCode,
    });
    if (error) {
      // SOLAPI retries; the RPC is idempotent, so re-delivery is safe.
      log(RECEIPT_FAILURE_LOG);
      return json({ error: 'receipt not recorded' }, 500);
    }
    if (data === 'recorded') counts.recorded += 1;
    else if (data === 'duplicate') counts.duplicate += 1;
    else if (data === 'unmatched') {
      // Acceptance may have reached SOLAPI before its provider message id was committed locally.
      // A non-2xx response makes SOLAPI retry; once the acceptance commit lands, the same receipt
      // is correlated and recorded. Returning 200 here would lose that terminal receipt forever.
      log(RECEIPT_UNMATCHED_LOG);
      return json({ error: 'receipt not yet matched' }, 500);
    }
    else counts.ignored += 1;
  }
  return json(counts, 200);
}
