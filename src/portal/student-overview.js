// Student dashboard overview: next lesson + 28-day learning record summary.
// Source: public.student_portal_overview() (20261208000000_student_guardian_records.sql), which resolves
// the caller through students.account_profile_id only. This module trusts nothing beyond an exact
// response allowlist: any extra key, wrong type or inconsistent count is treated as an error and nothing
// is rendered. Only the latest request may touch the screen.

const READY_KEYS = ['as_of_date', 'attendance', 'from_date', 'next_session', 'plans', 'redo', 'status', 'window_days'];
const ATTENDANCE_KEYS = ['absent', 'attended', 'eligible', 'excused', 'late'];
const PLAN_KEYS = ['completed_days', 'planned_days'];
const REDO_KEYS = ['confirmed', 'total'];
const SESSION_KEYS = ['ends_at', 'starts_at'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

export const OVERVIEW_EMPTY_COPY = '기록이 쌓이면 표시돼요.';
export const OVERVIEW_ERROR_COPY = '학습기록을 불러오지 못했어요. 잠시 후 다시 열어 주세요.';
export const OVERVIEW_UNLINKED_COPY = '학원에서 학생 계정 연결을 마치면 수업 일정과 학습기록이 표시돼요.';
export const OVERVIEW_PREPARING_COPY = '학습기록 화면을 준비하고 있어요.';
export const NO_NEXT_SESSION_COPY = '예정된 수업이 아직 없어요.';

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const hasExactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).sort().join(',') === keys.join(',');
const isCount = (value) => Number.isInteger(value) && value >= 0 && value <= 100000;
const isDate = (value) => typeof value === 'string' && DATE.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));
const isTimestamp = (value) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value));

// True only for "function does not exist" naming exactly public.student_portal_overview.
// Permission, network and every other error stay errors.
export function isOverviewBackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code !== 'PGRST202' && error.code !== '42883') return false;
  return /(?<![A-Za-z0-9_$.])public\.student_portal_overview(?![A-Za-z0-9_$])/.test(error.message);
}

export function isStudentPortalOverview(data) {
  if (hasExactKeys(data, ['status'])) return data.status === 'unlinked';
  if (!hasExactKeys(data, READY_KEYS) || data.status !== 'ready' || data.window_days !== 28) return false;
  if (!isDate(data.as_of_date) || !isDate(data.from_date) || data.from_date > data.as_of_date) return false;
  if (data.next_session !== null) {
    const s = data.next_session;
    if (!hasExactKeys(s, SESSION_KEYS) || !isTimestamp(s.starts_at) || !isTimestamp(s.ends_at)) return false;
    if (Date.parse(s.ends_at) <= Date.parse(s.starts_at)) return false;
  }
  const a = data.attendance;
  if (!hasExactKeys(a, ATTENDANCE_KEYS) || !ATTENDANCE_KEYS.every((k) => isCount(a[k]))) return false;
  if (a.attended > a.eligible || a.late > a.attended || a.attended + a.absent + a.excused > a.eligible) return false;
  const p = data.plans;
  if (!hasExactKeys(p, PLAN_KEYS) || !PLAN_KEYS.every((k) => isCount(p[k])) || p.completed_days > p.planned_days || p.planned_days > 28) return false;
  const r = data.redo;
  if (!hasExactKeys(r, REDO_KEYS) || !REDO_KEYS.every((k) => isCount(r[k])) || r.confirmed > r.total) return false;
  return true;
}

const kst = (value) => new Date(Date.parse(value) + KST_OFFSET_MS);
const pad = (n) => String(n).padStart(2, '0');
const hm = (d) => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

export function nextSessionText(session, now = new Date()) {
  if (!session) return NO_NEXT_SESSION_COPY;
  const start = kst(session.starts_at);
  const end = kst(session.ends_at);
  const day = `${start.getUTCMonth() + 1}월 ${start.getUTCDate()}일 (${WEEKDAYS[start.getUTCDay()]})`;
  const running = Date.parse(session.starts_at) <= now.getTime();
  return `${running ? '진행 중 · ' : ''}${day} ${hm(start)}–${hm(end)}`;
}

// Rows of [label, value, detail]. A zero denominator is "no record yet", never "0%".
export function overviewRows(data) {
  const a = data.attendance;
  const p = data.plans;
  const r = data.redo;
  return [
    ['출석', a.eligible ? `${a.attended} / ${a.eligible}회` : OVERVIEW_EMPTY_COPY,
      a.eligible ? `지각 ${a.late} · 결석 ${a.absent} · 인정결석 ${a.excused}` : ''],
    ['숙제·학습계획', p.planned_days ? `${p.completed_days} / ${p.planned_days}일 완료` : OVERVIEW_EMPTY_COPY,
      p.planned_days ? '계획한 날 중 선생님 확인까지 끝난 날' : ''],
    ['재풀이', r.total ? `${r.confirmed} / ${r.total}개 확인` : OVERVIEW_EMPTY_COPY,
      r.total ? '다시 푼 문제 중 선생님 확인을 마친 개수' : ''],
  ];
}

export function bindStudentOverview(document, { client, now = () => new Date() }) {
  const byId = (id) => document.getElementById(id);
  let seq = 0;

  function setState(state, message = '') {
    byId('studentOverview').dataset.state = state;
    byId('overviewStatus').textContent = message;
    byId('overviewContent').hidden = state !== 'ready';
  }

  function clear() {
    byId('overviewNextSession').textContent = '';
    byId('overviewRecords').replaceChildren();
    byId('overviewWindow').textContent = '';
  }

  function render(data) {
    clear();
    if (data.status === 'unlinked') { setState('unlinked', OVERVIEW_UNLINKED_COPY); return; }
    byId('overviewNextSession').textContent = nextSessionText(data.next_session, now());
    byId('overviewWindow').textContent = `최근 4주 (${Number(data.from_date.slice(5, 7))}월 ${Number(data.from_date.slice(8))}일부터)`;
    byId('overviewRecords').replaceChildren(...overviewRows(data).map(([label, value, detail]) => {
      const item = document.createElement('div');
      item.className = 'overview-record';
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      const strong = document.createElement('strong');
      strong.textContent = value;
      dd.append(strong);
      if (detail) {
        const small = document.createElement('small');
        small.textContent = detail;
        dd.append(small);
      }
      item.append(dt, dd);
      return item;
    }));
    setState('ready');
  }

  async function load() {
    seq += 1;
    const token = seq;
    clear();
    setState('loading', '불러오는 중…');
    let data;
    try {
      const response = await client.rpc('student_portal_overview');
      if (token !== seq) return;
      if (response?.error) {
        setState(isOverviewBackendMissing(response.error) ? 'preparing' : 'error',
          isOverviewBackendMissing(response.error) ? OVERVIEW_PREPARING_COPY : OVERVIEW_ERROR_COPY);
        return;
      }
      data = response?.data;
    } catch {
      if (token === seq) setState('error', OVERVIEW_ERROR_COPY);
      return;
    }
    if (!isStudentPortalOverview(data)) { setState('error', OVERVIEW_ERROR_COPY); return; }
    render(data);
  }

  function invalidate() {
    seq += 1;
    clear();
    setState('idle');
  }

  return { load, invalidate };
}
