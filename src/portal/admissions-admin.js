// Admin 입학관리: counts/list/detail/state actions/1st-2nd schedule choices/final enrollment
// confirmation. Reads and writes only through admin_* admission RPCs; remote text is rendered
// with textContent only. Tile counts cover every eligible inquiry; the list is filtered and paged
// on the server (BOARD_PAGE rows per request, '더 보기' appends the next page). A filter change or
// any mutation resets the list to the first page.
// Every mutation refreshes the board and the open detail; conversion also refreshes the student
// registry through onCommitted. A post-commit refresh failure still says the change completed.
import { createRefreshCoordinator, REFRESH_FAILED_COPY } from './operations-dashboard.js';
import {
  STATE_LABELS, admissionErrorCopy, boardView, calendarDateText, canConvert, firstClass, firstGuardianNotice, isAdmissionsBackendMissing, isoToKstInput,
  kstDateTimeText, kstInputToIso, nextActions, scheduleLabel, validateChoices,
} from './admissions.js';
import { requestIdFor } from '../request-id.js';
import { canonicalPlanner, slotLabel } from './consultation-schedule.js';

const BOARD_PAGE = 50;

const STUDENT_STATUS = { active: '재원', paused: '휴원', returning: '복학예정', withdrawn: '퇴원' };
const ACTOR_KIND = { admin: '관리자', service: '홈페이지 접수', system: '시스템' };
const SOURCE = { web_form: '홈페이지 상담 신청', manual: '직접 등록' };

function defaultToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function bindAdmissionsAdmin(document, {
  client, isCurrent = () => true, onCommitted = async () => {}, onOpenStudent = () => {},
  copyText = (text) => globalThis.navigator.clipboard.writeText(text), newRequestId = () => globalThis.crypto.randomUUID(), today = defaultToday,
}) {
  const byId = (id) => document.getElementById(id);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const state = {
    board: null, items: [], filter: '', listGeneration: 0, loadingMore: false,
    selectedId: null, detail: null, renderedKey: '', busy: false, missing: false, pendingCreate: null, pendingRegister: null, reviewedIndividual: null, nextSteps: null, destroyed: false,
  };
  const active = () => !state.destroyed && isCurrent();
  const setResult = (text) => { byId('admissionsResult').textContent = text; };

  async function call(fn, args) {
    const response = await client.rpc(fn, args);
    if (response?.error) throw response.error;
    return response?.data;
  }

  const loadDetail = (id) => call('admin_admission_detail', { p_inquiry_id: id });
  const loadBoardPage = (filter, offset) => call('admin_admissions_board', { p_state: filter || null, p_offset: offset, p_limit: BOARD_PAGE });
  // Always the first page of the current filter: filter changes and mutations reset pagination.
  async function loadAll() {
    const id = state.selectedId;
    const filter = state.filter;
    const [board, detail] = await Promise.all([loadBoardPage(filter, 0), id ? loadDetail(id) : null]);
    return { board, detail, id, filter };
  }

  const boardCoordinator = createRefreshCoordinator((data) => {
    if (!active() || data.filter !== state.filter) return;
    state.listGeneration += 1;
    state.board = data.board;
    state.items = Array.isArray(data.board?.items) ? [...data.board.items] : [];
    if (data.id && data.id === state.selectedId) state.detail = data.detail;
    showAvailable();
    renderBoard();
    renderDetail();
  });
  const detailCoordinator = createRefreshCoordinator((data) => {
    if (!active() || data.id !== state.selectedId) return;
    state.detail = data.detail;
    renderDetail();
  });

  function showAvailable() {
    state.missing = false;
    byId('admissionsBackendNotice').hidden = true;
    byId('admissionsError').textContent = '';
    byId('admissionsNewSubmit').disabled = state.busy;
  }

  function showLoadError(error) {
    if (isAdmissionsBackendMissing(error)) {
      state.missing = true;
      byId('admissionsBackendNotice').hidden = false;
      byId('admissionsError').textContent = '';
      byId('admissionsNewSubmit').disabled = true;
      byId('admissionsCounts').replaceChildren();
      byId('admissionsList').replaceChildren();
      byId('admissionsDetail').hidden = true;
      return;
    }
    byId('admissionsBackendNotice').hidden = true;
    const message = typeof error?.message === 'string' && error.message ? `: ${error.message}` : '';
    byId('admissionsError').textContent = `입학관리 정보를 불러오지 못했습니다${message}`;
  }

  async function refresh() {
    try {
      return await boardCoordinator.refresh(loadAll);
    } catch (error) {
      if (active()) showLoadError(error);
      return false;
    }
  }

  async function openInquiry(id) {
    if (!active()) return;
    state.selectedId = id;
    setResult('');
    try {
      await detailCoordinator.refresh(async () => ({ id, detail: await loadDetail(id) }));
      byId('admissionsDetailTitle').focus();
    } catch (error) {
      if (active()) showLoadError(error);
    }
  }

  async function loadMore() {
    if (!active() || state.loadingMore || !state.board?.has_more) return;
    const generation = state.listGeneration;
    const filter = state.filter;
    state.loadingMore = true;
    byId('admissionsMore').disabled = true;
    try {
      const page = await loadBoardPage(filter, state.items.length);
      // A filter change, refresh or mutation since the request started makes this page stale.
      if (!active() || generation !== state.listGeneration || filter !== state.filter) return;
      const seen = new Set(state.items.map((i) => i.id));
      state.items.push(...(Array.isArray(page?.items) ? page.items : []).filter((i) => !seen.has(i.id)));
      state.board = page;
      renderBoard();
    } catch (error) {
      if (active() && generation === state.listGeneration) showLoadError(error);
    } finally {
      state.loadingMore = false;
      if (active()) byId('admissionsMore').disabled = false;
    }
  }

  function selectFilter(filter) {
    if (!active()) return;
    state.filter = filter;
    state.listGeneration += 1;
    state.items = [];
    renderBoard();
    refresh();
  }

  // ── board ────────────────────────────────────────────────────────────────
  function renderBoard() {
    const view = boardView(state.board);
    byId('admissionsCounts').replaceChildren(...view.tiles.map((tile) => {
      const button = el('button', 'admissions-count');
      button.type = 'button';
      button.dataset.state = tile.state;
      button.setAttribute('aria-pressed', String(tile.state === state.filter));
      button.append(el('span', '', tile.label), el('strong', '', String(tile.count)));
      button.addEventListener('click', () => selectFilter(tile.state));
      return button;
    }));
    const current = state.board?.state ?? null;
    const listed = (current || '') === state.filter ? state.items : [];
    byId('admissionsList').replaceChildren(...listed.map(card));
    byId('admissionsEmpty').hidden = listed.length > 0;
    const more = listed.length > 0 && view.hasMore;
    byId('admissionsMore').hidden = !more;
    const info = byId('admissionsPageInfo');
    info.hidden = !more;
    info.textContent = more ? `${view.total}건 중 ${listed.length}건 표시` : '';
  }

  function card(item) {
    const li = el('li', 'admissions-card admissions-card-' + item.state);
    li.dataset.inquiryId = item.id;
    if (item.id === state.selectedId) li.setAttribute('aria-current', 'true');
    const button = el('button', 'admissions-open');
    button.type = 'button';
    const head = el('span', 'admissions-card-head');
    head.append(el('strong', '', item.student_name), el('span', 'admissions-state', STATE_LABELS[item.state] || item.state));
    const meta = [item.grade, item.phone_last4 ? `···${item.phone_last4}` : '', item.consult_at ? `상담 ${kstDateTimeText(item.consult_at)}` : '']
      .filter(Boolean).join(' · ');
    button.append(head, el('span', 'meta', meta));
    if (item.first_choice) button.append(el('span', 'admissions-choice', `1순위 ${scheduleLabel(item.first_choice)}`));
    if (item.second_choice) button.append(el('span', 'admissions-choice', `2순위 ${scheduleLabel(item.second_choice)}`));
    button.addEventListener('click', () => openInquiry(item.id));
    li.append(button);
    return li;
  }

  // ── detail ───────────────────────────────────────────────────────────────
  function info(rows) {
    return rows.filter(([, value]) => value).flatMap(([term, value]) => [el('dt', '', term), el('dd', '', value)]);
  }

  function scheduleSelect(select, options, choice, selected) {
    const entries = [el('option', '', '선택 안 함')];
    entries[0].value = '';
    const seen = new Set();
    for (const opt of options) {
      const node = el('option', '', scheduleLabel(opt));
      node.value = opt.schedule_id;
      seen.add(opt.schedule_id);
      entries.push(node);
    }
    // A saved choice whose slot is no longer offered stays visible (and marked) instead of vanishing.
    if (choice && !seen.has(choice.schedule_id)) {
      const node = el('option', '', scheduleLabel(choice));
      node.value = choice.schedule_id;
      entries.push(node);
    }
    select.replaceChildren(...entries);
    select.value = selected || '';
  }

  function renderDetail() {
    const panel = byId('admissionsDetail');
    const detail = state.detail;
    if (!detail || !state.selectedId) { panel.hidden = true; return; }
    const inquiry = detail.inquiry;
    const key = `${inquiry.id}:${inquiry.revision}`;
    const fresh = key !== state.renderedKey;
    state.renderedKey = key;
    panel.hidden = false;
    for (const li of byId('admissionsList').children) {
      if (li.dataset.inquiryId === inquiry.id) li.setAttribute('aria-current', 'true');
      else li.removeAttribute('aria-current');
    }
    byId('admissionsDetailTitle').textContent = `${inquiry.student_name} · ${STATE_LABELS[inquiry.state] || inquiry.state}`;
    const intake = inquiry.intake || {};
    const list = (value) => (Array.isArray(value) ? value.join(', ') : '');
    byId('admissionsDetailInfo').replaceChildren(...info([
      ['학년', inquiry.grade],
      ['보호자', inquiry.guardian_name],
      ['연락처', inquiry.guardian_phone],
      ['접수 경로', SOURCE[inquiry.source] || inquiry.source],
      ['상담 일시', kstDateTimeText(inquiry.consult_at)],
      ['기존 학습', intake.learningType],
      ['어려움', list(intake.difficulties)],
      ['학습 습관', intake.studyHabit],
      ['학습 목표', intake.learningGoal],
      ['추가 문의', intake.message],
      ['연락 가능 시간', list(intake.contactTimes)],
      ['메모', inquiry.note],
      ['등록 결과', inquiry.state === 'enrolled' ? `등록 완료 · ${kstDateTimeText(inquiry.converted_at)}` : ''],
    ]));

    const actions = nextActions(inquiry.state);
    byId('admissionsStateActions').replaceChildren(...actions.map((action) => {
      const button = el('button', action.to === 'closed' ? 'secondary' : '', action.label);
      button.type = 'button';
      button.dataset.to = action.to;
      button.disabled = state.busy;
      button.addEventListener('click', () => transition(action));
      return button;
    }));
    const consult = byId('admissionsConsultAt');
    consult.closest('label').hidden = !actions.some((a) => a.needsConsultAt);
    if (fresh) consult.value = isoToKstInput(inquiry.consult_at);

    const editable = inquiry.state !== 'enrolled' && inquiry.state !== 'closed';
    const choiceBy = (priority) => (detail.choices || []).find((c) => c.priority === priority) || null;
    if (fresh) {
      scheduleSelect(byId('admissionsChoice1'), detail.options || [], choiceBy(1), inquiry.first_choice_schedule_id);
      scheduleSelect(byId('admissionsChoice2'), detail.options || [], choiceBy(2), inquiry.second_choice_schedule_id);
    }
    for (const id of ['admissionsChoice1', 'admissionsChoice2', 'admissionsChoicesSubmit']) byId(id).disabled = !editable || (id === 'admissionsChoicesSubmit' && state.busy);

    const convertable = canConvert(inquiry.state);
    byId('admissionsConvert').hidden = !convertable;
    if (fresh) {
      const link = byId('admissionsLinkStudent');
      const none = el('option', '', '새 학생으로 등록');
      none.value = '';
      link.replaceChildren(none, ...(detail.phone_matches || []).map((m) => {
        const node = el('option', '', `기존 학생 연결: ${m.name} (${[m.grade, STUDENT_STATUS[m.status] || m.status].filter(Boolean).join(' · ')})`);
        node.value = m.student_id;
        return node;
      }));
      link.value = ''; // never pre-select a phone match
      byId('admissionsEnrolledOn').value = today();
      byId('admissionsConvertSummary').hidden = true;
      for (const radio of document.querySelectorAll('input[name=admissionsConvertPriority]')) radio.checked = radio.value === '1';
    }

    const nextSteps = state.nextSteps && state.nextSteps.inquiryId === inquiry.id ? state.nextSteps : null;
    byId('admissionsNextSteps').hidden = !nextSteps;
    if (fresh) byId('admissionsNextCopyResult').textContent = '';
    const individual = ['consult_scheduled', 'consulted', 'decision_pending'].includes(inquiry.state);
    byId('admissionsIndividual').hidden = !individual;
    if (fresh) {
      byId('admissionsIndividualOn').value = today();
      byId('admissionsIndividualSummary').hidden = true;
      state.reviewedIndividual = null;
      const matches = detail.phone_matches || [];
      byId('admissionsIndividualDuplicate').checked = false;
      byId('admissionsIndividualDuplicateLabel').hidden = matches.length === 0;
      byId('admissionsIndividualDuplicateText').textContent = matches.length
        ? `같은 연락처의 기존 학생이 있습니다(${matches.map((m) => m.name).join(', ')}). 새 학생으로 등록하는 것이 맞습니다.` : '';
    }

    byId('admissionsHistory').replaceChildren(...(detail.history || []).map((h) => {
      const change = h.from_state && h.from_state !== h.to_state
        ? `${STATE_LABELS[h.from_state] || h.from_state} → ${STATE_LABELS[h.to_state] || h.to_state}`
        : (h.action === 'INSERT' ? `${STATE_LABELS[h.to_state] || h.to_state}` : '정보 변경');
      return el('li', '', [kstDateTimeText(h.occurred_at), change, h.actor_name || ACTOR_KIND[h.actor_kind] || ''].filter(Boolean).join(' · '));
    }));
  }

  // ── mutations ────────────────────────────────────────────────────────────
  const BUSY_IDS = ['admissionsNewSubmit', 'admissionsChoicesSubmit', 'admissionsConvertReview', 'admissionsConvertConfirm', 'admissionsIndividualReview', 'admissionsIndividualConfirm'];
  function setBusy(busy) {
    state.busy = busy;
    for (const id of BUSY_IDS) byId(id).disabled = busy || (id === 'admissionsNewSubmit' && state.missing);
    for (const button of byId('admissionsStateActions').querySelectorAll('button')) button.disabled = busy;
  }

  // false only when this caller's post-commit refresh (or the dependent-surface refresh) failed.
  async function refreshedAfterCommit(dependent) {
    let ok = true;
    try { await boardCoordinator.refreshOutcome(loadAll); } catch { ok = false; }
    if (dependent) {
      try { await dependent(); } catch { ok = false; }
    }
    return ok;
  }

  async function mutate(run, successCopy, dependent) {
    if (state.busy || !active()) return false;
    setBusy(true);
    setResult('');
    let data;
    try {
      data = await run();
    } catch (error) {
      setBusy(false);
      if (active()) setResult(admissionErrorCopy(error));
      return false;
    }
    setBusy(false);
    if (!active()) return true;
    const refreshed = await refreshedAfterCommit(dependent);
    if (active()) setResult(refreshed ? (typeof successCopy === 'function' ? successCopy(data) : successCopy) : REFRESH_FAILED_COPY);
    return true;
  }

  function transition(action) {
    const inquiry = state.detail?.inquiry;
    if (!inquiry) return;
    let consultAt = null;
    if (action.needsConsultAt) {
      consultAt = kstInputToIso(byId('admissionsConsultAt').value);
      if (!consultAt) { setResult('상담 일시를 입력해 주세요.'); return; }
    }
    mutate(() => call('admin_transition_admission', {
      p_inquiry_id: inquiry.id, p_expected_revision: inquiry.revision, p_to_state: action.to, p_consult_at: consultAt, p_note: null,
    }), `${STATE_LABELS[action.to]}(으)로 변경했습니다.`);
  }

  function saveChoices(event) {
    event.preventDefault();
    const inquiry = state.detail?.inquiry;
    if (!inquiry) return;
    const known = [...(state.detail.options || []), ...(state.detail.choices || [])];
    const checked = validateChoices(byId('admissionsChoice1').value, byId('admissionsChoice2').value, known);
    if (!checked.ok) { setResult(checked.message); return; }
    mutate(() => call('admin_set_admission_choices', {
      p_inquiry_id: inquiry.id, p_expected_revision: inquiry.revision, p_first_schedule_id: checked.first, p_second_schedule_id: checked.second,
    }), '희망 시간표를 저장했습니다.');
  }

  function conversionInput() {
    const detail = state.detail;
    const priority = Number(document.querySelector('input[name=admissionsConvertPriority]:checked')?.value || 1);
    const choice = (detail?.choices || []).find((c) => c.priority === priority) || null;
    const link = byId('admissionsLinkStudent');
    const existing = link.value || null;
    const linkLabel = link.selectedOptions?.[0]?.textContent || '새 학생으로 등록';
    return { detail, priority, choice, existing, linkLabel, enrolledOn: byId('admissionsEnrolledOn').value };
  }

  function reviewConversion() {
    const input = conversionInput();
    if (!input.detail) return;
    if (!input.choice) { setResult('선택한 순위의 시간표가 없습니다.'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.enrolledOn)) { setResult('등록일을 입력해 주세요.'); return; }
    // The first class is the first meeting of the whole class group on/after the enrollment date.
    const first = firstClass(input.enrolledOn, input.choice.group_slots);
    if (!first) {
      byId('admissionsConvertSummary').hidden = true;
      setResult(admissionErrorCopy({ message: 'no class on or after enrollment date' }));
      return;
    }
    const inquiry = input.detail.inquiry;
    byId('admissionsConvertSummaryList').replaceChildren(...[
      `학생: ${inquiry.student_name}${inquiry.grade ? ` (${inquiry.grade})` : ''}`,
      `보호자: ${[inquiry.guardian_name, inquiry.guardian_phone].filter(Boolean).join(' · ')}`,
      `학생 연결: ${input.linkLabel}`,
      `${input.priority}순위 ${scheduleLabel(input.choice)}`,
      `등록 범위: ${input.choice.class_group_name} 반 전체 시간표(반의 모든 수업 요일·시간)`,
      `등록일: ${input.enrolledOn}`,
      `첫 수업: ${first.text}`,
      '입학 문자는 발송하지 않습니다(dry-run).',
    ].map((line) => el('li', '', line)));
    byId('admissionsConvertSummary').hidden = false;
    setResult('');
    byId('admissionsConvertConfirm').focus();
  }

  function confirmConversion() {
    const input = conversionInput();
    if (!input.detail || !input.choice || byId('admissionsConvertSummary').hidden) return;
    const inquiry = input.detail.inquiry;
    mutate(() => call('admin_convert_admission', {
      p_inquiry_id: inquiry.id, p_expected_revision: inquiry.revision, p_priority: input.priority,
      p_existing_student_id: input.existing, p_enrolled_on: input.enrolledOn,
    }), (data) => {
      if (data?.result === 'already_converted') return '이미 등록 전환된 상담입니다. 기존 등록을 유지했습니다.';
      const firstText = calendarDateText(data?.first_class_on);
      return firstText
        ? `등록 전환을 완료했습니다. 첫 수업은 ${firstText}입니다. 학생 관리 명단에 반영했습니다.`
        : '등록 전환을 완료했습니다. 학생 관리 명단에 반영했습니다.';
    }, onCommitted);
  }

  // What the admin reviewed: confirm sends exactly this inquiry revision, learning-time revision and date.
  const individualMatches = () => (state.detail?.phone_matches || []);

  // The learning-time candidate is the one saved in 학습시간 배정; the server re-checks its revision on registration.
  async function reviewIndividual() {
    const detail = state.detail;
    if (!detail || state.busy || !active()) return;
    const on = byId('admissionsIndividualOn').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) { setResult('등록일을 입력해 주세요.'); return; }
    state.reviewedIndividual = null;
    byId('admissionsIndividualSummary').hidden = true;
    setBusy(true);
    let planner;
    try { planner = canonicalPlanner(await call('admin_schedule_planner')); } catch (error) { setBusy(false); if (active()) setResult(admissionErrorCopy(error)); return; }
    setBusy(false);
    if (!active()) return;
    const inquiry = detail.inquiry;
    if (state.detail?.inquiry.id !== inquiry.id || state.detail.inquiry.revision !== inquiry.revision) {
      setResult('상담 정보가 바뀌었습니다. 내용을 다시 확인해 주세요.');
      return;
    }
    const assignment = planner ? planner.assignmentFor(inquiry.id) : null;
    if (!planner) { setResult('학습시간 배정 정보를 확인하지 못했습니다. 새로고침해 주세요.'); return; }
    if (!assignment || !['consulting', 'trial', 'confirmed'].includes(assignment.status)) {
      byId('admissionsIndividualSummary').hidden = true;
      setResult(admissionErrorCopy({ message: 'learning time assignment required' }));
      return;
    }
    byId('admissionsIndividualSummaryList').replaceChildren(...[
      `학생: ${inquiry.student_name}${inquiry.grade ? ` (${inquiry.grade})` : ''}`,
      `보호자: ${[inquiry.guardian_name, inquiry.guardian_phone].filter(Boolean).join(' · ')}`,
      `관리 방식: ${assignment.mode === 'intensive' ? '집중 · 평일 2일 + 토요일' : '기본 · 평일 3일'}`,
      ...assignment.slots.map((slot) => `정기 시간: ${slotLabel(slot)}`),
      `등록일(정기 시간표 시작): ${on}`,
      '상담 후보 자리는 정기 시간표로 바뀌며, 입학 문자는 발송하지 않습니다.',
    ].map((line) => el('li', '', line)));
    state.reviewedIndividual = {
      inquiryId: inquiry.id, revision: inquiry.revision, assignmentRevision: assignment.revision, on,
      name: inquiry.student_name, timeLines: assignment.slots.map((slot) => slotLabel(slot)),
    };
    byId('admissionsIndividualSummary').hidden = false;
    setResult('');
    byId('admissionsIndividualConfirm').focus();
  }

  function confirmIndividual() {
    const reviewed = state.reviewedIndividual;
    const detail = state.detail;
    if (!detail || !reviewed || byId('admissionsIndividualSummary').hidden || reviewed.inquiryId !== detail.inquiry.id) return;
    const matches = individualMatches();
    if (matches.length && !byId('admissionsIndividualDuplicate').checked) {
      setResult('같은 연락처의 기존 학생이 있습니다. 새 학생으로 등록하는 것이 맞는지 확인란에 체크해 주세요.');
      return;
    }
    const payload = {
      p_inquiry_id: reviewed.inquiryId, p_expected_revision: reviewed.revision,
      p_expected_assignment_revision: reviewed.assignmentRevision, p_confirm_new_student: matches.length > 0, p_registered_on: reviewed.on,
    };
    // An uncertain registration keeps its request id for an identical retry only.
    const pending = requestIdFor(state.pendingRegister, payload, newRequestId);
    state.pendingRegister = pending;
    mutate(async () => {
      try {
        const data = await call('admin_register_inquiry_individual', { p_request_id: pending.id, ...payload });
        if (state.pendingRegister === pending) state.pendingRegister = null;
        state.nextSteps = { inquiryId: reviewed.inquiryId, name: reviewed.name, timeLines: reviewed.timeLines, startOn: reviewed.on };
        return data;
      } catch (error) {
        if (/state changed|not ready|assignment required|assignment changed|possible duplicate|invalid registration date/.test(error?.message || '') && state.pendingRegister === pending) state.pendingRegister = null;
        throw error;
      }
    }, (data) => (data?.result === 'already_registered'
      ? '이미 개인수업으로 등록된 상담입니다. 기존 등록을 유지했습니다.'
      : '개인수업으로 등록했습니다. 학생 관리 명단에 반영했고, 상담 후보 자리는 정기 시간표로 바뀌었습니다.'), onCommitted);
  }

  function openRegisteredStudent() {
    if (state.nextSteps) onOpenStudent(state.nextSteps.name);
  }

  async function copyFirstNotice() {
    const steps = state.nextSteps;
    if (!steps) return;
    const out = byId('admissionsNextCopyResult');
    try {
      await copyText(firstGuardianNotice(steps));
      out.textContent = '학부모 첫 안내 문구를 복사했습니다. 직접 붙여넣어 보내 주세요.';
    } catch {
      out.textContent = '복사하지 못했습니다. 브라우저 권한을 확인해 주세요.';
    }
  }

  function cancelIndividual() {
    byId('admissionsIndividualSummary').hidden = true;
    byId('admissionsIndividualReview').focus();
  }

  function cancelConversion() {
    byId('admissionsConvertSummary').hidden = true;
    byId('admissionsConvertReview').focus();
  }

  async function createInquiry(event) {
    event.preventDefault();
    const value = (id) => byId(id).value.trim();
    if (!value('admissionsNewName') || !value('admissionsNewPhone')) { setResult('학생 이름과 보호자 연락처를 입력해 주세요.'); return; }
    const payload = {
      p_student_name: value('admissionsNewName'),
      p_grade: value('admissionsNewGrade'),
      p_guardian_name: value('admissionsNewGuardian'),
      p_guardian_phone: value('admissionsNewPhone'),
      p_note: value('admissionsNewNote'),
    };
    // A create that may have committed keeps its request id for an identical retry only; edited
    // values get a new id so the server never sees one id with two payloads.
    const pending = requestIdFor(state.pendingCreate, payload, newRequestId);
    state.pendingCreate = pending;
    const done = await mutate(async () => {
      try {
        return await call('admin_create_admission_inquiry', { p_request_id: pending.id, ...payload });
      } catch (error) {
        // The id is bound to other content on the server: never send it again.
        if (/admission request conflict/.test(error?.message || '') && state.pendingCreate === pending) state.pendingCreate = null;
        throw error;
      }
    }, '상담 접수를 등록했습니다.');
    if (done && state.pendingCreate === pending) {
      state.pendingCreate = null;
      byId('admissionsNewForm').reset();
    }
  }

  const onRefresh = () => { setResult(''); refresh(); };
  const listeners = [
    ['admissionsRefresh', 'click', onRefresh],
    ['admissionsMore', 'click', loadMore],
    ['admissionsChoicesForm', 'submit', saveChoices],
    ['admissionsConvertReview', 'click', reviewConversion],
    ['admissionsConvertConfirm', 'click', confirmConversion],
    ['admissionsConvertCancel', 'click', cancelConversion],
    ['admissionsIndividualReview', 'click', reviewIndividual],
    ['admissionsIndividualConfirm', 'click', confirmIndividual],
    ['admissionsIndividualCancel', 'click', cancelIndividual],
    ['admissionsNextOpenStudent', 'click', openRegisteredStudent],
    ['admissionsNextCopy', 'click', copyFirstNotice],
    ['admissionsNewForm', 'submit', createInquiry],
  ];
  for (const [id, type, fn] of listeners) byId(id).addEventListener(type, fn);
  const onPriority = () => { byId('admissionsConvertSummary').hidden = true; };
  const onLink = () => { byId('admissionsConvertSummary').hidden = true; };
  for (const radio of document.querySelectorAll('input[name=admissionsConvertPriority]')) radio.addEventListener('change', onPriority);
  byId('admissionsLinkStudent').addEventListener('change', onLink);
  byId('admissionsEnrolledOn').addEventListener('change', onLink);
  const onIndividualDate = () => { byId('admissionsIndividualSummary').hidden = true; state.reviewedIndividual = null; };
  byId('admissionsIndividualOn').addEventListener('change', onIndividualDate);

  function destroy() {
    state.destroyed = true;
    for (const [id, type, fn] of listeners) byId(id).removeEventListener(type, fn);
    for (const radio of document.querySelectorAll('input[name=admissionsConvertPriority]')) radio.removeEventListener('change', onPriority);
    byId('admissionsLinkStudent').removeEventListener('change', onLink);
    byId('admissionsEnrolledOn').removeEventListener('change', onLink);
    byId('admissionsIndividualOn').removeEventListener('change', onIndividualDate);
  }

  return { refresh, destroy };
}
