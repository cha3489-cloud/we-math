// 입학관리 domain helpers (pure). The server (admin_* admission RPCs) is the source of truth for
// transitions, seats and conversion; these helpers only mirror it for labels and early validation.
import { CONFLICT_COPY } from './operations-dashboard.js';

export const ADMISSION_STATES = ['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed'];
export const OPEN_STATES = ADMISSION_STATES.filter((s) => s !== 'enrolled' && s !== 'closed');
export const STATE_LABELS = {
  new: '신규 접수',
  contacted: '연락 완료',
  consult_scheduled: '상담 예약',
  consulted: '상담 완료',
  decision_pending: '결정 대기',
  enrolled: '등록 전환',
  closed: '종료',
};

const TRANSITIONS = {
  new: [['contacted', '연락 완료'], ['consult_scheduled', '상담 예약'], ['closed', '종료']],
  contacted: [['consult_scheduled', '상담 예약'], ['closed', '종료']],
  consult_scheduled: [['consulted', '상담 완료'], ['contacted', '예약 취소·재연락'], ['closed', '종료']],
  consulted: [['decision_pending', '결정 대기'], ['closed', '종료']],
  decision_pending: [['closed', '종료']],
  closed: [['contacted', '다시 진행']],
  enrolled: [],
};

export function nextActions(state) {
  return (TRANSITIONS[state] || []).map(([to, label]) => ({ to, label, needsConsultAt: to === 'consult_scheduled' }));
}

export const canConvert = (state) => state === 'consulted' || state === 'decision_pending';

const SAME_GROUP_COPY = '1순위와 2순위는 서로 다른 반이어야 합니다. 등록은 반 전체 시간표로 이루어집니다.';

// A choice stands for its whole class group (conversion enrolls the group), so two choices in the
// same group are one choice. `options` are the server schedule options with class_group_id.
export function validateChoices(first, second, options = []) {
  const a = first || null;
  const b = second || null;
  if (b && !a) return { ok: false, message: '1순위를 먼저 선택해 주세요.' };
  if (a && a === b) return { ok: false, message: '1순위와 2순위는 서로 다른 시간표여야 합니다.' };
  if (a && b) {
    const group = (id) => options.find((o) => o.schedule_id === id)?.class_group_id;
    if (group(a) && group(a) === group(b)) return { ok: false, message: SAME_GROUP_COPY };
  }
  return { ok: true, first: a, second: b };
}

const WEEKDAYS = ['', '월', '화', '수', '목', '금', '토', '일'];
const slotText = (slot) => `${WEEKDAYS[slot.iso_weekday] || ''} ${slot.local_start_time}`;
export function scheduleLabel(choice) {
  if (!choice) return '미선택';
  const seats = choice.remaining > 0 ? `잔여 ${choice.remaining}/${choice.capacity}석` : `마감(0/${choice.capacity}석)`;
  const slots = Array.isArray(choice.group_slots) ? choice.group_slots : [];
  const when = slots.length > 1 ? `반 전체 ${slots.map(slotText).join(', ')}` : slotText(choice);
  const parts = [choice.course_name, choice.class_group_name, when, seats];
  if (choice.available === false) parts.push('운영 종료');
  return parts.join(' · ');
}

// First actual class of the class group on/after the enrollment date (mirrors the server's
// private.admission_first_class_on). Dates are KST calendar dates (YYYY-MM-DD).
const DAY_MS = 86_400_000;
const parseDate = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(time).toISOString().slice(0, 10) === match[0] ? time : null;
};
export function firstClass(enrolledOn, slots) {
  const on = parseDate(enrolledOn);
  if (on === null || !Array.isArray(slots)) return null;
  let best = null;
  for (const slot of slots) {
    const from = Math.max(on, parseDate(slot.effective_from) ?? on);
    const isoDow = ((new Date(from).getUTCDay() + 6) % 7) + 1;
    const time = from + ((slot.iso_weekday - isoDow + 7) % 7) * DAY_MS;
    const to = parseDate(slot.effective_to);
    if (to !== null && time > to) continue;
    if (!best || time < best.time || (time === best.time && slot.local_start_time < best.slot.local_start_time)) best = { time, slot };
  }
  if (!best) return null;
  const date = new Date(best.time).toISOString().slice(0, 10);
  return { date, text: `${calendarDateText(date)} ${best.slot.local_start_time}` };
}

// '2026-12-23' → '12. 23.(수)'
export function calendarDateText(value) {
  const time = parseDate(value);
  if (time === null) return '';
  const date = new Date(time);
  return `${date.getUTCMonth() + 1}. ${date.getUTCDate()}.(${WEEKDAYS[((date.getUTCDay() + 6) % 7) + 1]})`;
}

export function kstInputToIso(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d || h > 23 || mi > 59) return null;
  return `${value}:00+09:00`;
}

const KST = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export function kstDateTimeText(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const part = Object.fromEntries(KST.formatToParts(date).map((p) => [p.type, p.value]));
  return `${part.month}. ${part.day}.(${part.weekday}) ${part.hour}:${part.minute}`;
}

const KST_INPUT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export function isoToKstInput(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const p = Object.fromEntries(KST_INPUT.formatToParts(date).map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// First notice the admin copies and sends by hand (never sent automatically). Only the student's name,
// the registered weekly times and the start date; no phone number, guardian name or consultation note.
export function firstGuardianNotice({ name, timeLines, startOn }) {
  return [
    '안녕하세요, 시퀀스 수학입니다.',
    `${name} 학생의 정기 수업 시간이 아래와 같이 정해졌습니다.`,
    '',
    ...timeLines.map((line) => `· ${line}`),
    '',
    `시작일: ${startOn}`,
    '출결번호와 첫 수업 준비는 따로 안내드리겠습니다. 궁금한 점은 편하게 문의해 주세요.',
  ].join('\n');
}

const ADMISSION_FUNCTIONS = [
  'admin_admissions_board', 'admin_admission_detail', 'admin_create_admission_inquiry',
  'admin_transition_admission', 'admin_set_admission_choices', 'admin_convert_admission',
  'admin_register_inquiry_individual',
];
// Only "this exact RPC does not exist yet" (migration not applied) counts as missing.
// Permission, network and every other error is surfaced to the admin.
export function isAdmissionsBackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  const { code, message } = error;
  if (code === 'PGRST202') {
    return ADMISSION_FUNCTIONS.some((fn) => message.includes(`public.${fn} `) || message.includes(`public.${fn}(`) || message.endsWith(`public.${fn}`));
  }
  if (code === '42883') return ADMISSION_FUNCTIONS.some((fn) => message.includes(`public.${fn}(`));
  return false;
}

const ERROR_COPY = [
  [/no seats remaining/, '선택한 시간표에 남은 자리가 없습니다. 다른 순위나 시간표를 선택해 주세요.'],
  [/identical schedule choices/, '1순위와 2순위는 서로 다른 시간표여야 합니다.'],
  [/schedule choices in the same class group/, SAME_GROUP_COPY],
  [/admission request conflict/, '같은 요청 번호로 다른 내용이 이미 등록되었습니다. 입력 내용을 확인한 뒤 다시 등록해 주세요.'],
  [/no class on or after enrollment date/, '등록일 이후 이 반의 수업이 없습니다. 등록일이나 시간표를 확인해 주세요.'],
  [/second choice requires first choice/, '1순위를 먼저 선택해 주세요.'],
  [/schedule not available/, '선택한 시간표는 현재 운영 중이 아닙니다.'],
  [/already actively enrolled/, '이 학생은 이미 같은 과정에 재원 중입니다.'],
  [/admission not ready for enrollment/, '상담 완료 또는 결정 대기 상태에서만 등록 전환할 수 있습니다.'],
  [/schedule assignment changed/, '학습시간 배정이 확인 이후에 바뀌었습니다. 등록 내용을 다시 확인해 주세요.'],
  [/possible duplicate student/, '같은 연락처의 기존 학생이 있습니다. 새 학생으로 등록하는 것이 맞는지 확인란에 체크해 주세요.'],
  [/invalid registration date/, '등록일은 오늘 기준 한 달 전부터 3개월 뒤까지만 선택할 수 있습니다.'],
  [/learning time assignment required/, '학습시간 배정에서 이 학생의 시간을 먼저 저장해 주세요.'],
  [/schedule capacity exceeded/, '학원 동시 정원 6명을 초과해 등록하지 못했습니다. 학습시간을 다시 확인해 주세요.'],
  [/schedule choice required/, '선택한 순위의 시간표가 없습니다.'],
  [/student not found/, '연결할 학생을 찾지 못했습니다.'],
  [/invalid admission transition/, '지금 상태에서는 할 수 없는 변경입니다.'],
  [/consult time required/, '상담 일시를 입력해 주세요.'],
  [/invalid admission inquiry/, '학생 이름과 보호자 연락처를 확인해 주세요.'],
  [/admission not editable/, '종료되었거나 등록된 상담은 수정할 수 없습니다.'],
  [/admin required/, '관리자 권한이 필요합니다. 다시 로그인해 주세요.'],
];
export function admissionErrorCopy(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (error?.code === '40001' || /state changed/.test(message)) return CONFLICT_COPY;
  const known = ERROR_COPY.find(([pattern]) => pattern.test(message));
  return known ? known[1] : (message || '처리하지 못했습니다.');
}

// Tiles use the server counts over every eligible inquiry; the list is one server-filtered page
// ('' = open states) and is never re-filtered here. total/hasMore describe the selected filter.
export function boardView(board) {
  const counts = board?.counts || {};
  const items = Array.isArray(board?.items) ? board.items : [];
  const openCount = OPEN_STATES.reduce((sum, s) => sum + (Number(counts[s]) || 0), 0);
  return {
    tiles: [{ state: '', label: '진행 중', count: openCount }, ...ADMISSION_STATES.map((s) => ({ state: s, label: STATE_LABELS[s], count: Number(counts[s]) || 0 }))],
    items,
    total: Number(board?.total) || 0,
    hasMore: board?.has_more === true,
  };
}
