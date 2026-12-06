// Daily report (Phase 3) domain helpers for the admin session queue workbench.
// The server (20261207000000_daily_report.sql) is the authority for assembly, revisions and state;
// these helpers only label server state and detect a not-yet-applied migration.
import { CONFLICT_COPY } from './operations-dashboard.js';
import { focusLabel, goalLabel, homeworkLabel, planResponseLabel, studentRedoLabel, ADMIN_REDO_OPTIONS } from './session-pilot.js';

export const DRY_RUN_COPY = 'dry-run · 실제 발송 아님';

export const DAILY_REPORT_FUNCTIONS = Object.freeze([
  'admin_create_or_get_daily_report_draft', 'admin_update_daily_report_draft', 'admin_regenerate_daily_report_draft',
  'admin_daily_report_preview', 'admin_approve_daily_report', 'admin_publish_daily_report', 'admin_daily_report_queue_status',
]);

// PostgreSQL identifier characters (unquoted): letters, digits, '_' and '$'.
const IDENT = 'A-Za-z0-9_$';
const escape = (text) => text.replace(/[$]/g, '\\$');
const PATTERNS = DAILY_REPORT_FUNCTIONS.map((fn) => new RegExp(`(?<![${IDENT}.])public\\.${escape(fn)}(?![${IDENT}])`));

// True only for "function does not exist" errors naming exactly one of the daily report RPCs.
// Permission, network and every other database error stay visible.
export function isDailyReportBackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code !== 'PGRST202' && error.code !== '42883') return false;
  return PATTERNS.some((pattern) => pattern.test(error.message));
}

const STATUS_COPY = Object.freeze({
  draft: '초안',
  approved: `승인됨 · 발행 전 (${DRY_RUN_COPY})`,
  queued: `발행 대기 (${DRY_RUN_COPY})`,
  sent: `dry-run 처리됨 (${DRY_RUN_COPY})`,
  delivered: `전달 처리됨 (${DRY_RUN_COPY})`,
  failed: `발행 실패 (${DRY_RUN_COPY})`,
  cancelled: '취소됨',
});
export const reportStatusCopy = (status) => STATUS_COPY[status] || '';
const REPORT_STATUSES = new Set(Object.keys(STATUS_COPY));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const isCanonicalUuid = (value) => typeof value === 'string' && UUID.test(value);
export const isDailyReportHash = (value) => typeof value === 'string' && SHA256.test(value);

export const REPORT_STATUS_ERROR_COPY = '리포트 상태를 불러오지 못했습니다. 새로고침해 주세요.';

// A status list is usable only as an array of { checkin_id: string, status: known server enum } entries.
export function isReportStatusList(list) {
  if (!Array.isArray(list)) return false;
  const ids = new Set();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !isCanonicalUuid(entry.checkin_id)
      || !isCanonicalUuid(entry.message_id) || !REPORT_STATUSES.has(entry.status)
      || !Number.isInteger(entry.revision) || entry.revision < 1 || typeof entry.dry_run !== 'boolean'
      || (['queued', 'sent', 'delivered', 'failed'].includes(entry.status) && entry.dry_run !== true)
      || ids.has(entry.checkin_id)) return false;
    ids.add(entry.checkin_id);
  }
  return true;
}

// Browser trust boundary for create/get, edit/regenerate and preview responses. A malformed response
// never becomes editable or approvable even if the database would reject the eventual mutation.
export function isDailyReportPayload(data, expectedCheckinId = null) {
  return !!data && typeof data === 'object' && !Array.isArray(data)
    && isCanonicalUuid(data.checkin_id) && (!expectedCheckinId || data.checkin_id === expectedCheckinId)
    && isCanonicalUuid(data.message_id) && REPORT_STATUSES.has(data.status)
    && Number.isInteger(data.revision) && data.revision >= 1
    && isDailyReportHash(data.body_hash)
    && typeof data.rendered_body === 'string' && data.rendered_body.length >= 1 && data.rendered_body.length <= 1000
    && typeof data.source_changed === 'boolean' && typeof data.recipient_ready === 'boolean'
    && typeof data.template_approved === 'boolean' && data.dry_run_expected === true
    && typeof data.recipient_label === 'string' && typeof data.recipient_phone_last4 === 'string'
    && /^(?:[0-9]{4})?$/.test(data.recipient_phone_last4);
}

export function isDailyReportTransition(data, expected, allowedStatuses, allowedResults) {
  return !!data && typeof data === 'object' && !Array.isArray(data) && isCanonicalUuid(data.message_id)
    && data.message_id === expected.messageId && Number.isInteger(data.revision) && data.revision === expected.revision
    && isDailyReportHash(data.body_hash) && data.body_hash === expected.bodyHash
    && allowedStatuses.includes(data.status) && allowedResults.includes(data.result);
}

// backend: 'ready' (status RPC answered with a valid list), 'missing' (exact RPC not deployed yet), anything else
// (permission, network, database, malformed response, not loaded) fails closed: no create/view action is offered.
export function reportCardAction(entry, backend = 'ready') {
  if (backend === 'missing') return { label: '데일리 리포트 (DB 적용 전)', status: '', disabled: true, readOnly: true };
  if (backend !== 'ready') return { label: '리포트 상태 확인 실패', status: REPORT_STATUS_ERROR_COPY, disabled: true, readOnly: true };
  const status = entry?.status || null;
  if (!status) return { label: '리포트 초안 만들기/보기', status: '', disabled: false, readOnly: false };
  if (!REPORT_STATUSES.has(status)) return { label: '리포트 상태 확인 실패', status: REPORT_STATUS_ERROR_COPY, disabled: true, readOnly: true };
  if (status === 'draft') return { label: '리포트 초안 편집', status: reportStatusCopy(status), disabled: false, readOnly: false };
  if (status === 'approved') return { label: '리포트 승인됨 · dry-run 발행', status: reportStatusCopy(status), disabled: false, readOnly: false };
  return { label: '리포트 보기', status: reportStatusCopy(status), disabled: false, readOnly: true };
}

const ATTENDANCE_COPY = { present: '출석', late: '지각' };
const adminRedoLabel = (value) => ADMIN_REDO_OPTIONS.find(([v]) => v === value)?.[1] || '';

// Read-only facts shown beside the editor. Whitelisted keys only: anything else the server might
// return (or a future field) is never rendered.
export function sourceSummaryRows(source) {
  if (!source || typeof source !== 'object') return [];
  const rows = [];
  const add = (term, value) => { if (value) rows.push([term, String(value)]); };
  add('출석', ATTENDANCE_COPY[source.attendance_status]);
  add('숙제(학생 체크)', homeworkLabel(source.homework_status));
  add('먼저 할 것(학생 선택)', focusLabel(source.first_focus));
  add('계획 응답', planResponseLabel(source.plan_response));
  add('확인할 문제', source.problem_refs);
  const iv = source.intervention;
  if (iv && typeof iv === 'object') {
    add('실제 진행', iv.actual_progress);
    add('재풀이(선생님)', iv.redo_result === 'not_checked' ? '' : adminRedoLabel(iv.redo_result));
    add('다음 첫 행동', iv.next_first_action);
    add('확정 숙제', iv.confirmed_homework);
  } else {
    add('개입 기록', '아직 없음');
  }
  const co = source.checkout;
  if (co && typeof co === 'object') {
    add('마무리 목표(학생)', goalLabel(co.goal_status));
    add('재풀이(학생)', studentRedoLabel(co.redo_result));
    add('다음 문제', co.next_problem_refs);
  } else {
    add('체크아웃', '아직 없음');
  }
  return rows;
}

// ── guardian share link (20261208000000_student_guardian_records.sql) ─────────
export const SHARE_FUNCTIONS = Object.freeze(['admin_issue_daily_report_share', 'admin_revoke_daily_report_shares']);
export const SHAREABLE_STATUSES = Object.freeze(['approved', 'queued', 'sent', 'delivered', 'failed']);
export const SHARE_MAX_DAYS = 14;
// 32 random bytes as unpadded base64url (the last character carries 4 data bits).
export const SHARE_TOKEN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const SHARE_PATTERNS = SHARE_FUNCTIONS.map((fn) => new RegExp(`(?<![${IDENT}.])public\\.${escape(fn)}(?![${IDENT}])`));

export function isShareBackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code !== 'PGRST202' && error.code !== '42883') return false;
  return SHARE_PATTERNS.some((pattern) => pattern.test(error.message));
}

// Exactly { token, expires_at } with a well-formed token and an expiry in (now, now + 14 days].
export function isShareIssueResponse(data, now = new Date()) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (Object.keys(data).sort().join(',') !== 'expires_at,token') return false;
  if (typeof data.token !== 'string' || !SHARE_TOKEN.test(data.token)) return false;
  if (typeof data.expires_at !== 'string' || data.expires_at.length > 40) return false;
  const expires = Date.parse(data.expires_at);
  const nowMs = now.getTime();
  // One hour of slack for clock skew between the browser and the database.
  return Number.isFinite(expires) && expires > nowMs && expires <= nowMs + SHARE_MAX_DAYS * 86_400_000 + 3_600_000;
}

// The browser decides the host: the database never stores or trusts a domain.
export function shareLink(origin, token) {
  if (typeof origin !== 'string' || !/^https?:\/\/[^/?#\s]+$/.test(origin) || !SHARE_TOKEN.test(token)) return null;
  // Keep capability tokens out of HTTP requests, CDN logs and Referrer headers.
  return `${origin}/report/#access=${encodeURIComponent(token)}`;
}

export function shareExpiryText(expiresAt) {
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return '';
  const kst = new Date(ms + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${kst.getUTCFullYear()}년 ${kst.getUTCMonth() + 1}월 ${kst.getUTCDate()}일 ${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}`;
}

export function reportErrorCopy(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/approved daily report required/.test(message)) return '승인된 리포트만 보호 링크를 만들 수 있습니다.';
  if (/invalid share expiry/.test(message)) return '링크 만료일은 최대 14일까지 정할 수 있습니다.';
  if (error?.code === '40001' || /state changed|revision changed|source changed/.test(message)) {
    return /source changed/.test(message) ? '초안 이후 수업 기록이 바뀌었습니다. 초안을 다시 만들어 확인해 주세요.' : CONFLICT_COPY;
  }
  if (/approved current template/.test(message)) return '데일리 리포트 템플릿이 아직 승인되지 않았습니다.';
  if (/primary guardian phone/.test(message)) return '주 보호자 연락처가 없어 리포트를 만들 수 없습니다.';
  if (/invalid daily report body/.test(message)) return '문구는 1~1000자, 줄바꿈 외 제어 문자 없이 입력해 주세요.';
  return message || '처리하지 못했습니다.';
}
