// SOLAPI Kakao AlimTalk (ATA) building blocks. Pure functions only: no network, no environment
// access, no logging. Credentials, identifiers and recipients are passed in by the caller and are
// never echoed into return values or error messages. There is no text-message fallback: every
// payload explicitly sets the kakaoOptions fallback-disable flag and only ATA messages are built.

export const SOLAPI_SEND_URL = 'https://api.solapi.com/messages/v4/send-many/detail';

// The single Kakao template approved for the first release, mapped from the internal outbox
// template (code, version). Any other internal template or version is not sendable.
export const APPROVED_DAILY_REPORT = Object.freeze({
  templateCode: 'daily_report',
  templateVersion: 1,
  templateName: '수업리포트 등록 안내',
  buttonName: '수업 리포트 확인하기',
  buttonUrlPattern: 'https://#{button-url-01}',
  body: '[시퀀스 수학]\n📘 #{학생명} 학생의 수업 리포트\n#{수업일} 수업 리포트가 등록되었습니다.\n\n수업에서 학습한 내용과 숙제, 다음 수업 안내를 확인해 주세요.\n\n아래 버튼을 누르면 자세한 수업 리포트를 확인할 수 있습니다.',
  variables: Object.freeze(['#{학생명}', '#{수업일}', '#{button-url-01}']),
});

export type ProviderOutcome =
  | { kind: 'accepted'; providerMessageId: string; resultCode: string }
  // Provably not accepted and not worth retrying.
  | { kind: 'rejected'; resultCode: string }
  // Provably not accepted; safe to try again later.
  | { kind: 'retryable'; resultCode: string }
  // The provider may have accepted the message. Never retried automatically.
  | { kind: 'unknown'; resultCode: string };

export class SolapiInputError extends Error {
  code: string;
  constructor(code: string) {
    super('solapi input rejected: ' + code);
    this.code = code;
  }
}

const SHARE_TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const REPORT_PREFIX = 'sequencemath.co.kr/report/#access=';
const BUTTON_VALUE = /^sequencemath\.co\.kr\/report\/#access=[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const SALT = /^[0-9a-f]{32}$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const CONFIG_VALUE = /^[A-Za-z0-9_-]{1,100}$/;
const SENDER = /^[0-9]{8,11}$/;

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

async function hmacSha256Hex(key: Uint8Array, data: Uint8Array): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', cryptoKey, data as BufferSource));
}

export function newSalt(randomBytes: (length: number) => Uint8Array): string {
  const bytes = randomBytes(16);
  if (!(bytes instanceof Uint8Array) || bytes.length !== 16) throw new Error('salt entropy unavailable');
  return hex(bytes);
}

export async function solapiAuthorization(input: { apiKey: string; apiSecret: string; date: string; salt: string }): Promise<string> {
  const { apiKey, apiSecret, date, salt } = input;
  if (typeof apiKey !== 'string' || !CONFIG_VALUE.test(apiKey) || typeof apiSecret !== 'string' || apiSecret.length === 0
      || typeof date !== 'string' || !ISO_DATE.test(date) || typeof salt !== 'string' || !SALT.test(salt)) {
    throw new Error('solapi authorization input invalid');
  }
  const signature = await hmacSha256Hex(encoder.encode(apiSecret), encoder.encode(date + salt));
  return `HMAC-SHA256 apiKey=${apiKey}, date=${date}, salt=${salt}, signature=${signature}`;
}

export function reportButtonValue(token: string): string {
  if (typeof token !== 'string' || !SHARE_TOKEN.test(token)) throw new SolapiInputError('invalid_report_url');
  return REPORT_PREFIX + token;
}

export const isApprovedReportButtonValue = (value: unknown): boolean => typeof value === 'string' && BUTTON_VALUE.test(value);

export function lessonDateLabel(isoDate: unknown): string {
  const m = typeof isoDate === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate) : null;
  if (!m) throw new SolapiInputError('invalid_lesson_date');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) throw new SolapiInputError('invalid_lesson_date');
  return `${mo}월 ${d}일`;
}

export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[0-9 -]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[^0-9]/g, '');
  return /^01[016789][0-9]{7,8}$/.test(digits) ? digits : null;
}

const validStudentName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() === value && [...value].length >= 1 && [...value].length <= 40
  && !/[\u0000-\u001f\u007f#{}]/.test(value);

export type DailyReportPayloadInput = {
  pfId: string;
  templateId: string;
  sender: string;
  recipientPhone: string | null;
  studentName: string;
  lessonDate: string;
  reportToken: string;
  correlationRef: string;
};

export function buildDailyReportPayload(input: DailyReportPayloadInput) {
  if (!CONFIG_VALUE.test(input.pfId ?? '') || !CONFIG_VALUE.test(input.templateId ?? '') || !SENDER.test(input.sender ?? '')) {
    throw new SolapiInputError('invalid_config');
  }
  const to = normalizePhone(input.recipientPhone);
  if (!to) throw new SolapiInputError('invalid_recipient');
  if (!validStudentName(input.studentName)) throw new SolapiInputError('invalid_student_name');
  const lesson = lessonDateLabel(input.lessonDate);
  const button = reportButtonValue(input.reportToken);
  if (!isApprovedReportButtonValue(button)) throw new SolapiInputError('invalid_report_url');
  if (typeof input.correlationRef !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(input.correlationRef)) throw new SolapiInputError('invalid_config');
  const [nameVar, dateVar, buttonVar] = APPROVED_DAILY_REPORT.variables;
  return {
    messages: [{
      to,
      from: input.sender,
      type: 'ATA',
      kakaoOptions: {
        pfId: input.pfId,
        templateId: input.templateId,
        disableSms: true,
        variables: { [nameVar]: input.studentName, [dateVar]: lesson, [buttonVar]: button },
      },
      customFields: { ref: input.correlationRef },
    }],
    strict: true,
    showMessageList: true,
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const safeCode = (value: unknown) => (typeof value === 'string' && /^[0-9A-Za-z_]{1,20}$/.test(value) ? value : 'rejected');

// Interprets one send-many/detail response for a single-message request. HTTP 2xx alone proves
// nothing: acceptance requires exactly one provider messageId and no failed message.
export function interpretSendResponse(status: number, bodyText: string): ProviderOutcome {
  const body = parseJson(bodyText);
  const json = isObject(body) ? body : null;
  const messageIds = listOf(json?.messageList).map((m) => (isObject(m) ? m.messageId : undefined));
  const anyMessage = messageIds.length > 0;
  const failed = listOf(json?.failedMessageList);

  if (status >= 200 && status < 300) {
    if (!json) return { kind: 'unknown', resultCode: 'response_unparseable' };
    if (failed.length > 0 && !anyMessage) {
      const first = failed[0];
      return { kind: 'rejected', resultCode: 'solapi_' + safeCode(isObject(first) ? first.statusCode : undefined) };
    }
    if (failed.length > 0) return { kind: 'unknown', resultCode: 'response_inconsistent' };
    if (messageIds.length === 1 && typeof messageIds[0] === 'string' && MESSAGE_ID.test(messageIds[0])) {
      return { kind: 'accepted', providerMessageId: messageIds[0], resultCode: 'accepted' };
    }
    return { kind: 'unknown', resultCode: 'accepted_without_message_id' };
  }
  if (status === 429) {
    const provenNotAccepted = !!json && typeof json.errorCode === 'string' && !('messageList' in json)
      && !('groupInfo' in json) && !('failedMessageList' in json);
    return provenNotAccepted ? { kind: 'retryable', resultCode: 'http_' + status } : { kind: 'unknown', resultCode: 'http_' + status + '_unproven' };
  }
  // A structured server error is not contractual proof that SOLAPI rejected the message before
  // accepting it. With no provider idempotency key, every 5xx must be reconciled manually.
  if (status >= 500 && status < 600) return { kind: 'unknown', resultCode: 'http_' + status + '_unproven' };
  if (status >= 400 && status < 500) {
    return anyMessage ? { kind: 'unknown', resultCode: 'response_inconsistent' } : { kind: 'rejected', resultCode: 'http_' + status };
  }
  return { kind: 'unknown', resultCode: 'http_unexpected' };
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const WEBHOOK_TOLERANCE_SECONDS = 300;

// SOLAPI documents one X-Solapi-Signature header with exactly two comma-separated
// components: t=<unix seconds>,v1=<lowercase hex HMAC>. Reject duplicate components
// rather than accepting whichever one happened to be parsed last.
export function parseSolapiSignatureHeader(header: unknown): { timestamp: string; signature: string } | null {
  if (typeof header !== 'string') return null;
  let timestamp: string | null = null;
  let signature: string | null = null;
  for (const component of header.split(',')) {
    const separator = component.indexOf('=');
    if (separator <= 0) return null;
    const key = component.slice(0, separator).trim();
    const value = component.slice(separator + 1).trim();
    if (key === 't') {
      if (timestamp !== null || !/^[0-9]{1,12}$/.test(value)) return null;
      timestamp = value;
    } else if (key === 'v1') {
      if (signature !== null || !/^[0-9a-f]{64}$/.test(value)) return null;
      signature = value;
    } else {
      return null;
    }
  }
  return timestamp !== null && signature !== null ? { timestamp, signature } : null;
}

// Signing key: lowercase hex SHA-1 of the webhook secret. Expected signature:
// HMAC-SHA256(key, `${unixTimestamp}.` + raw body bytes), lowercase hex. Raw bytes only.
export async function verifySolapiWebhook(input: {
  rawBody: Uint8Array; signature: string | null; timestamp: string | null; secret: string; nowSeconds: number;
}): Promise<boolean> {
  const { rawBody, signature, timestamp, secret, nowSeconds } = input;
  if (!(rawBody instanceof Uint8Array) || typeof secret !== 'string' || secret.length === 0) return false;
  if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (typeof timestamp !== 'string' || !/^[0-9]{1,12}$/.test(timestamp)) return false;
  if (!Number.isFinite(nowSeconds) || Math.abs(nowSeconds - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const key = hex(await crypto.subtle.digest('SHA-1', encoder.encode(secret)));
  const prefix = encoder.encode(timestamp + '.');
  const signed = new Uint8Array(prefix.length + rawBody.length);
  signed.set(prefix, 0);
  signed.set(rawBody, prefix.length);
  const expected = await hmacSha256Hex(encoder.encode(key), signed);
  return constantTimeEqual(expected, signature);
}

export function normalizeReportStatus(statusCode: unknown): 'delivered' | 'failed' | 'pending' | 'ignored' {
  if (typeof statusCode !== 'string' || !/^[0-9]{4}$/.test(statusCode)) return 'ignored';
  if (statusCode === '4000') return 'delivered';
  if (statusCode === '2000' || statusCode === '3000') return 'pending';
  return 'failed';
}
