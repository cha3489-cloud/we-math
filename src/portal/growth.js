// Clear Progress (first slice): plan-completion summary for the logged-in student.
// Data comes only from the self-only `student_growth_summary` RPC. Points are earned from
// teacher-confirmed plan items; a student "submitted" item is shown as "선생님 확인 중".
// All copy is written with textContent; nothing from the payload is parsed as HTML.

export const GROWTH_RPC = 'student_growth_summary';
export const AVATAR_THRESHOLDS = [0, 120, 300, 550, 850, 1250, 1750, 2400];

const RULE_COPY = {
  daily_plan_complete: '하루 계획 완료',
  redo_success: '재풀이 확인',
  weekly_plan_complete: '주간 계획 완주',
};
const STAGES = [
  { code: 'start', label: '시작하기', goal: '선생님 확인까지 끝난 완료일 1회' },
  { code: 'steady', label: '꾸준히 하기', goal: '최근 4주 계획일 2일 이상 · 완료율 70% 이상' },
  { code: 'self_check', label: '스스로 점검하기', locked: true },
  { code: 'deepen', label: '깊이 더하기', locked: true },
];
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];

export function growthEnabled(env = {}) {
  return env?.VITE_STUDENT_GROWTH !== 'off';
}

// Only the exact "summary function not deployed yet" errors fall back to the preparing state.
// Permission, auth, network and server errors stay visible as errors.
export function isGrowthBackendMissing(error) {
  if (!error || typeof error.message !== 'string') return false;
  if (error.code === 'PGRST202') return error.message.includes('public.' + GROWTH_RPC);
  if (error.code === '42883') return error.message.includes('public.' + GROWTH_RPC + '(');
  return false;
}

const count = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const percent = (part, whole) => (whole > 0 ? Math.max(0, Math.min(100, Math.round((part / whole) * 100))) : 0);
function isoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isNaN(date.getTime()) ? null : date;
}
const shortDate = (date) => String(date.getUTCMonth() + 1).padStart(2, '0') + '.' + String(date.getUTCDate()).padStart(2, '0');

function levelInfo(summary, total) {
  let level = Number.isInteger(summary.avatar_level) && summary.avatar_level >= 1 && summary.avatar_level <= 8
    ? summary.avatar_level
    : AVATAR_THRESHOLDS.filter((t) => t <= total).length;
  level = Math.max(1, level);
  const floor = AVATAR_THRESHOLDS[level - 1];
  const next = level < AVATAR_THRESHOLDS.length ? AVATAR_THRESHOLDS[level] : null;
  const remaining = next === null ? null : Math.max(0, next - total);
  return { level, next, remaining, progress: next === null ? 100 : percent(total - floor, next - floor) };
}

function stageCopy(stage) {
  const current = ['none', 'start', 'steady'].includes(stage?.current) ? stage.current : 'none';
  const planned = count(stage?.recent_planned_days);
  const completed = Math.min(count(stage?.recent_completed_days), planned);
  const name = current === 'none' ? '시작 전' : STAGES.find((s) => s.code === current).label;
  let next;
  if (current === 'none') next = '다음 행동: 오늘 계획 항목을 끝내고 선생님 확인을 받아 첫 완료일을 만들어요.';
  else if (current === 'start') next = `다음 행동: 최근 4주 완료율 ${percent(completed, planned)}% (${completed}/${planned}일) · 계획일 2일 이상, 완료율 70% 이상이면 '꾸준히 하기' 단계예요.`;
  else next = '다음 행동: 지금처럼 계획을 끝까지 확인받아요. 다음 단계는 기록이 더 쌓이면 열려요.';
  const reached = current === 'steady' ? 2 : current === 'start' ? 1 : 0;
  const states = STAGES.map((s, index) => {
    if (s.locked) return 'locked';
    if (index < reached) return 'done';
    return index === reached ? 'next' : 'upcoming';
  });
  return { name, next, states };
}

function setMeter(bar, value) {
  bar.setAttribute('aria-valuenow', String(value));
  bar.querySelector('.growth-meter-fill').style.width = value + '%';
}

function el(document, tag, className, textValue) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (textValue !== undefined) node.textContent = textValue;
  return node;
}

function renderData(document, summary) {
  const byId = (id) => document.getElementById(id);

  // 1) Today: teacher-confirmed / total, submitted shown separately.
  const today = summary.today_plan && typeof summary.today_plan === 'object' ? summary.today_plan : {};
  const total = count(today.total);
  const confirmed = Math.min(count(today.confirmed), total);
  const submitted = Math.min(count(today.submitted), total - confirmed);
  if (today.has_plan === true && total > 0) {
    byId('growthTodayCount').textContent = confirmed + '/' + total;
    setMeter(byId('growthTodayBar'), percent(confirmed, total));
    const remaining = total - confirmed - submitted;
    const parts = [];
    if (confirmed === total) parts.push('오늘 계획을 모두 선생님께 확인받았어요.');
    if (submitted) parts.push(`선생님 확인 중 ${submitted}개`);
    if (remaining) parts.push(`남은 항목 ${remaining}개`);
    if (confirmed < total) parts.push('모두 확인되면 하루 계획 완료 +20P');
    byId('growthTodayNote').textContent = parts.join(' · ');
  } else {
    byId('growthTodayCount').textContent = '-';
    setMeter(byId('growthTodayBar'), 0);
    byId('growthTodayNote').textContent = today.has_plan === true
      ? '오늘은 확인할 계획 항목이 없어요.'
      : '오늘 공개된 학습계획이 아직 없어요.';
  }

  // 2) This week: completed / planned days. +50P is only a condition in progress until the week closes.
  const planned = count(summary.planned_days);
  const completedDays = Math.min(count(summary.completed_days), planned);
  byId('growthWeekCount').textContent = completedDays + '/' + planned;
  setMeter(byId('growthWeekBar'), percent(completedDays, planned));
  const start = isoDate(summary.week_start);
  const end = isoDate(summary.week_end);
  byId('growthWeekRange').textContent = start && end
    ? `${shortDate(start)}(${WEEKDAYS[start.getUTCDay()]})–${shortDate(end)}(${WEEKDAYS[end.getUTCDay()]})`
    : '';
  byId('growthWeekNote').textContent = planned === 0
    ? '이번 주 공개된 계획일이 아직 없어요.'
    : completedDays === planned
      ? `주간 완주 +50P 달성 조건 진행 중 · 지금까지 계획일 ${planned}일을 모두 완료했어요. 주가 끝난 뒤 처리돼요.`
      : `주간 완주 +50P 달성 조건 진행 중 · 계획일 ${planned}일 중 ${completedDays}일 완료 · 주가 끝난 뒤 모든 계획일이 확인되면 적립돼요.`;

  // 3) Points and avatar level.
  const points = count(summary.total_points);
  const level = levelInfo(summary, points);
  byId('growthPoints').textContent = points + 'P';
  byId('growthLevel').textContent = 'Lv' + level.level;
  setMeter(byId('growthLevelBar'), level.progress);
  byId('growthLevelNote').textContent = level.next === null ? '최고 레벨 Lv8에 도달했어요.' : `Lv${level.level + 1}까지 ${level.remaining}P`;

  // 4) Growth stage, separate from points.
  const stage = stageCopy(summary.growth_stage);
  byId('growthStageName').textContent = stage.name;
  byId('growthStageNext').textContent = stage.next;
  byId('growthStageList').replaceChildren(...STAGES.map((s, index) => {
    const li = el(document, 'li', 'growth-stage-step');
    li.dataset.state = stage.states[index];
    li.append(el(document, 'strong', '', s.label), document.createTextNode(' '),
      el(document, 'span', 'meta', s.locked ? '준비 중 · 기록이 더 쌓이면 열려요' : s.goal));
    return li;
  }));

  // 5) Recent ledger entries (self only, minimal fields).
  const recent = (Array.isArray(summary.recent) ? summary.recent : [])
    .filter((row) => row && typeof row === 'object' && Object.hasOwn(RULE_COPY, row.rule_code) && count(row.points) > 0);
  byId('growthRecent').replaceChildren(...recent.map((row) => {
    const li = el(document, 'li', 'growth-recent-row');
    li.append(el(document, 'span', 'growth-recent-label', RULE_COPY[row.rule_code]), document.createTextNode(' '),
      el(document, 'strong', 'growth-recent-points', '+' + count(row.points) + 'P'));
    const date = isoDate(row.earned_on);
    if (date) {
      const time = el(document, 'time', 'meta', shortDate(date));
      time.dateTime = row.earned_on;
      li.append(document.createTextNode(' '), time);
    }
    return li;
  }));
  byId('growthRecentEmpty').hidden = recent.length > 0;
}

const STATUS_COPY = {
  loading: '성장 기록을 불러오는 중이에요…',
  unlinked: '성장 기록은 원장님이 학생 정보를 연결한 뒤 표시돼요.',
  missing: '성장 기록 준비 중이에요. 과제는 아래에서 그대로 확인할 수 있어요.',
  error: '성장 기록을 불러오지 못했어요. 과제는 아래에서 그대로 확인할 수 있어요.',
};

export function renderGrowth(document, state) {
  const panel = document.getElementById('growthPanel');
  const status = document.getElementById('growthStatus');
  const body = document.getElementById('growthBody');
  const retry = document.getElementById('growthRetry');
  if (!panel) return;
  if (state?.kind === 'disabled') { panel.hidden = true; return; }
  let kind = state?.kind;
  if (kind === 'data') {
    const s = state.summary;
    kind = s?.status === 'ready' ? 'ready' : s?.status === 'unlinked' ? 'unlinked' : 'error';
  }
  if (!Object.hasOwn(STATUS_COPY, kind) && kind !== 'ready') kind = 'error';
  panel.hidden = false;
  panel.setAttribute('aria-busy', String(kind === 'loading'));
  status.classList.toggle('growth-status-error', kind === 'error');
  retry.hidden = kind !== 'error';
  if (kind === 'ready') {
    status.textContent = '';
    status.hidden = true;
    renderData(document, state.summary);
    body.hidden = false;
    return;
  }
  status.hidden = false;
  status.textContent = STATUS_COPY[kind];
  body.hidden = true;
}

let growthRequest = 0;
export async function loadGrowth(document, { rpc, enabled = true } = {}) {
  const request = ++growthRequest;
  if (!enabled) { renderGrowth(document, { kind: 'disabled' }); return; }
  const retry = document.getElementById('growthRetry');
  if (retry) retry.onclick = () => { loadGrowth(document, { rpc, enabled }); };
  renderGrowth(document, { kind: 'loading' });
  let state;
  try {
    const { data, error } = await rpc();
    if (error) state = { kind: isGrowthBackendMissing(error) ? 'missing' : 'error' };
    else state = { kind: 'data', summary: data };
  } catch {
    state = { kind: 'error' };
  }
  if (request !== growthRequest) return;
  renderGrowth(document, state);
}
