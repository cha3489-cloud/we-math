import { normalizedIndividualRecurringSchedule } from './individual-recurring-schedule.js';

const toMinutes = (value) => {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
  if (!match) return NaN;
  return Number(match[1]) * 60 + Number(match[2]);
};
const timeText = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
// Canonical HH:MM only (rejects '15:00:00', '15:90', '3pm').
const isClock = (value) => typeof value === 'string' && Number.isFinite(toMinutes(value)) && timeText(toMinutes(value)) === value;
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Submitted save intents: draft input is coerced (weekday → number, start → string), then held to the
// same slot domain as stored planner rows (slotDomain). Returns the slots with derived end_time.
export function assignmentSlots(mode, input) {
  const rows = Array.isArray(input)
    ? input.map((row) => (isPlainObject(row) ? { weekday: Number(row.weekday), start_time: String(row.start_time || '') } : row))
    : [];
  const result = slotDomain(mode, rows);
  if (result.error) throw new Error(result.error);
  return result.slots;
}

export function weeklyTableModel(occupancy, targetSlots = []) {
  const times = [];
  for (let minute = 11 * 60; minute < 22 * 60; minute += 30) times.push(timeText(minute));
  const map = new Map((Array.isArray(occupancy) ? occupancy : []).map((row) => [`${row.weekday}:${row.start_time}`, row]));
  const targets = Array.isArray(targetSlots) ? targetSlots : [];
  return {
    times,
    cell(weekday, time) {
      const minute = toMinutes(time);
      const open = weekday === 6 ? minute >= 11 * 60 && minute < 20 * 60 : minute >= 15 * 60 && minute < 22 * 60;
      const source = map.get(`${weekday}:${time}`) || {};
      const current = targets.some((slot) => Number(slot.weekday) === weekday && toMinutes(slot.start_time) <= minute && toMinutes(slot.end_time) > minute);
      const mix = Array.isArray(source.mix) ? source.mix : [];
      // A cell the server did not report (or reported malformed) is unknown, never empty.
      const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
      return {
        open, current,
        confirmed: count(source.confirmed),
        tentative: count(source.tentative),
        remaining: count(source.remaining),
        mixText: mix.map((entry) => `${entry.label} ${entry.count}`).join(', '),
      };
    },
  };
}

// ── 학생 + 시작시간만 고르는 배정 draft ─────────────────────────────────────────
// Duration is never entered: Mon–Fri are 120 minutes and Saturday is 180 minutes. The server
// (admin_save_schedule_assignment) recomputes the same interval and stays the authority.
export const WEEKDAY_LABELS = ['', '월', '화', '수', '목', '금', '토'];
const OPEN_WINDOW = { weekday: [15 * 60, 22 * 60], saturday: [11 * 60, 20 * 60] };
const byWeekday = (a, b) => a.weekday - b.weekday;
const cleanSlots = (slots) => (Array.isArray(slots) ? slots : [])
  .map((slot) => ({ weekday: Number(slot.weekday), start_time: String(slot.start_time || '') }));

export function slotDuration(weekday) {
  if (weekday >= 1 && weekday <= 5) return 120;
  if (weekday === 6) return 180;
  return null;
}

export function isStartAllowed(weekday, time) {
  const duration = slotDuration(weekday);
  const start = toMinutes(time);
  if (!duration || !Number.isFinite(start) || start % 30 !== 0) return false;
  const [open, close] = weekday === 6 ? OPEN_WINDOW.saturday : OPEN_WINDOW.weekday;
  return start >= open && start + duration <= close;
}

export function slotRange(weekday, startTime) {
  return { weekday, start_time: startTime, end_time: timeText(toMinutes(startTime) + slotDuration(weekday)) };
}

// ── one slot domain for save intents and planner rows ───────────────────────────
// basic: exactly three distinct Mon–Fri weekdays. intensive: exactly two distinct Mon–Fri weekdays
// plus exactly one Saturday. Every slot is a plain object with an integer weekday 1..6 and a
// canonical HH:MM start on a 30-minute boundary whose automatic interval (Mon–Fri 120 minutes inside
// 15:00–22:00, Saturday 180 minutes inside 11:00–20:00) fits the operating window. No coercion here:
// callers that accept draft input normalize it first.
const MODE_RULES = new Map([
  ['basic', { weekdays: 3, saturday: 0, error: '기본 관리는 서로 다른 평일 3일을 선택해야 합니다.' }],
  ['intensive', { weekdays: 2, saturday: 1, error: '집중 관리는 서로 다른 평일 2일과 토요일을 선택해야 합니다.' }],
]);
const isMondayToFriday = (weekday) => weekday >= 1 && weekday <= 5;
// { slots } (input order, each with its derived end_time) or { error } (operator copy).
function slotDomain(mode, slots) {
  const rule = MODE_RULES.get(mode);
  if (!rule) return { error: '관리 방식을 선택해 주세요.' };
  if (!Array.isArray(slots) || !slots.every((slot) => isPlainObject(slot) && Number.isInteger(slot.weekday))) return { error: rule.error };
  const weekdays = slots.filter((slot) => isMondayToFriday(slot.weekday)).length;
  const saturday = slots.filter((slot) => slot.weekday === 6).length;
  if (slots.length !== rule.weekdays + rule.saturday || new Set(slots.map((slot) => slot.weekday)).size !== slots.length
    || weekdays !== rule.weekdays || saturday !== rule.saturday) return { error: rule.error };
  for (const slot of slots) {
    if (!isClock(slot.start_time) || toMinutes(slot.start_time) % 30 !== 0) return { error: '시작 시각은 30분 단위로 선택해 주세요.' };
    if (!isStartAllowed(slot.weekday, slot.start_time)) return { error: '선택한 시간이 학원 운영 시간 밖입니다.' };
  }
  return { slots: slots.map((slot) => slotRange(slot.weekday, slot.start_time)) };
}

export function slotLabel(slot) {
  const { weekday, start_time: start, end_time: end } = slotRange(Number(slot.weekday), slot.start_time);
  return `${WEEKDAY_LABELS[weekday]} ${start} → ${end}`;
}

const modeCounts = (slots) => ({
  weekdays: slots.filter((slot) => slot.weekday >= 1 && slot.weekday <= 5).length,
  saturday: slots.filter((slot) => slot.weekday === 6).length,
});

export function toggleDraftSlot(mode, slots, weekday, time) {
  const current = cleanSlots(slots);
  const reject = (error) => ({ slots, error });
  if (!isStartAllowed(weekday, time)) return reject('운영 종료 시각을 넘거나 운영 시간이 아닌 시작 시간입니다.');
  const sameDay = current.find((slot) => slot.weekday === weekday);
  if (sameDay && sameDay.start_time === time) {
    return { slots: current.filter((slot) => slot !== sameDay), error: '' };
  }
  if (sameDay) {
    return { slots: current.map((slot) => (slot === sameDay ? { weekday, start_time: time } : slot)).sort(byWeekday), error: '' };
  }
  const counts = modeCounts(current);
  if (mode === 'basic') {
    if (weekday === 6) return reject('기본 과정은 토요일을 선택할 수 없습니다. 집중 과정을 고르세요.');
    if (counts.weekdays >= 3) return reject('기본 과정은 서로 다른 평일 3일입니다. 바꿀 요일을 먼저 해제하세요.');
  } else if (mode === 'intensive') {
    if (weekday !== 6 && counts.weekdays >= 2) return reject('집중 과정은 서로 다른 평일 2일과 토요일입니다. 바꿀 평일을 먼저 해제하세요.');
  } else return reject('관리 방식을 선택해 주세요.');
  return { slots: [...current, { weekday, start_time: time }].sort(byWeekday), error: '' };
}

export function draftComplete(mode, slots) {
  try {
    assignmentSlots(mode, slots);
    return true;
  } catch {
    return false;
  }
}

export function draftProgress(mode, slots) {
  const counts = modeCounts(cleanSlots(slots));
  const weekdaysNeeded = Math.max(0, (mode === 'intensive' ? 2 : 3) - counts.weekdays);
  const saturdayNeeded = mode === 'intensive' ? Math.max(0, 1 - counts.saturday) : 0;
  const parts = [];
  if (weekdaysNeeded) parts.push(`평일 ${weekdaysNeeded}일`);
  if (saturdayNeeded) parts.push('토요일 1일');
  return parts.length ? `${parts.join(', ')} 더 선택하세요.` : '';
}

export function reconcileDraftForMode(mode, slots) {
  const current = cleanSlots(slots).sort(byWeekday);
  const kept = [];
  const released = [];
  let weekdays = 0;
  let saturday = 0;
  for (const slot of current) {
    const isSaturday = slot.weekday === 6;
    const fits = isSaturday
      ? mode === 'intensive' && saturday < 1
      : weekdays < (mode === 'intensive' ? 2 : 3);
    if (fits && isStartAllowed(slot.weekday, slot.start_time)) {
      kept.push(slot);
      if (isSaturday) saturday += 1; else weekdays += 1;
    } else released.push(slot);
  }
  return { slots: released.length ? kept : cleanSlots(slots), released };
}

// ── occupancy contract (private.schedule_occupancy_json) ────────────────────────
// The server returns the complete unique canonical grid: weekdays 1–5 at every 30-minute cell
// 15:00–21:30 and Saturday 11:00–19:30, each with non-negative integer confirmed/tentative counts,
// remaining = greatest(0, capacity - confirmed - tentative) and a course-mix array.
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isGridCell = (weekday, time) => {
  const minute = toMinutes(time);
  if (!Number.isInteger(weekday) || !Number.isFinite(minute) || minute % 30 !== 0 || timeText(minute) !== time) return false;
  if (weekday === 6) return minute >= 11 * 60 && minute <= 19 * 60 + 30;
  return weekday >= 1 && weekday <= 5 && minute >= 15 * 60 && minute <= 21 * 60 + 30;
};
const GRID_SIZE = 5 * 14 + 18;
const isMixEntry = (entry) => isPlainObject(entry) && typeof entry.label === 'string' && Number.isInteger(entry.count) && entry.count > 0;
function isOccupancyRow(row, capacity) {
  return isPlainObject(row) && isGridCell(row.weekday, row.start_time)
    && isCount(row.confirmed) && isCount(row.tentative)
    && row.remaining === Math.max(0, capacity - row.confirmed - row.tentative)
    && Array.isArray(row.mix) && row.mix.every(isMixEntry);
}
const cellKey = (weekday, time) => `${weekday}:${time}`;

// The canonical grid as a Map (weekday:HH:MM → row), or null when the response is missing,
// duplicated, out-of-grid or malformed in any cell. A partial grid is never accepted.
export function canonicalOccupancy(occupancy, capacity = 6) {
  if (!Array.isArray(occupancy) || occupancy.length !== GRID_SIZE || !Number.isInteger(capacity) || capacity <= 0) return null;
  const rows = new Map();
  for (const row of occupancy) {
    if (!isOccupancyRow(row, capacity)) return null;
    const key = cellKey(row.weekday, row.start_time);
    if (rows.has(key)) return null;
    rows.set(key, row);
  }
  return rows;
}

// ── planner contract (public.admin_schedule_planner) ────────────────────────────
// The planner response is a hostile / mixed-version boundary: no row is ever picked "first match"
// out of an ambiguous array. Inquiry ids are unique; assignment ids are unique; each assignment
// names exactly one inquiry and at most one assignment exists per inquiry id. The live RPC lists
// every assignment but only consulted/decision_pending inquiries, so an assignment whose inquiry is
// absent (enrolled/closed) is fully validated — identities and schedule domain — then kept out of
// every lookup. One domain-invalid row rejects the whole response.
// Inquiry / assignment / converted-student ids are UUID columns: canonical 8-4-4-4-12 hex form, any case. Surrounding
// whitespace or other decoration is rejected, never trimmed and accepted.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID_PATTERN.test(value);
const isOptionalText = (value) => value === undefined || value === null || typeof value === 'string';
const ASSIGNMENT_STATUSES = new Set(['consulting', 'trial', 'confirmed', 'paused', 'ended']);
function isPlannerInquiry(row) {
  return isPlainObject(row) && isUuid(row.id) && isOptionalText(row.student_name) && isOptionalText(row.grade)
    && (row.converted_student_id === undefined || row.converted_student_id === null || isUuid(row.converted_student_id));
}
// Stored slots satisfy the same domain as a submitted intent (slotDomain) and each carries exactly
// its derived end_time.
function isPlannerSlots(mode, slots) {
  const result = slotDomain(mode, slots);
  return !result.error && slots.every((slot, index) => slot.end_time === result.slots[index].end_time);
}
// Every assignment — including one whose inquiry is outside the planner scope — must be valid here
// before it may count toward duplicate checks or be filtered out of lookups.
function isPlannerAssignment(row) {
  return isPlainObject(row) && isUuid(row.id) && isUuid(row.inquiry_id)
    && Number.isInteger(row.revision) && row.revision > 0
    && MODE_RULES.has(row.mode) && ASSIGNMENT_STATUSES.has(row.status)
    && typeof row.course_title === 'string' && typeof row.unit_title === 'string'
    && typeof row.mix_reviewed === 'boolean' && isPlannerSlots(row.mode, row.slots);
}

// The validated planner ({ capacity, occupancy, inquiries, assignmentFor(inquiryId) }), or null when
// any part is malformed, duplicated or ambiguous. Only a value returned here may populate the UI.
export const STUDENT_PREFIX = 'student:';
// A registered student row: { id, name, grade, schedule: null | individual recurring schedule }. The schedule is
// validated by the same normalizer the student screen uses; any invalid row rejects the whole response.
function plannerStudent(row) {
  if (!isPlainObject(row) || !isUuid(row.id) || !isOptionalText(row.name) || !isOptionalText(row.grade)) return null;
  let schedule = null;
  if (row.schedule !== null && row.schedule !== undefined) {
    try { schedule = normalizedIndividualRecurringSchedule(row.schedule, row.id); } catch { return null; }
  }
  return { id: row.id, name: row.name || '', grade: row.grade || '', schedule };
}
// Planner view of a student's weekly schedule, shaped like an assignment so one draft/editor serves both.
const studentAssignment = (student) => (student.schedule ? {
  id: student.schedule.id, revision: student.schedule.revision, mode: student.schedule.mode, status: 'confirmed',
  course_title: '', unit_title: '', mix_reviewed: true,
  slots: student.schedule.slots.map((slot) => slotRange(slot.weekday, slot.start_time)),
} : null);

export function canonicalPlanner(data) {
  if (!isPlainObject(data) || !Array.isArray(data.inquiries) || !Array.isArray(data.assignments)
    || !(data.students === undefined || Array.isArray(data.students))
    || !Number.isInteger(data.capacity) || data.capacity <= 0 || canonicalOccupancy(data.occupancy, data.capacity) === null) return null;
  const inquiryIds = new Set();
  for (const row of data.inquiries) {
    if (!isPlannerInquiry(row)) return null;
    const inquiryKey = row.id.toLowerCase();
    if (inquiryIds.has(inquiryKey)) return null;
    inquiryIds.add(inquiryKey);
  }
  const assignmentIds = new Set();
  const byInquiry = new Map();
  for (const row of data.assignments) {
    if (!isPlannerAssignment(row)) return null;
    const assignmentKey = row.id.toLowerCase();
    const inquiryKey = row.inquiry_id.toLowerCase();
    if (assignmentIds.has(assignmentKey) || byInquiry.has(inquiryKey)) return null;
    assignmentIds.add(assignmentKey);
    byInquiry.set(inquiryKey, row);
  }
  for (const id of byInquiry.keys()) if (!inquiryIds.has(id)) byInquiry.delete(id);
  const students = new Map();
  for (const raw of data.students || []) {
    const student = plannerStudent(raw);
    if (!student || students.has(student.id.toLowerCase())) return null;
    students.set(student.id.toLowerCase(), student);
  }
  const studentKey = (id) => (typeof id === 'string' && id.startsWith(STUDENT_PREFIX) ? id.slice(STUDENT_PREFIX.length).toLowerCase() : null);
  return {
    capacity: data.capacity,
    occupancy: data.occupancy,
    inquiries: [...data.inquiries],
    students: [...students.values()],
    studentFor: (key) => students.get(studentKey(key)) || null,
    assignmentFor: (id) => {
      if (studentKey(id) !== null) { const student = students.get(studentKey(id)); return student ? studentAssignment(student) : null; }
      return isUuid(id) ? byInquiry.get(id.toLowerCase()) || null : null;
    },
  };
}

// ── save intent ↔ server assignment ─────────────────────────────────────────────
// intent is the normalized payload the admin client submitted:
// { inquiry, expected, course, unit, mode, status, reviewed, slots: [{ weekday, start_time }] }.
// An assignment proves that intent only when it is this inquiry's row written by exactly this save
// (revision expected + 1) with the same trimmed titles, mode, status, mix review and slot set.
// Slots are compared order-insensitively; each end_time must be the one derived from mode + weekday.
// requireEnd: the planner lists stored slots with end_time; the save envelope echoes p_slots without it.
function intentSlots(intent) {
  try {
    return assignmentSlots(intent.mode, intent.slots);
  } catch {
    return null;
  }
}
function slotsMatch(actual, expected, requireEnd) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  const remaining = new Map(expected.map((slot) => [slot.weekday, slot]));
  for (const slot of actual) {
    if (!isPlainObject(slot) || !Number.isInteger(slot.weekday)) return false;
    const want = remaining.get(slot.weekday);
    if (!want || slot.start_time !== want.start_time) return false;
    if ((requireEnd || slot.end_time !== undefined) && slot.end_time !== want.end_time) return false;
    remaining.delete(slot.weekday);
  }
  return remaining.size === 0;
}
export function assignmentMatchesIntent(assignment, intent, { requireEnd = true } = {}) {
  if (!isPlainObject(assignment) || !isPlainObject(intent) || !Number.isInteger(intent.expected) || intent.expected < 0) return false;
  const slots = intentSlots(intent);
  return slots !== null
    && typeof assignment.id === 'string' && assignment.id !== ''
    && assignment.inquiry_id === intent.inquiry
    && assignment.revision === intent.expected + 1
    && assignment.course_title === String(intent.course ?? '').trim()
    && assignment.unit_title === String(intent.unit ?? '').trim()
    && assignment.mode === intent.mode
    && assignment.status === intent.status
    && assignment.mix_reviewed === intent.reviewed
    && slotsMatch(assignment.slots, slots, requireEnd);
}

// A registered student's schedule save (admin_save_individual_recurring_schedule): proven only by the
// student's own schedule at revision expected + 1 with the same mode and slot set.
export function studentScheduleMatchesIntent(assignment, intent) {
  if (!isPlainObject(assignment) || !isPlainObject(intent) || !Number.isInteger(intent.expected) || intent.expected < 0) return false;
  const slots = intentSlots(intent);
  return slots !== null && assignment.revision === intent.expected + 1 && assignment.mode === intent.mode
    && slotsMatch(assignment.slots, slots, true);
}

// admin_save_schedule_assignment success: { result:'saved', assignment (this exact intent), occupancy }.
// Anything else — including a well-formed envelope that contradicts what was submitted — is
// indeterminate: the write may or may not have committed as intended.
export function validSaveEnvelope(data, intent, capacity = 6) {
  return isPlainObject(data) && data.result === 'saved'
    && assignmentMatchesIntent(data.assignment, intent, { requireEnd: false })
    && canonicalOccupancy(data.occupancy, capacity) !== null;
}

// Server-reported occupants of one 30-minute cell (a validated row). confirmed + tentative is used
// because the server clamps remaining at 0 (an overbooked cell would otherwise look one seat freer).
const cellOccupants = (row) => row.confirmed + row.tentative;

// Smallest remaining seat count across every 30-minute cell of the automatic interval, or null
// (unknown) when any of those cells is absent or malformed — never an assumed empty cell. ownSlots
// are the edited student's own canonical, counted slots: their seat is excluded only from the cells
// it actually overlaps, so a student is never counted against themselves. Unsaved draft selections
// are never subtracted, and the server's max-capacity validation on save stays authoritative.
export function intervalMinRemaining(occupancy, weekday, startTime, capacity = 6, ownSlots = []) {
  if (!isStartAllowed(weekday, startTime) || !Array.isArray(occupancy)) return null;
  const rows = new Map();
  for (const row of occupancy) {
    if (!isPlainObject(row)) continue;
    const key = cellKey(row.weekday, row.start_time);
    // A duplicated cell is ambiguous: mark it unknown rather than picking one.
    rows.set(key, rows.has(key) ? null : row);
  }
  const own = (Array.isArray(ownSlots) ? ownSlots : [])
    .filter((slot) => Number(slot?.weekday) === weekday && Number.isFinite(toMinutes(slot.start_time)))
    .map((slot) => {
      const from = toMinutes(slot.start_time);
      const to = Number.isFinite(toMinutes(slot.end_time)) ? toMinutes(slot.end_time) : from + (slotDuration(weekday) || 0);
      return [from, to];
    });
  const start = toMinutes(startTime);
  let min = capacity;
  for (let minute = start; minute < start + slotDuration(weekday); minute += 30) {
    const row = rows.get(cellKey(weekday, timeText(minute)));
    if (!isOccupancyRow(row, capacity)) return null;
    const occupants = cellOccupants(row);
    const mine = own.filter(([from, to]) => from < minute + 30 && to > minute).length;
    const remaining = capacity - Math.max(0, occupants - mine);
    min = Math.min(min, Math.min(capacity, Math.max(0, remaining)));
  }
  return min;
}

export function slotPayload(mode, slots) {
  return assignmentSlots(mode, cleanSlots(slots))
    .map(({ weekday, start_time: startTime }) => ({ weekday, start_time: startTime }))
    .sort(byWeekday);
}

export function scheduleErrorCopy(error) {
  const message = String(error?.message || '');
  if (message.includes('schedule capacity exceeded')) return '학원 동시 정원 6명을 초과합니다. 다른 시간을 선택해 주세요.';
  if (message.includes('schedule assignment changed')) return '다른 관리자가 먼저 변경했습니다. 최신 시간표를 다시 확인해 주세요.';
  if (message.includes('course mix review required')) return '현재 과정 구성을 확인하고 과정 구성 확인란에 체크해 주세요.';
  if (message.includes('individual schedule changed')) return '다른 관리자가 먼저 변경했습니다. 최신 시간표를 다시 확인해 주세요.';
  if (message.includes('overlaps existing student session')) return '이 학생의 기존 수업·보강과 시간이 겹칩니다. 다른 시간을 선택해 주세요.';
  if (message.includes('admin required')) return '관리자 권한이 필요합니다. 다시 로그인해 주세요.';
  return message || '저장하지 못했습니다.';
}
