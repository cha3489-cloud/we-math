// Session pilot domain helpers shared by the student tablet and the admin intervention queue.
// The server (20261116000000_session_pilot.sql) is the authority; these mirror its rules so the
// UI can explain choices and build RPC arguments without guessing.

const group = (key, legend, options) => ({ key, legend, options: options.map(([value, label]) => ({ value, label })) });

export const CHECKIN_GROUPS = Object.freeze([
  group('homework', '숙제는 어디까지 했나요?', [['complete', '다 했어요'], ['partial', '일부 했어요'], ['not_done', '못 했어요']]),
  group('focus', '오늘 제일 먼저 할 것', [['previous_errors', '지난 오답'], ['stuck_problem', '막힌 문제'], ['concept', '개념 질문'], ['new_progress', '새 진도']]),
  group('caution', '오늘 조심할 것', [['condition_marking', '조건 표시'], ['first_line', '첫 줄 쓰기'], ['calculation_work', '계산 과정'], ['redo', '재풀이']]),
  group('plan', '오늘 계획 확인', [['confirm', '이대로 할게요'], ['request_change', '바꾸고 싶어요']]),
]);

export const CHECKOUT_GROUPS = Object.freeze([
  group('goal', '오늘 목표는?', [['complete', '다 했어요'], ['partial', '일부 했어요'], ['incomplete', '못 했어요']]),
  group('redo', '재풀이는?', [['success', '혼자 풀었어요'], ['needs_help', '도움이 필요해요'], ['none', '오늘 재풀이 없음']]),
]);

const labelOf = (groups, key, value) => groups.find((g) => g.key === key)?.options.find((o) => o.value === value)?.label || '';
export const homeworkLabel = (value) => labelOf(CHECKIN_GROUPS, 'homework', value);
export const focusLabel = (value) => labelOf(CHECKIN_GROUPS, 'focus', value);
export const cautionLabel = (value) => labelOf(CHECKIN_GROUPS, 'caution', value);
export const planResponseLabel = (value) => labelOf(CHECKIN_GROUPS, 'plan', value);
export const goalLabel = (value) => labelOf(CHECKOUT_GROUPS, 'goal', value);
export const studentRedoLabel = (value) => labelOf(CHECKOUT_GROUPS, 'redo', value);

export const PRIORITY_COPY = Object.freeze({
  urgent: '먼저 개입',
  stuck_problem: '막힌 문제',
  previous_errors: '지난 오답',
  can_start: '바로 시작',
});
export const STATE_COPY = Object.freeze({ waiting: '개입 전', in_progress: '기록됨', checked_out: '체크아웃' });
export const BLOCKED_OPTIONS = Object.freeze([['none', '막힘 없음'], ['condition', '조건에서 막힘'], ['concept', '개념에서 막힘']]);
export const ADMIN_REDO_OPTIONS = Object.freeze([['not_checked', '확인 안 함'], ['success', '재풀이 성공'], ['needs_help', '도움 필요']]);

// Same ranking as private.session_pilot_priority_rank().
export function priorityOf(item) {
  if (item?.homework_status === 'not_done' || item?.first_focus === 'concept') return { priority: 'urgent', rank: 1 };
  if (item?.first_focus === 'stuck_problem') return { priority: 'stuck_problem', rank: 2 };
  if (item?.first_focus === 'previous_errors') return { priority: 'previous_errors', rank: 3 };
  return { priority: 'can_start', rank: 4 };
}

export function recommendedAction(item) {
  let action;
  if (item?.homework_status === 'not_done') action = '숙제 미완료 — 숙제 범위부터 확인하고 오늘 순서를 정해 주세요.';
  else if (item?.first_focus === 'concept') action = '개념 질문 — 시작 전에 개념을 짧게 설명해 주세요.';
  else if (item?.first_focus === 'stuck_problem') action = `막힌 문제${item.problem_refs ? `(${item.problem_refs})` : ''} — 첫 줄을 함께 확인해 주세요.`;
  else if (item?.first_focus === 'previous_errors') action = '지난 오답 — 재풀이부터 확인해 주세요.';
  else action = '바로 시작 — 순회하며 확인해 주세요.';
  if (item?.plan_response === 'request_change') action = '계획 변경 요청 · ' + action;
  const caution = cautionLabel(item?.caution);
  return caution ? `${action} · 주의: ${caution}` : action;
}

const STATE_RANK = { waiting: 1, in_progress: 2, checked_out: 3 };
export function sortQueue(items) {
  return (Array.isArray(items) ? items : []).slice().sort((a, b) =>
    (STATE_RANK[a.state] || 9) - (STATE_RANK[b.state] || 9)
    || (a.priority_rank || 9) - (b.priority_rank || 9)
    || String(a.checked_in_at || '').localeCompare(String(b.checked_in_at || '')));
}

const REFS_PATTERN = /^[0-9A-Za-z가-힣 ,.~/()-]+$/;
// Mirrors private.normalize_problem_refs().
export function normalizeProblemRefs(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return { ok: true, value: null };
  if (value.length > 60 || !REFS_PATTERN.test(value)) return { ok: false, value: null };
  return { ok: true, value };
}

const chosen = (selection, keys) => keys.filter((key) => !selection?.[key]);
const clampDuration = (seconds) => (Number.isFinite(seconds) ? Math.min(3600, Math.max(0, Math.round(seconds))) : null);

// The duration is measured by the tablet's own clock (screen shown → submit tap) and is sent as
// client-reported, non-authoritative telemetry. The server stores it as-is; it never claims to measure it.
export function buildCheckinArgs(selection, { requestId, planRevision = null, problemRefs = '', clientReportedDurationSeconds = null } = {}) {
  const hasPlan = Number.isInteger(planRevision);
  const missing = chosen(selection, hasPlan ? ['homework', 'focus', 'caution', 'plan'] : ['homework', 'focus', 'caution']);
  const refs = normalizeProblemRefs(problemRefs);
  if (!refs.ok) missing.push('problemRefs');
  if (!requestId) missing.push('requestId');
  if (missing.length) return { ok: false, missing };
  return { ok: true, args: {
    p_request_id: requestId,
    p_homework_status: selection.homework,
    p_first_focus: selection.focus,
    p_caution: selection.caution,
    p_plan_revision: hasPlan ? planRevision : null,
    p_plan_response: hasPlan ? selection.plan : null,
    p_problem_refs: refs.value,
    p_client_reported_duration_seconds: clampDuration(clientReportedDurationSeconds),
  } };
}

export function buildCheckoutArgs(selection, { requestId, problemRefs = '' } = {}) {
  const missing = chosen(selection, ['goal', 'redo']);
  const refs = normalizeProblemRefs(problemRefs);
  if (!refs.ok) missing.push('problemRefs');
  if (!requestId) missing.push('requestId');
  if (missing.length) return { ok: false, missing };
  return { ok: true, args: { p_request_id: requestId, p_goal_status: selection.goal, p_redo_result: selection.redo, p_next_problem_refs: refs.value } };
}

const LIMITS = { actualProgress: 200, blockedNote: 300, nextFirstAction: 200, confirmedHomework: 300 };
export function buildInterventionArgs(form, { requestId, checkinId } = {}) {
  const text = (key) => String(form?.[key] ?? '').trim();
  const missing = Object.entries(LIMITS).filter(([key, max]) => text(key).length > max).map(([key]) => key);
  if (!BLOCKED_OPTIONS.some(([value]) => value === form?.blockedType)) missing.push('blockedType');
  if (!ADMIN_REDO_OPTIONS.some(([value]) => value === form?.redoResult)) missing.push('redoResult');
  if (!requestId) missing.push('requestId');
  if (!checkinId) missing.push('checkinId');
  if (missing.length) return { ok: false, missing };
  return { ok: true, args: {
    p_request_id: requestId,
    p_checkin_id: checkinId,
    p_actual_progress: text('actualProgress'),
    p_blocked_type: form.blockedType,
    p_blocked_note: text('blockedNote'),
    p_redo_result: form.redoResult,
    p_next_first_action: text('nextFirstAction'),
    p_confirmed_homework: text('confirmedHomework'),
  } };
}

// Asia/Seoul is UTC+9 with no DST.
export function kstLessonDate(date = new Date()) {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const PILOT_FUNCTIONS = [
  'student_session_pilot_today', 'student_submit_session_checkin', 'student_submit_session_checkout',
  'admin_session_pilot_setting', 'admin_set_session_pilot_enabled', 'admin_session_pilot_queue',
  'admin_record_session_intervention', 'admin_session_pilot_metrics',
];
export function isSessionPilotBackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code === 'PGRST202') return PILOT_FUNCTIONS.some((fn) => error.message.includes('public.' + fn + ' ') || error.message.endsWith('public.' + fn));
  if (error.code === '42883') return PILOT_FUNCTIONS.some((fn) => error.message.includes('public.' + fn + '('));
  return false;
}

export function pilotErrorCopy(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (/plan revision changed/.test(message)) return '선생님이 계획을 방금 바꿨어요. 바뀐 계획을 확인하고 다시 눌러 주세요.';
  if (/session pilot disabled/.test(message)) return '지금은 수업 체크를 쓰지 않아요.';
  if (/check-in required/.test(message)) return '수업 시작 체크를 먼저 해 주세요.';
  if (/problem refs/.test(message)) return '문제 번호는 숫자·글자·쉼표로 60자까지 적어 주세요.';
  return '저장하지 못했어요. 다시 눌러 주세요.';
}

const pct = (value) => (typeof value === 'number' ? `${Math.round(value * 1000) / 10}%` : '—');
const num = (value, unit) => (typeof value === 'number' ? `${value}${unit}` : '—');
export function metricsRows(m) {
  return [
    ['체크인', `${m?.checkins ?? 0}건 / 출석 ${m?.eligible_attendance ?? 0}건`],
    ['체크인 누락률', pct(m?.missing_checkin_rate)],
    ['계획 변경 요청률', pct(m?.change_request_rate)],
    ['체크인 소요(기기 보고값·참고용, 중앙값)', num(m?.client_reported_checkin_seconds?.median, '초')],
    ['첫 개입까지(중앙값)', num(m?.first_intervention_minutes?.median, '분')],
    ['체크아웃 완료율', pct(m?.checkout_completion_rate)],
  ];
}
