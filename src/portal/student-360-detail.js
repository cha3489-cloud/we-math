// 학생 관리 > 상세: 학생 360도 통합 상세 (admin-only, read-only).
// Current information first (basic info, guardian, account link, active class timetable, "now"
// indicators), then collapsed history sections that load on first expand and page with '더 보기'
// via a server keyset cursor (every enrollment, submission attempt and admission state event is
// reachable this way). Every response is tied to a selection generation: selecting another
// student, filtering, saving or closing bumps it, so a late response can never render into
// another student's detail. Summary loads also carry a request number so, for the same student,
// only the newest refresh may render; section pages are tied to their section state object,
// which a refresh replaces. Remote text is rendered with textContent only. Nothing here writes.
import {
  DRY_RUN_BADGE, HISTORY_PAGE_SIZE, STUDENT_360_SECTIONS, STUDENT_STATUS_LABELS,
  accountText, describeHistoryItem, enrollmentMeta, enrollmentTitle, isStudent360BackendMissing, isStudentUuid, slotText,
} from './student-360.js';
import { kstDateTimeText } from './admissions.js';

export const STUDENT_360_COPY = Object.freeze({
  loading: '통합 상세를 불러오는 중…',
  refreshing: '통합 상세를 새로고침하는 중…',
  missing: '통합 상세는 서버 업데이트(migration) 적용 후 사용할 수 있습니다. 아래 기본정보 수정은 그대로 사용할 수 있습니다.',
  fixture: '테스트 데이터 모드에서는 통합 상세를 불러오지 않습니다. 실제 저장 모드에서 학생을 선택해 주세요.',
  invalid: '이 학생은 운영대장 ID가 올바르지 않아 통합 상세를 불러올 수 없습니다.',
  unlinked: '로그인 계정이 연결되지 않아 이 기록을 볼 수 없습니다. 이름·전화번호로 추정 연결하지 않습니다.',
  empty: '기록 없음',
  sectionLoading: '불러오는 중…',
  noSource: '연결된 원본 없음',
});

const reason = (error) => (typeof error?.message === 'string' && error.message ? error.message : '알 수 없는 오류');

export function bindStudent360(document, { repository, pageSize = HISTORY_PAGE_SIZE } = {}) {
  const byId = (id) => document.getElementById(id);
  const root = byId('student360');
  if (!root || !repository) return null;
  const status = byId('student360Status');
  const retry = byId('student360Retry');
  const refreshButton = byId('student360Refresh');
  const current = byId('student360Current');
  const enrollments = byId('student360Enrollments');
  const sources = byId('student360Sources');
  const sectionsRoot = byId('student360Sections');
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const freshSection = () => ({ loaded: false, loading: false, items: [], total: null, cursor: null, hasMore: false, available: true });
  const state = { studentId: null, generation: 0, summaryRequest: 0, summary: null, sections: {} };
  const parts = Object.fromEntries(STUDENT_360_SECTIONS.map(({ key }) => {
    const details = sectionsRoot.querySelector(`details[data-section="${key}"]`);
    return [key, {
      details,
      count: details.querySelector('[data-role=count]'),
      state: details.querySelector('[data-role=state]'),
      list: details.querySelector('[data-role=list]'),
      error: details.querySelector('[data-role=error]'),
      more: details.querySelector('[data-role=more]'),
    }];
  }));

  function resetSection(key) {
    state.sections[key] = freshSection();
    const p = parts[key];
    p.details.open = false;
    p.list.replaceChildren();
    p.state.textContent = '';
    p.error.textContent = '';
    p.more.hidden = true;
    p.more.disabled = false;
    p.more.textContent = '더 보기';
  }

  function reset() {
    state.generation += 1;
    state.studentId = null;
    state.summary = null;
    status.textContent = '';
    retry.hidden = true;
    refreshButton.hidden = true;
    current.replaceChildren();
    enrollments.replaceChildren();
    sources.replaceChildren();
    sectionsRoot.hidden = true;
    for (const { key } of STUDENT_360_SECTIONS) {
      resetSection(key);
      parts[key].count.textContent = '';
    }
  }

  function pair(dl, term, value) {
    dl.append(el('dt', '', term), el('dd', '', value));
  }

  function renderCurrent(data) {
    const s = data.student || {};
    const head = el('p', 'student-360-name', `${s.name || ''} · ${STUDENT_STATUS_LABELS[s.status] || s.status || ''}`);
    if (s.is_test_data) head.append(' ', el('span', 'student-test-badge', 'TEST'));
    const dl = el('dl', 'student-360-facts');
    pair(dl, '학년·학교', [s.grade, s.school].filter(Boolean).join(' · ') || '-');
    pair(dl, '등록일', s.registered_on || '-');
    pair(dl, '주 보호자', data.guardian ? [data.guardian.name, data.guardian.phone].filter(Boolean).join(' · ') || '-' : '보호자 정보 없음');
    pair(dl, '로그인 계정', accountText(data.account));
    const c = data.current || {};
    const next = c.next_class;
    pair(dl, '다음 수업', next ? [kstDateTimeText(next.scheduled_at), next.class_group_name].filter(Boolean).join(' · ') : '예정된 수업 기록 없음');
    pair(dl, '보강', `보강 예정 ${c.planned_makeups ?? 0}건`);
    pair(dl, '질문', c.open_questions === null || c.open_questions === undefined ? '계정 미연결로 확인 불가' : `답변 대기 ${c.open_questions}건`);
    pair(dl, '재풀이', c.redo_pending === null || c.redo_pending === undefined ? '계정 미연결로 확인 불가' : `재풀이 대기 과제 ${c.redo_pending}건`);
    pair(dl, '알림 실패', `${c.failed_messages ?? 0}건`);
    current.replaceChildren(head, dl);
  }

  function enrollmentBlock(e) {
    const box = el('div', 'student-360-enrollment');
    box.append(el('p', 'student-360-enrollment-title', enrollmentTitle(e)));
    box.append(el('p', 'student-360-enrollment-meta', enrollmentMeta(e)));
    const slots = Array.isArray(e.schedules) ? e.schedules : [];
    if (!slots.length) {
      box.append(el('p', 'student-360-empty', e.class_group ? '등록된 주간 시간표 없음' : '반이 배정되지 않아 시간표 없음'));
      return box;
    }
    const ul = el('ul', 'student-360-slots');
    for (const slot of slots) {
      const range = slot.effective_to ? ` · ${slot.effective_from || ''}~${slot.effective_to}` : (slot.effective_from ? ` · ${slot.effective_from}부터` : '');
      ul.append(el('li', slot.active ? '' : 'is-inactive', `${slotText(slot)}${range}${slot.active ? '' : ' · 운영 종료'}`));
    }
    box.append(ul);
    return box;
  }

  // The summary carries the student's active enrollments (bounded); every enrollment, including
  // ended/paused ones, is paged in the '수강 이력 전체' section.
  function renderEnrollments(data) {
    const active = (Array.isArray(data.enrollments) ? data.enrollments : []).filter((e) => e.status === 'active');
    const nodes = [el('h4', '', '현재 수강·시간표')];
    if (active.length) nodes.push(...active.map(enrollmentBlock));
    else nodes.push(el('p', 'student-360-empty', '현재 수강 중인 반이 없습니다.'));
    const activeTotal = Number(data.active_enrollments_total ?? active.length);
    if (activeTotal > active.length) nodes.push(el('p', 'student-360-note', `현재 수강 ${activeTotal}건 중 ${active.length}건을 표시합니다.`));
    const total = Number(data.enrollments_total ?? active.length);
    nodes.push(el('p', 'student-360-note', `지난·중지 수강을 포함한 전체 수강 이력 ${total}건은 아래 '수강 이력 전체'에서 모두 볼 수 있습니다.`));
    enrollments.replaceChildren(...nodes);
  }

  function renderSources(data) {
    const src = data.sources || {};
    const text = (value) => (value === 'not_connected' || !value ? STUDENT_360_COPY.noSource : String(value));
    const dl = el('dl', 'student-360-facts');
    pair(dl, '성적', text(src.scores));
    pair(dl, '수납', text(src.payments));
    sources.replaceChildren(el('h4', '', '성적·수납 (읽기 전용)'), dl);
  }

  function renderCounts(data) {
    const counts = data.counts || {};
    for (const { key } of STUDENT_360_SECTIONS) {
      const n = counts[key];
      parts[key].count.textContent = n === null || n === undefined ? '(계정 미연결)' : `(${n}건)`;
    }
  }

  function renderSummary(data) {
    renderCurrent(data);
    renderEnrollments(data);
    renderSources(data);
    renderCounts(data);
  }

  async function loadSummary({ refreshing = false } = {}) {
    const generation = state.generation;
    state.summaryRequest += 1;
    const request = state.summaryRequest;
    const stale = () => generation !== state.generation || request !== state.summaryRequest;
    const id = state.studentId;
    status.textContent = refreshing ? STUDENT_360_COPY.refreshing : STUDENT_360_COPY.loading;
    retry.hidden = true;
    let data;
    try {
      data = await repository.summary(id);
    } catch (error) {
      if (stale()) return false;
      if (isStudent360BackendMissing(error)) {
        state.summary = null;
        current.replaceChildren();
        enrollments.replaceChildren();
        sources.replaceChildren();
        sectionsRoot.hidden = true;
        refreshButton.hidden = true;
        status.textContent = STUDENT_360_COPY.missing;
        return false;
      }
      if (refreshing && state.summary) {
        status.textContent = `새로고침하지 못해 마지막으로 불러온 정보를 표시합니다: ${reason(error)}`;
      } else {
        status.textContent = `통합 상세를 불러오지 못했습니다: ${reason(error)}`;
      }
      retry.hidden = false;
      return false;
    }
    if (stale()) return false;
    state.summary = data || {};
    renderSummary(state.summary);
    status.textContent = '';
    sectionsRoot.hidden = false;
    refreshButton.hidden = false;
    return true;
  }

  function renderSectionState(key) {
    const s = state.sections[key];
    const p = parts[key];
    if (!s.available) { p.state.textContent = STUDENT_360_COPY.unlinked; return; }
    p.state.textContent = s.items.length ? `${s.items.length} / ${s.total ?? s.items.length}건 표시` : STUDENT_360_COPY.empty;
  }

  function itemNode(key, item) {
    const view = describeHistoryItem(key, item);
    const li = el('li', 'student-360-item');
    if (item?.id) li.dataset.id = String(item.id);
    const title = el('p', 'student-360-item-title', view.title);
    for (const badge of view.badges) title.append(' ', el('span', badge === DRY_RUN_BADGE ? 'student-360-badge is-dry-run' : 'student-360-badge', badge));
    li.append(title);
    for (const line of view.meta) li.append(el('p', 'student-360-item-meta', line));
    return li;
  }

  async function loadSection(key, { more = false } = {}) {
    const s = state.sections[key];
    const p = parts[key];
    if (!state.studentId || s.loading || (more && !s.hasMore)) return;
    const generation = state.generation;
    s.loading = true;
    p.more.disabled = true;
    if (!more) p.state.textContent = STUDENT_360_COPY.sectionLoading;
    let page;
    try {
      page = await repository.history(state.studentId, key, more ? s.cursor : null, pageSize);
    } catch (error) {
      if (generation !== state.generation || state.sections[key] !== s) return;
      s.loading = false;
      p.more.disabled = false;
      if (more) {
        p.error.textContent = `추가 기록을 불러오지 못했습니다: ${reason(error)}`;
      } else {
        p.error.textContent = `기록을 불러오지 못했습니다: ${reason(error)}`;
        p.state.textContent = '';
        p.more.textContent = '다시 불러오기';
        p.more.hidden = false;
      }
      return;
    }
    if (generation !== state.generation || state.sections[key] !== s) return;
    s.loading = false;
    p.more.disabled = false;
    p.error.textContent = '';
    p.more.textContent = '더 보기';
    if (page?.available === false) {
      s.loaded = true;
      s.available = false;
      s.items = [];
      p.list.replaceChildren();
      p.more.hidden = true;
      renderSectionState(key);
      return;
    }
    const items = Array.isArray(page?.items) ? page.items : [];
    const nodes = items.map((item) => itemNode(key, item));
    if (more) { s.items = [...s.items, ...items]; p.list.append(...nodes); } else { s.items = items; p.list.replaceChildren(...nodes); }
    s.loaded = true;
    s.total = page?.total ?? s.items.length;
    s.cursor = page?.next_cursor ?? null;
    s.hasMore = page?.has_more === true && Boolean(s.cursor);
    p.more.hidden = !s.hasMore;
    renderSectionState(key);
  }

  for (const { key } of STUDENT_360_SECTIONS) {
    const p = parts[key];
    p.details.addEventListener('toggle', () => {
      const s = state.sections[key];
      if (p.details.open && !s.loaded && !s.loading) loadSection(key);
    });
    p.more.addEventListener('click', () => {
      const s = state.sections[key];
      loadSection(key, { more: s.loaded });
    });
  }

  function refresh() {
    if (!state.studentId) return Promise.resolve(false);
    // Summary first; then reload the first page of every open section, discarding older pages.
    const summary = loadSummary({ refreshing: Boolean(state.summary) });
    for (const { key } of STUDENT_360_SECTIONS) {
      const wasOpen = parts[key].details.open;
      resetSection(key);
      if (wasOpen) { parts[key].details.open = true; loadSection(key); }
    }
    return summary;
  }
  retry.addEventListener('click', () => { refresh(); });
  refreshButton.addEventListener('click', () => { refresh(); });

  function show(student, { mode = 'persistent' } = {}) {
    reset();
    root.hidden = false;
    if (mode !== 'persistent') { status.textContent = STUDENT_360_COPY.fixture; return Promise.resolve(false); }
    if (!isStudentUuid(student?.id)) { status.textContent = STUDENT_360_COPY.invalid; return Promise.resolve(false); }
    state.studentId = student.id;
    return loadSummary();
  }
  function clear() { reset(); root.hidden = false; }
  function hide() { reset(); root.hidden = true; }

  reset();
  return { state, show, clear, hide, refresh };
}
