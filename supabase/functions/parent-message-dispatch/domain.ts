// Provider boundary for parent messages. The default provider is the network-free dry run.
// The only live provider is SOLAPI Kakao AlimTalk for the approved daily report template, and it
// is enabled only when every server-side gate in loadSolapiConfig passes. Credentials are Edge
// Function secrets only. There is no text-message fallback under any condition.
//
// SOLAPI has no verified provider idempotency key (customFields is correlation only). A send whose
// outcome is ambiguous (network error, timeout, lost or unproven response, or an acceptance the
// database could not record) is therefore NEVER retried automatically: it is recorded as 'unknown',
// which the database turns into a failed message with failure_code 'manual_reconcile'.

import {
  APPROVED_DAILY_REPORT, SOLAPI_SEND_URL, SolapiInputError, buildDailyReportPayload, interpretSendResponse,
  newSalt, normalizePhone, solapiAuthorization, type ProviderOutcome,
} from '../_shared/solapi.ts';

// Generic dry-run claim (service_claim_parent_messages).
export type Claim = {
  message_id: string;
  attempt_no: number;
  // Per-claim ownership secret. It is returned only to the service-role worker, is sent back
  // only to service_record_delivery_result, and must never reach the provider or any log.
  claim_nonce: string;
  lease_expires_at?: string;
  template_code: string;
  template_version: number;
  body?: string;
  recipient_phone: string | null;
  idempotency_key?: string;
  // Live daily report claim (service_claim_solapi_daily_reports): canonical fields only.
  student_name?: string | null;
  lesson_date?: string | null;
  report_token?: string | null;
};

export type DeliveryResult = {
  message_id: string;
  attempt_no: number;
  claim_nonce: string;
  outcome: 'sent' | 'failed' | 'retryable' | 'unknown';
  result_code: string;
  provider_request_id: string | null;
  dry_run: boolean;
};

export type Provider = {
  name: 'dry_run' | 'kakao_alimtalk';
  dryRun: boolean;
  send: (claim: Claim) => Promise<ProviderOutcome>;
};

export type DispatchSummary = {
  claimed: number;
  sent: number;
  failed: number;
  retryable: number;
  manual_reconcile: number;
  unrecorded: number;
  dry_run: boolean;
};

export type SolapiConfig = {
  apiKey: string;
  apiSecret: string;
  pfId: string;
  templateId: string;
  sender: string;
  allowlist: string[];
};

export type Deps = {
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; text: () => Promise<string> }>;
  now: () => number;
  randomBytes: (length: number) => Uint8Array;
};

// Fixed, identifier-free log lines. Never include message ids, nonces, phones, names or error text.
export const RECORD_FAILURE_LOG = 'parent message delivery result not recorded';
export const MANUAL_RECONCILE_LOG = 'parent message outcome requires manual reconciliation';

export const APPROVED_REPORT_BASE_URL = 'https://sequencemath.co.kr/report/';
export const SEND_TIMEOUT_MS = 15_000;

export class ProviderUnavailable extends Error {
  code: string;
  constructor(code: string, message = 'kakao_alimtalk provider is not enabled') {
    super(message);
    this.code = code;
  }
}

const dryRunProvider: Provider = {
  name: 'dry_run',
  dryRun: true,
  send: async (claim) => ({ kind: 'accepted', providerMessageId: 'dry-run:' + (claim.idempotency_key ?? claim.message_id), resultCode: 'dry_run' }),
};

const present = (value: string | undefined) => typeof value === 'string' && value.trim().length > 0;
const identifier = (value: string | undefined) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value.trim());
const senderNumber = (value: string | undefined) => typeof value === 'string' && /^[0-9]{8,11}$/.test(value);

// Every gate must pass; the first missing one is reported as a fixed code (never a value).
export function loadSolapiConfig(env: Record<string, string | undefined>): SolapiConfig {
  if ((env.PARENT_MESSAGE_PROVIDER ?? '').trim() !== 'kakao_alimtalk') throw new ProviderUnavailable('solapi_provider_not_selected');
  if (env.SOLAPI_LIVE_ENABLED !== 'true') throw new ProviderUnavailable('solapi_live_disabled');
  if (!present(env.SOLAPI_API_KEY) || !present(env.SOLAPI_API_SECRET)) throw new ProviderUnavailable('solapi_credentials_missing');
  if (!present(env.SOLAPI_PF_ID) || !present(env.SOLAPI_SENDER_NUMBER)) throw new ProviderUnavailable('solapi_sender_missing');
  if (!present(env.SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID)) throw new ProviderUnavailable('solapi_template_mapping_missing');
  if (!identifier(env.SOLAPI_API_KEY)) throw new ProviderUnavailable('solapi_credentials_invalid');
  if (!identifier(env.SOLAPI_PF_ID) || !senderNumber(env.SOLAPI_SENDER_NUMBER)) throw new ProviderUnavailable('solapi_sender_invalid');
  if (!identifier(env.SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID)) throw new ProviderUnavailable('solapi_template_mapping_invalid');
  if (env.SOLAPI_REPORT_BASE_URL !== APPROVED_REPORT_BASE_URL) throw new ProviderUnavailable('solapi_report_url_not_approved');
  const entries = (env.SOLAPI_RECIPIENT_ALLOWLIST ?? '').split(',').map((v) => v.trim()).filter((v) => v.length > 0);
  const allowlist = entries.map(normalizePhone);
  if (allowlist.length === 0 || allowlist.some((v) => v === null)) throw new ProviderUnavailable('solapi_allowlist_invalid');
  return {
    apiKey: env.SOLAPI_API_KEY!.trim(),
    apiSecret: env.SOLAPI_API_SECRET!,
    pfId: env.SOLAPI_PF_ID!.trim(),
    templateId: env.SOLAPI_DAILY_REPORT_V1_TEMPLATE_ID!.trim(),
    sender: env.SOLAPI_SENDER_NUMBER!,
    allowlist: [...new Set(allowlist as string[])],
  };
}

export function solapiProvider(config: SolapiConfig, deps: Deps): Provider {
  const allowed = new Set(config.allowlist);
  return {
    name: 'kakao_alimtalk',
    dryRun: false,
    send: async (claim) => {
      // Defense in depth: the claim RPC already selects only these rows.
      if (claim.template_code !== APPROVED_DAILY_REPORT.templateCode || claim.template_version !== APPROVED_DAILY_REPORT.templateVersion) {
        return { kind: 'rejected', resultCode: 'unsupported_template' };
      }
      const to = normalizePhone(claim.recipient_phone);
      if (!to || !allowed.has(to)) return { kind: 'rejected', resultCode: 'recipient_not_allowlisted' };
      let payload;
      try {
        payload = buildDailyReportPayload({
          pfId: config.pfId, templateId: config.templateId, sender: config.sender, recipientPhone: claim.recipient_phone,
          studentName: claim.student_name as string, lessonDate: claim.lesson_date as string, reportToken: claim.report_token as string,
          correlationRef: claim.message_id,
        });
      } catch (error) {
        return { kind: 'rejected', resultCode: error instanceof SolapiInputError ? error.code : 'invalid_input' };
      }
      let authorization;
      try {
        authorization = await solapiAuthorization({
          apiKey: config.apiKey, apiSecret: config.apiSecret, date: new Date(deps.now()).toISOString(), salt: newSalt(deps.randomBytes),
        });
      } catch {
        return { kind: 'rejected', resultCode: 'auth_unavailable' };
      }
      let response;
      try {
        response = await deps.fetch(SOLAPI_SEND_URL, {
          method: 'POST',
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch {
        return { kind: 'unknown', resultCode: 'network_unknown' };
      }
      let text;
      try {
        text = await response.text();
      } catch {
        return { kind: 'unknown', resultCode: 'response_lost' };
      }
      return interpretSendResponse(response.status, text);
    },
  };
}

export function selectProvider(env: Record<string, string | undefined>, deps?: Deps): Provider {
  const requested = (env.PARENT_MESSAGE_PROVIDER || 'dry_run').trim();
  if (requested === 'dry_run') return dryRunProvider;
  if (requested === 'kakao_alimtalk') {
    const config = loadSolapiConfig(env);
    if (!deps) throw new ProviderUnavailable('solapi_runtime_missing');
    return solapiProvider(config, deps);
  }
  throw new ProviderUnavailable('unsupported_provider', 'unsupported parent message provider');
}

const toResult = (claim: Claim, outcome: ProviderOutcome, dryRun: boolean): DeliveryResult => {
  const base = { message_id: claim.message_id, attempt_no: claim.attempt_no, claim_nonce: claim.claim_nonce, dry_run: dryRun };
  switch (outcome.kind) {
    case 'accepted': return { ...base, outcome: 'sent', result_code: outcome.resultCode, provider_request_id: outcome.providerMessageId };
    case 'rejected': return { ...base, outcome: 'failed', result_code: outcome.resultCode, provider_request_id: null };
    case 'retryable': return { ...base, outcome: 'retryable', result_code: outcome.resultCode, provider_request_id: null };
    default: return { ...base, outcome: 'unknown', result_code: outcome.resultCode, provider_request_id: null };
  }
};

// `record` must throw (or reject) when the database did not accept the result. A provider
// acceptance only counts as sent once the database recorded the provider message id under the
// current claim. Each claim is sent at most once per run; nothing is retried here.
export async function dispatchClaims(
  claims: Claim[],
  provider: Provider,
  record: (result: DeliveryResult) => Promise<unknown>,
  log: (...args: unknown[]) => void = console.error,
): Promise<DispatchSummary> {
  const summary: DispatchSummary = { claimed: 0, sent: 0, failed: 0, retryable: 0, manual_reconcile: 0, unrecorded: 0, dry_run: provider.dryRun };
  for (const claim of claims) {
    summary.claimed += 1;
    let outcome: ProviderOutcome;
    if (!claim.recipient_phone) {
      outcome = { kind: 'rejected', resultCode: 'no_recipient' };
    } else {
      try {
        outcome = await provider.send(claim);
      } catch {
        outcome = { kind: 'unknown', resultCode: 'provider_exception' };
      }
    }
    const result = toResult(claim, outcome, provider.dryRun);
    try {
      await record(result);
    } catch {
      summary.unrecorded += 1;
      log(RECORD_FAILURE_LOG);
      if (!provider.dryRun && (outcome.kind === 'accepted' || outcome.kind === 'unknown')) {
        // The provider may have the message. Best effort: close the attempt as manual
        // reconciliation (keeping the provider id if known). If this also fails, the database
        // turns the expired live lease into manual reconciliation; it is never re-sent.
        summary.manual_reconcile += 1;
        log(MANUAL_RECONCILE_LOG);
        try {
          await record({
            ...result, outcome: 'unknown', result_code: 'record_failed_after_send',
            provider_request_id: outcome.kind === 'accepted' ? outcome.providerMessageId : null,
          });
        } catch {
          // Already counted; no identifiers are logged.
        }
      }
      continue;
    }
    if (result.outcome === 'sent') summary.sent += 1;
    else if (result.outcome === 'failed') summary.failed += 1;
    else if (result.outcome === 'retryable') summary.retryable += 1;
    else summary.manual_reconcile += 1;
  }
  return summary;
}

// Any unrecorded result makes the whole run non-2xx so a scheduler/admin never sees success for a
// send whose outcome the database does not know.
export function dispatchResponse(summary: DispatchSummary): { status: number; body: Record<string, unknown> } {
  if (summary.unrecorded > 0) {
    return { status: 502, body: { error: 'delivery result not recorded', ...summary } };
  }
  return { status: 200, body: { ...summary } };
}

type Rpc = (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;

export async function runDispatch(deps: Deps & { env: Record<string, string | undefined>; rpc: Rpc; log?: (...args: unknown[]) => void }) {
  let provider: Provider;
  let config: SolapiConfig | null = null;
  try {
    provider = selectProvider(deps.env, deps);
    if (!provider.dryRun) config = loadSolapiConfig(deps.env);
  } catch (error) {
    return { status: 503, body: { error: 'provider unavailable', code: error instanceof ProviderUnavailable ? error.code : 'provider_unavailable' } };
  }
  const rpc = deps.rpc;
  const { data: claims, error: claimError } = config
    // Live: only queued, approved daily_report v1 rows for allowlisted recipients are claimed
    // (and only they receive a fresh guardian share token). Everything else stays queued, unclaimed.
    ? await rpc('service_claim_solapi_daily_reports', {
      p_template_code: APPROVED_DAILY_REPORT.templateCode, p_template_version: APPROVED_DAILY_REPORT.templateVersion,
      p_allowlist: config.allowlist, p_limit: 10,
    })
    : await rpc('service_claim_parent_messages', { p_provider: 'dry_run', p_limit: 20 });
  if (claimError) return { status: 500, body: { error: 'claim failed' } };

  const summary = await dispatchClaims(Array.isArray(claims) ? (claims as Claim[]) : [], provider, async (result) => {
    const { error } = await rpc('service_record_delivery_result', {
      p_message_id: result.message_id,
      p_attempt_no: result.attempt_no,
      p_claim_nonce: result.claim_nonce,
      p_outcome: result.outcome,
      p_result_code: result.result_code,
      p_provider_request_id: result.provider_request_id,
      p_dry_run: result.dry_run,
    });
    // dispatchClaims logs a fixed line; never log the error text, ids, or the nonce here.
    if (error) throw new Error('record failed');
  }, deps.log);
  return dispatchResponse(summary);
}
