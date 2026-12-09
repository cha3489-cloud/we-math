// 홈 · 전체 지표: academy-wide KPIs. The canonical source is the versioned, server-derived
// admin_home_snapshot_v1 RPC (validated by admin-home-snapshot.js). Only while a database has not
// received that migration yet (the exact missing-RPC error) does the home fall back to the legacy
// client-derived sources: the admin_today_operations snapshot, the assignment/question operations
// summary, the exact open-question count and the student registry. No sample numbers: a value the
// sources cannot prove is shown as a state, not a number.
import { buildOperationsBuckets } from './operations-dashboard.js';
import { isOpsBackendMissing } from './kiosk-operations.js';
import { AdminHomeSnapshotContractError, isAdminHomeSnapshotMissing, safeSum } from './admin-home-snapshot.js';

export const HOME_METRIC_KEYS = ['enrolled', 'sessionsToday', 'missing', 'checkout', 'submitted', 'revisionOverdue', 'questions', 'studentsNeedingAction'];
const SOURCE_OF = {
  enrolled: 'registry', sessionsToday: 'snapshot', missing: 'snapshot', checkout: 'snapshot',
  submitted: 'summary', revisionOverdue: 'summary', questions: 'questions', studentsNeedingAction: 'summary',
};
const ACTIONS = [
  { key: 'missing', label: '출석 미확인', source: 'snapshot', view: 'today-attendance', target: '', filter: 'missing' },
  { key: 'checkout', label: '하원 확인 필요', source: 'snapshot', view: 'today-attendance', target: '', filter: 'checkout_needed' },
  { key: 'principalCheck', label: '원장 확인 필요', source: 'summary', view: 'manage', target: 'action', filter: 'principal_check' },
  { key: 'submitted', label: '제출 검토 대기', source: 'summary', view: 'review', target: '' },
  { key: 'revision', label: '수정 대기', source: 'summary', view: 'manage', target: 'action', filter: 'needs_revision' },
  { key: 'overdue', label: '미제출 지연', source: 'summary', view: 'manage', target: 'action', filter: 'overdue' },
  { key: 'questions', label: '미답변 질문', source: 'questions', view: 'questions', target: '' },
  { key: 'students', label: '조치 필요한 학생', source: 'summary', view: 'manage', target: 'students' },
];
const STUDENT_STATUSES = ['active', 'paused', 'returning', 'withdrawn'];
const STUDENT_STATUS_COPY = { active: '재원', paused: '휴원', returning: '복학예정', withdrawn: '퇴원' };
const STATE_COPY = {
  loading: '불러오는 중',
  error: '불러오지 못했습니다',
  missing: 'DB 적용 전',
  unavailable: '학생 운영대장 연결 전',
  // The source answered, but not in a shape that proves a number. Never shown as zero or 완료.
  invalid: '확인 불가',
};

// A count is only known when the source returned a non-negative integer; anything else is unknown
// (null), which is distinct from a legitimate zero.
const knownCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const sumKnown = (...values) => (values.every((value) => value !== null) ? safeSum(values) : null);
const uniqueBy = (rows, key) => new Set(rows.map((row) => row[key])).size === rows.length;
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

// The minimum attendance semantics the operations dashboard relies on (see operations-dashboard.js
// and the admin_today_operations contract). A row that cannot prove them makes its whole array
// unprovable; it is never filtered away or guessed into a bucket.
const ATTENDANCE_STATUSES = ['scheduled', 'present', 'late', 'absent', 'excused'];
const SESSION_STATUSES = ['scheduled', 'cancelled'];
const FOLLOWUP_KINDS = ['missing', 'checkout_needed'];
const instant = (value) => (typeof value === 'string' ? Date.parse(value) : NaN);
const isSessionRow = (row) => isObject(row)
  && nonEmptyString(row.attendance_id)
  && ATTENDANCE_STATUSES.includes(row.status)
  && SESSION_STATUSES.includes(row.session_status)
  && Number.isFinite(instant(row.starts_at)) && Number.isFinite(instant(row.ends_at))
  && instant(row.ends_at) > instant(row.starts_at)
  && (row.open_followups === undefined
    || (Array.isArray(row.open_followups) && row.open_followups.every((kind) => FOLLOWUP_KINDS.includes(kind))));
const sessionRowsOrNull = (value) => (Array.isArray(value) && value.every(isSessionRow) && uniqueBy(value, 'attendance_id') ? value : null);

// studentItems are produced locally by summarizeStudentOperations: one row per student account
// (profile UUID; two students may share a display name) whose total is the sum of its known
// per-kind counts.
const STUDENT_ITEM_COUNT_KEYS = ['principal_check', 'submitted', 'needs_revision', 'overdue', 'questions'];
const isStudentItem = (row) => isObject(row)
  && nonEmptyString(row.profileId)
  && nonEmptyString(row.name)
  && knownCount(row.total) !== null
  && isObject(row.counts)
  && STUDENT_ITEM_COUNT_KEYS.every((key) => knownCount(row.counts[key]) !== null)
  && row.total === safeSum(STUDENT_ITEM_COUNT_KEYS.map((key) => row.counts[key]));
const studentItemCount = (value) => (Array.isArray(value) && value.every(isStudentItem) && uniqueBy(value, 'profileId') ? value.length : null);

function sourceState(source) {
  if (!source || source.status === 'loading') return 'loading';
  if (source.status === 'ready') return 'ready';
  return isOpsBackendMissing(source.error) ? 'missing' : 'error';
}

// The registry may arrive as a loader source ({ status, data | error }) or, for callers that only
// read local state, as the bare registry ({ mode, students }), which is treated as ready.
function registrySource(registry) {
  if (registry && typeof registry === 'object' && 'status' in registry && !('mode' in registry)) return registry;
  return { status: 'ready', data: registry };
}
// A persistent registry row is only counted when it proves its identity and a declared status.
// Anything else (null, a primitive, missing id/status, unknown status, non-boolean isTestData)
// makes the whole registry unprovable rather than silently dropping the row from the counts.
const isRegistryRow = (row) => isObject(row)
  && typeof row.id === 'string' && row.id.trim() !== ''
  && (row.name === undefined || typeof row.name === 'string')
  && STUDENT_STATUSES.includes(row.status)
  && (row.isTestData === undefined || typeof row.isTestData === 'boolean');

// null = not a connected persistent registry; INVALID_REGISTRY = connected but malformed.
const INVALID_REGISTRY = Symbol('invalid registry');
function registryFacts(registry) {
  if (registry?.mode !== 'persistent' || !Array.isArray(registry.students)) return null;
  // A repeated id is one student listed twice; counting both would inflate every status.
  if (!registry.students.every(isRegistryRow) || !uniqueBy(registry.students, 'id')) return INVALID_REGISTRY;
  const real = registry.students.filter((student) => student.isTestData !== true);
  const counts = Object.fromEntries(STUDENT_STATUSES.map((status) => [status, real.filter((student) => student.status === status).length]));
  return { counts, excludedTest: registry.students.length - real.length };
}

export function computeHomeMetrics({ snapshot, summary, questions, registry }, now = new Date()) {
  const states = { snapshot: sourceState(snapshot), summary: sourceState(summary), questions: sourceState(questions) };
  const registryInput = registrySource(registry);
  const registryState = registryInput.status === 'loading' ? 'loading' : registryInput.status === 'ready' ? 'ready' : 'error';
  const rawFacts = registryState === 'ready' ? registryFacts(registryInput.data) : null;
  const facts = rawFacts === INVALID_REGISTRY ? null : rawFacts;
  states.registry = registryState === 'ready'
    ? (rawFacts === INVALID_REGISTRY ? 'invalid' : facts ? 'ready' : 'unavailable')
    : registryState;

  // Per-value results: a number when proven, null when the (ready) source cannot prove it.
  const values = {};
  const details = {};
  if (states.snapshot === 'ready') {
    const data = isObject(snapshot.data) ? snapshot.data : null;
    const today = sessionRowsOrNull(data?.sessions);
    const older = sessionRowsOrNull(data?.unresolved_sessions);
    values.sessionsToday = today ? today.filter((row) => row.session_status !== 'cancelled').length : null;
    // The same attendance row in both arrays would be counted twice by the combined buckets.
    if (today && older && uniqueBy([...today, ...older], 'attendance_id')) {
      const buckets = buildOperationsBuckets(data, now);
      values.missing = buckets.counts.missing;
      values.checkout = buckets.counts.checkout_needed;
    } else {
      values.missing = null;
      values.checkout = null;
    }
    details.sessionsToday = '취소된 수업 제외';
    details.missing = '지난 미처리 포함';
    details.checkout = '지난 미처리 포함';
  }
  const summaryValues = {};
  if (states.summary === 'ready') {
    const data = isObject(summary.data) ? summary.data : null;
    const counts = isObject(data?.counts) ? data.counts : {};
    for (const key of ['principal_check', 'submitted', 'needs_revision', 'overdue']) summaryValues[key] = knownCount(counts[key]);
    values.submitted = summaryValues.submitted;
    values.revisionOverdue = sumKnown(summaryValues.needs_revision, summaryValues.overdue);
    values.studentsNeedingAction = studentItemCount(data?.studentItems);
    details.submitted = '오래된 제출부터 검토';
    details.revisionOverdue = `수정 대기 ${summaryValues.needs_revision} · 미제출 지연 ${summaryValues.overdue}`;
    details.studentsNeedingAction = '과제·질문 기준';
  }
  if (states.questions === 'ready') {
    values.questions = knownCount(questions.data);
    details.questions = '답변 대기';
  }
  if (facts) {
    values.enrolled = facts.counts.active;
    details.enrolled = facts.excludedTest ? `가상 테스트 ${facts.excludedTest}명 제외` : '학생 운영대장 기준';
  }

  const metrics = Object.fromEntries(HOME_METRIC_KEYS.map((key) => {
    const status = states[SOURCE_OF[key]];
    if (status === 'invalid') return [key, { status, value: null, detail: STATE_COPY.invalid }];
    if (status !== 'ready') return [key, { status, value: null, detail: STATE_COPY[status] }];
    if (values[key] === null) return [key, { status: 'invalid', value: null, detail: STATE_COPY.invalid }];
    return [key, { status, value: values[key], detail: details[key] || '' }];
  }));

  const actionCounts = {
    missing: values.missing, checkout: values.checkout, submitted: values.submitted, questions: values.questions,
    principalCheck: summaryValues.principal_check, revision: summaryValues.needs_revision, overdue: summaryValues.overdue,
    students: values.studentsNeedingAction,
  };
  const actions = ACTIONS.map(({ source, ...action }) => {
    const state = states[source];
    if (state !== 'ready') return { ...action, status: state, count: null };
    const total = actionCounts[action.key];
    if (!Number.isSafeInteger(total)) return { ...action, status: 'invalid', count: null };
    return { ...action, status: total > 0 ? 'todo' : 'done', count: total };
  });

  const students = facts
    ? { status: 'ready', ...facts }
    : { status: states.registry, counts: null, excludedTest: 0 };
  return { metrics, actions, students };
}

// Home KPI / action → canonical metric key of contract admin_home_snapshot.v1.
const CANONICAL_ACTION_METRIC = {
  missing: 'attendance_missing', checkout: 'checkout_needed', principalCheck: 'assignments_principal_check',
  submitted: 'assignments_submitted', revision: 'assignments_needs_revision', overdue: 'assignments_overdue',
  questions: 'questions_open', students: 'students_needing_action',
};
const CANONICAL_STATES = ['loading', 'error', 'invalid'];

// Maps a canonical snapshot source ({ status, data } where data is the output of
// parseAdminHomeSnapshot) onto the exact model the home already renders. Every non-ready state
// applies to every card, action and the student panel at once: one source, one state.
function homeInState(state) {
  return {
    metrics: Object.fromEntries(HOME_METRIC_KEYS.map((key) => [key, { status: state, value: null, detail: STATE_COPY[state] }])),
    actions: ACTIONS.map(({ source: _source, ...action }) => ({ ...action, status: state, count: null })),
    students: { status: state, counts: null, excludedTest: 0 },
  };
}

export function computeHomeFromSnapshot(source) {
  const state = source?.status === 'ready' ? 'ready' : CANONICAL_STATES.includes(source?.status) ? source.status : 'error';
  if (state !== 'ready') return homeInState(state);
  const m = source.data.metrics;
  const counts = Object.fromEntries(STUDENT_STATUSES.map((status) => [status, m[`students_${status}`].count]));
  const excludedTest = safeSum(STUDENT_STATUSES.map((status) => m[`students_${status}`].excludedTest));
  const revision = m.assignments_needs_revision.count;
  const overdue = m.assignments_overdue.count;
  const revisionOverdue = safeSum([revision, overdue]);
  // A sum the browser cannot represent exactly is never rendered as a rounded number.
  if (excludedTest === null || revisionOverdue === null) return homeInState('invalid');
  const entries = {
    enrolled: [counts.active, excludedTest ? `가상 테스트 ${excludedTest}명 제외` : '학생 운영대장 기준'],
    sessionsToday: [m.sessions_today.count, '취소된 수업 제외'],
    missing: [m.attendance_missing.count, '지난 미처리 포함'],
    checkout: [m.checkout_needed.count, '지난 미처리 포함'],
    submitted: [m.assignments_submitted.count, '오래된 제출부터 검토'],
    revisionOverdue: [revisionOverdue, `수정 대기 ${revision} · 미제출 지연 ${overdue}`],
    questions: [m.questions_open.count, '답변 대기'],
    studentsNeedingAction: [m.students_needing_action.count, '과제·질문 기준'],
  };
  return {
    metrics: Object.fromEntries(HOME_METRIC_KEYS.map((key) => [key, { status: 'ready', value: entries[key][0], detail: entries[key][1] }])),
    actions: ACTIONS.map(({ source: _source, ...action }) => {
      const count = m[CANONICAL_ACTION_METRIC[action.key]].count;
      return { ...action, status: count > 0 ? 'todo' : 'done', count };
    }),
    students: { status: 'ready', counts, excludedTest },
  };
}

export function bindAdminHome(document, {
  loaders, readRegistry = () => null, isCurrent = () => true, now = () => new Date(), onNavigate = () => {},
  onCanonicalReferenceTime = () => {},
}) {
  const byId = (id) => document.getElementById(id);
  // With a registry loader the canonical registry is reloaded on every home refresh (under the
  // same generation guard); without one the home only reads the registry's local state.
  const sourceKeys = ['snapshot', 'summary', 'questions', ...(typeof loaders.registry === 'function' ? ['registry'] : [])];
  const loadingSources = () => Object.fromEntries(sourceKeys.map((key) => [key, { status: 'loading' }]));
  const hasCanonical = typeof loaders.canonical === 'function';
  // mode 'canonical' renders state.canonical only; 'legacy' renders the per-source fallback.
  const state = {
    generation: 0, mode: hasCanonical ? 'canonical' : 'legacy', canonical: { status: 'loading' }, sources: loadingSources(),
  };
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function renderMetrics(metrics) {
    for (const key of HOME_METRIC_KEYS) {
      const card = document.querySelector(`[data-home-metric="${key}"]`);
      if (!card) continue;
      const metric = metrics[key];
      card.dataset.state = metric.status;
      card.querySelector('.home-kpi-value').textContent = metric.status === 'ready'
        ? String(metric.value)
        : metric.status === 'loading' ? '…' : '—';
      card.querySelector('.home-kpi-detail').textContent = metric.detail;
    }
  }

  function renderActions(actions) {
    const publication = state.generation;
    const items = actions.map((action) => {
      const item = el('li', 'home-action');
      item.dataset.homeAction = action.key;
      item.dataset.state = action.status;
      if (action.status === 'todo') {
        const button = el('button', 'home-action-open');
        button.type = 'button';
        button.append(el('span', 'home-action-label', action.label), el('strong', 'home-action-count', `${action.count}건`), el('span', 'home-action-go', '바로 처리'));
        button.addEventListener('click', () => {
          if (!button.isConnected || publication !== state.generation || !isCurrent()) return;
          onNavigate(action.view, action.target, { filter: action.filter || '', launcher: button });
        });
        item.append(button);
      } else {
        const copy = action.status === 'done' ? '완료' : STATE_COPY[action.status] || '확인할 수 없습니다';
        item.append(el('span', 'home-action-label', action.label), el('span', 'home-action-state', copy));
      }
      return item;
    });
    byId('adminHomeActions').replaceChildren(...items);
  }

  function renderStudents(students) {
    const list = byId('adminHomeStudentCounts');
    const note = byId('adminHomeStudentsNote');
    if (students.status !== 'ready') {
      list.replaceChildren();
      note.textContent = {
        loading: '학생 운영대장을 불러오는 중입니다.',
        error: '학생 운영대장을 불러오지 못했습니다. 새로고침해 주세요. 이전 숫자는 표시하지 않습니다.',
        invalid: '학생 운영대장 응답을 확인할 수 없습니다(확인 불가). 새로고침해 주세요. 인원은 표시하지 않습니다.',
      }[students.status] || '학생 운영대장이 연결되면 재원·휴원·복학예정·퇴원 인원을 표시합니다. 가상 테스트 데이터로는 계산하지 않습니다.';
      return;
    }
    list.replaceChildren(...STUDENT_STATUSES.map((status) => {
      const row = el('div', 'home-student-count');
      row.dataset.status = status;
      row.append(el('dt', '', STUDENT_STATUS_COPY[status]), el('dd', '', `${students.counts[status]}명`));
      return row;
    }));
    note.textContent = students.excludedTest ? `가상 테스트 학생 ${students.excludedTest}명은 제외했습니다.` : '학생 운영대장 기준입니다.';
  }

  const CANONICAL_STATUS_COPY = {
    loading: '최신 운영 지표를 불러오는 중입니다.',
    error: '운영 지표를 불러오지 못했습니다. 새로고침해 주세요. 이전 숫자는 표시하지 않습니다.',
    invalid: '운영 지표 응답을 확인할 수 없어 표시하지 않았습니다. 새로고침해 주세요.',
  };
  function renderCanonical() {
    const result = computeHomeFromSnapshot(state.canonical);
    renderMetrics(result.metrics);
    renderActions(result.actions);
    renderStudents(result.students);
    byId('adminHomeStatus').textContent = CANONICAL_STATUS_COPY[result.students.status] || '';
  }

  function render() {
    if (state.mode === 'canonical') { renderCanonical(); return; }
    const registry = state.sources.registry || readRegistry();
    const result = computeHomeMetrics({ ...state.sources, registry }, now());
    renderMetrics(result.metrics);
    renderActions(result.actions);
    renderStudents(result.students);
    const statuses = Object.values(state.sources).map((source) => source.status);
    const unknown = [...Object.values(result.metrics), ...result.actions].some((entry) => entry.status === 'invalid');
    byId('adminHomeStatus').textContent = statuses.includes('loading')
      ? '최신 운영 지표를 불러오는 중입니다.'
      : statuses.includes('error') ? '일부 지표를 불러오지 못했습니다. 새로고침해 주세요.'
        : unknown ? '일부 지표는 서버 응답으로 확인할 수 없어 표시하지 않았습니다. 새로고침해 주세요.' : '';
  }

  async function refresh() {
    const generation = ++state.generation;
    const current = () => generation === state.generation && isCurrent();
    if (!current()) return false;
    if (hasCanonical) {
      state.mode = 'canonical';
      state.canonical = { status: 'loading' };
      onCanonicalReferenceTime(null);
      render();
      let next;
      try {
        next = { status: 'ready', data: await loaders.canonical() };
      } catch (error) {
        // Only the exact "RPC not deployed yet" error may fall back; a contract violation is
        // 확인 불가 and every other failure (permission, network, SQL) stays a visible error.
        next = isAdminHomeSnapshotMissing(error) ? null
          : { status: error instanceof AdminHomeSnapshotContractError ? 'invalid' : 'error', error };
      }
      // A response from an older refresh, or one that arrives after the operator left the home,
      // neither publishes nor starts the fallback.
      if (!current()) return false;
      if (next) {
        state.canonical = next;
        onCanonicalReferenceTime(next.status === 'ready' ? next.data.generatedAt : null);
        render();
        return true;
      }
      state.mode = 'legacy';
      onCanonicalReferenceTime(null);
    }
    state.sources = loadingSources();
    render();
    await Promise.all(Object.keys(state.sources).map(async (key) => {
      let next;
      try {
        next = { status: 'ready', data: await loaders[key]() };
      } catch (error) {
        next = { status: 'error', error };
      }
      if (!current()) return;
      state.sources[key] = next;
      render();
    }));
    return current();
  }

  // Tabs: a two-tab view switch for the KPI groups (WAI-ARIA tabs, roving tabindex).
  const tabs = [...document.querySelectorAll('#adminHomeTabs [role=tab]')];
  function selectTab(tab, { focus = false } = {}) {
    for (const candidate of tabs) {
      const selected = candidate === tab;
      candidate.setAttribute('aria-selected', String(selected));
      candidate.tabIndex = selected ? 0 : -1;
      const panel = byId(candidate.getAttribute('aria-controls'));
      if (panel) panel.hidden = !selected;
    }
    if (focus) tab.focus();
  }
  const onTabClick = (event) => { const tab = event.target.closest('[role=tab]'); if (tab) selectTab(tab); };
  const onTabKey = (event) => {
    const index = tabs.indexOf(event.target.closest('[role=tab]'));
    if (index < 0) return;
    const nextIndex = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    selectTab(tabs[(nextIndex + tabs.length) % tabs.length], { focus: true });
  };
  const tabList = byId('adminHomeTabs');
  tabList.addEventListener('click', onTabClick);
  tabList.addEventListener('keydown', onTabKey);
  if (tabs.length) selectTab(tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') || tabs[0]);

  return {
    refresh,
    // Re-render with the latest registry (e.g. after it finished loading) without refetching.
    render,
    destroy() {
      state.generation += 1;
      tabList.removeEventListener('click', onTabClick);
      tabList.removeEventListener('keydown', onTabKey);
    },
  };
}
