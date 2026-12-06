// 학생 360도 통합 상세 domain helpers (pure). The server RPCs admin_student_360 /
// admin_student_360_history are the source of truth; these only label what they return.
// No free text is ever produced here: only enumerated states, dates, counts and titles.
import { STATE_LABELS as ADMISSION_STATE_LABELS, calendarDateText, kstDateTimeText } from './admissions.js';

export const STUDENT_360_SECTIONS = Object.freeze([
  { key: 'attendance', label: '출결·보강' },
  { key: 'sessions', label: '수업기록' },
  { key: 'plans', label: '학습 계획' },
  { key: 'enrollments', label: '수강 이력 전체' },
  { key: 'assignments', label: '과제·최신 제출' },
  { key: 'submissions', label: '제출·재풀이 이력' },
  { key: 'questions', label: '질문' },
  { key: 'admissions', label: '상담·입학 이력' },
  { key: 'admission_events', label: '상담 상태 변경 이력' },
  { key: 'messages', label: '학부모 알림 이력' },
].map(Object.freeze));
export const SECTION_KEYS = STUDENT_360_SECTIONS.map((s) => s.key);
export const HISTORY_PAGE_SIZE = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isStudentUuid = (value) => typeof value === 'string' && UUID.test(value);

const FUNCTIONS = ['admin_student_360', 'admin_student_360_history'];
// Only "this exact RPC does not exist yet" (old database, new frontend) counts as missing.
// Permission, network and every other SQL error must be surfaced, never hidden. `$` is a legal
// PostgreSQL identifier character, so `admin_student_360$archive` is a different function.
const IDENT = 'A-Za-z0-9_$';
const MISSING = FUNCTIONS.map((fn) => new RegExp(`(?:^|[^${IDENT}])public\\.${fn}(?![${IDENT}])`));
export function isStudent360BackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code !== 'PGRST202' && error.code !== '42883') return false;
  return MISSING.some((re) => re.test(error.message));
}

export const STUDENT_STATUS_LABELS = { active: '재원', paused: '휴원', returning: '복학예정', withdrawn: '퇴원' };
export const ENROLLMENT_STATUS_LABELS = { active: '수강 중', paused: '수강 일시중지', completed: '수강 종료', withdrawn: '수강 중단' };
const ATTENDANCE = { scheduled: '출석 예정', present: '출석', late: '지각', absent: '결석', excused: '사전 결석' };
const MAKEUP = { planned: '보강 예정', completed: '보강 완료', cancelled: '보강 취소' };
const MAKEUP_METHOD = { in_person: '대면', video: '영상', assignment: '과제 대체' };
const CONTACT = { contacted: '보호자 연락 완료', unreachable: '보호자 연락 안 됨' };
const HOMEWORK = { complete: '숙제 완료', partial: '숙제 일부', not_done: '숙제 못 함' };
const FOCUS = { previous_errors: '지난 오답부터', stuck_problem: '막힌 문제부터', concept: '개념부터', new_progress: '새 진도부터' };
const GOAL = { complete: '목표 달성', partial: '목표 일부 달성', incomplete: '목표 미달성' };
const REDO = { success: '재풀이 성공', needs_help: '재풀이 도움 필요', none: '재풀이 없음', not_checked: '재풀이 확인 안 함' };
const BLOCKED = { none: '막힘 없음', condition: '조건 이해에서 막힘', concept: '개념에서 막힘' };
const PLAN = { draft: '초안', published: '학생 공개', superseded: '이전 판' };
const SUBMISSION = { submitted: '제출됨·검토 대기', needs_revision: '재풀이 필요', completed: '완료' };
const QUESTION = { open: '답변 대기', answered: '답변 완료', closed: '종료' };
const SOURCE = { web_form: '홈페이지 상담 신청', manual: '직접 등록' };
const ACTOR = { admin: '관리자', service: '홈페이지 접수', system: '시스템', kiosk: '키오스크', makeup_selection: '보강 선택' };
const AUDIT_ACTION = { INSERT: '접수', UPDATE: '상태 변경' };
const MESSAGE_TYPE = { present: '출석 알림', late: '지각 알림', missing: '미출석 확인', absent: '결석 알림', checkout: '하원 알림', makeup_offer: '보강 일정 안내', daily_report: '데일리 리포트' };
const MESSAGE_STATUS = { draft: '초안', approved: '승인됨', queued: '발송 대기', sent: '발송 처리', delivered: '전달 확인', failed: '실패', cancelled: '취소' };
// Fixed copy for the server's allowlisted failure_reason. The raw provider failure_code is never
// rendered (it can carry provider free text or PII); any other value shows the generic reason.
const FAILURE_REASON = { no_primary_guardian_phone: '대표 보호자 연락처 없음', provider_failed: '발송 업체 처리 실패', retry_exhausted: '재시도 한도 초과', unknown: '기타' };
const failureReasonText = (item) => {
  const failed = item.status === 'failed' || (item.failure_reason !== null && item.failure_reason !== undefined);
  if (!failed) return null;
  return `실패 사유: ${Object.hasOwn(FAILURE_REASON, item.failure_reason) ? FAILURE_REASON[item.failure_reason] : FAILURE_REASON.unknown}`;
};
export const DRY_RUN_BADGE = 'dry-run · 실제 발송 아님';

const WEEKDAYS = ['', '월', '화', '수', '목', '금', '토', '일'];
const label = (map, value) => map[value] || String(value || '');
const when = (iso) => kstDateTimeText(iso);

export function slotText(slot) {
  return `${WEEKDAYS[slot?.iso_weekday] || ''} ${slot?.local_start_time || ''} (${slot?.duration_minutes || 0}분)`;
}

export function accountText(account) {
  if (!account?.linked) return '계정 미연결';
  return account.suspended ? '계정 연결됨 · 정지 상태' : '계정 연결됨';
}

const compact = (values) => values.filter((v) => v !== null && v !== undefined && v !== '');
export const enrollmentTitle = (e) => `${e?.course?.name || '과정'} · ${e?.class_group?.name || '반 미배정'}`;
export const enrollmentMeta = (e) => compact([ENROLLMENT_STATUS_LABELS[e?.status] || e?.status, `시작 ${e?.enrolled_on || '-'}`, e?.ended_on ? `종료 ${e.ended_on}` : null]).join(' · ');

export function describeHistoryItem(section, item = {}) {
  switch (section) {
    case 'attendance': {
      const makeup = item.makeup;
      return {
        title: `${when(item.scheduled_at)} · ${label(ATTENDANCE, item.status)}`,
        meta: compact([
          item.class_group_name,
          item.checked_in_at ? `등원 ${when(item.checked_in_at)}` : null,
          item.checked_out_at ? `하원 ${when(item.checked_out_at)}` : null,
          item.has_absence_reason ? '결석 사유 기록됨' : null,
          CONTACT[item.guardian_contact_status] || null,
          makeup ? compact([label(MAKEUP, makeup.status), label(MAKEUP_METHOD, makeup.method), when(makeup.completed_at || makeup.scheduled_at)]).join(' ') : null,
        ]),
        badges: [],
      };
    }
    case 'sessions': {
      // Enumerated states only. Free-text fields (problem refs, progress, next action, homework,
      // blocked note) are never read here, even if a response were to carry them.
      const out = item.checkout;
      const iv = item.intervention;
      return {
        title: `${calendarDateText(item.lesson_date)} 수업 · ${label(HOMEWORK, item.homework_status)}`,
        meta: compact([
          label(FOCUS, item.first_focus),
          out ? `${label(GOAL, out.goal_status)} · ${label(REDO, out.redo_result)}` : '하원 체크 없음',
          iv ? `선생님 개입: ${compact([label(BLOCKED, iv.blocked_type), label(REDO, iv.redo_result)]).join(' · ')}` : null,
          item.intervention_count > 1 ? `개입 기록 ${item.intervention_count}건(최신 표시)` : null,
        ]),
        badges: [],
      };
    }
    case 'enrollments': {
      const slots = Array.isArray(item.schedules) ? item.schedules : [];
      return {
        title: enrollmentTitle(item),
        meta: compact([
          enrollmentMeta(item),
          slots.length ? `시간표: ${slots.map((slot) => `${slotText(slot)}${slot.active ? '' : ' 운영 종료'}`).join(', ')}`
            : (item.class_group ? '등록된 주간 시간표 없음' : '반이 배정되지 않아 시간표 없음'),
        ]),
        badges: [],
      };
    }
    case 'submissions':
      return {
        title: `${String(item.assignment_title || '과제')} · ${item.attempt_no || '?'}차 제출`,
        meta: compact([
          `${label(SUBMISSION, item.status)} · 제출 ${when(item.submitted_at)}`,
          item.reviewed_at ? `검토 ${when(item.reviewed_at)}` : '검토 전',
          item.redo_required ? `재풀이 필요 ${item.redo_required}문항` : null,
        ]),
        badges: [],
      };
    case 'plans':
      return {
        title: `${calendarDateText(item.plan_date)} 학습 계획 · ${label(PLAN, item.status)} (${item.source_revision || 1}판)`,
        meta: [`항목 ${item.item_count || 0}개 · 학생 제출 ${item.submitted_items || 0} · 선생님 확인 ${item.confirmed_items || 0} · 재풀이 ${item.redo_items || 0}`],
        badges: [],
      };
    case 'assignments': {
      const latest = item.latest;
      return {
        title: String(item.title || '과제'),
        meta: compact([
          item.due_at ? `마감 ${when(item.due_at)}` : null,
          latest ? `${latest.attempt_no}차 제출 · ${label(SUBMISSION, latest.status)}` : '제출 없음',
          item.redo_required ? `재풀이 필요 ${item.redo_required}문항` : null,
        ]),
        badges: [],
      };
    }
    case 'questions':
      return {
        title: `${when(item.created_at)} · ${String(item.category || '질문')}`,
        meta: compact([label(QUESTION, item.status), item.assignment_title ? `과제: ${item.assignment_title}` : null,
          item.answered_at ? `답변 ${when(item.answered_at)}` : null]),
        badges: [],
      };
    case 'admissions':
      return {
        title: `${when(item.created_at)} 접수 · ${label(ADMISSION_STATE_LABELS, item.state)}`,
        meta: compact([
          label(SOURCE, item.source),
          item.consult_at ? `상담 ${when(item.consult_at)}` : null,
          item.converted_at ? `등록 전환 ${when(item.converted_at)}` : null,
          item.history_total ? `상태 변경 ${item.history_total}건 (상담 상태 변경 이력에서 확인)` : null,
        ]),
        badges: [],
      };
    case 'admission_events': {
      const state = (value) => ADMISSION_STATE_LABELS[value] || null;
      const from = state(item.from_state);
      const to = state(item.to_state) || '상태 정보 없음';
      return {
        title: `${when(item.occurred_at)} · ${from ? `${from} → ` : ''}${to}`,
        meta: compact([`${label(AUDIT_ACTION, item.action)} · ${label(ACTOR, item.actor_kind)}`, label(SOURCE, item.inquiry_source)]),
        badges: [],
      };
    }
    case 'messages': {
      const dryRun = item.dry_run === true || item.provider === 'dry_run';
      return {
        title: `${when(item.created_at)} · ${label(MESSAGE_TYPE, item.message_type)}`,
        meta: compact([label(MESSAGE_STATUS, item.status), item.attempts ? `시도 ${item.attempts}회` : null,
          failureReasonText(item), item.manual_followup_at ? '수동 후속 처리됨' : null]),
        badges: dryRun ? [DRY_RUN_BADGE] : [],
      };
    }
    default:
      return { title: '', meta: [], badges: [] };
  }
}
