// Admin "수업 개입 대기열" for the two-week session pilot (default OFF).
// Reads/writes only through admin RPCs; remote text is rendered with textContent only.
// Recording an intervention never confirms plan items or approves new progress: the learning-plan
// student-submit → teacher-confirm → owner next-progress approval flow stays separate.
import { kstTimeText } from '../kiosk/rules.js';
import { createRefreshCoordinator, mutationErrorCopy, REFRESH_FAILED_COPY } from './operations-dashboard.js';
import {
  PRIORITY_COPY, STATE_COPY, ADMIN_REDO_OPTIONS, BLOCKED_OPTIONS, buildInterventionArgs, cautionLabel, focusLabel, goalLabel,
  homeworkLabel, isSessionPilotBackendMissing, kstLessonDate, metricsRows, planResponseLabel, recommendedAction, sortQueue,
  studentRedoLabel,
} from './session-pilot.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const optionLabel = (options, value) => options.find(([v]) => v === value)?.[1] || '';

export function bindSessionPilotAdmin(document, { client, isCurrent = () => true, newRequestId = () => globalThis.crypto.randomUUID(), now = () => new Date() }) {
  const byId = (id) => document.getElementById(id);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const state = { setting: null, items: [], selected: null, pending: null, busy: false, destroyed: false };
  const active = () => !state.destroyed && isCurrent();
  const setResult = (text) => { byId('sessionPilotAdminResult').textContent = text; };

  async function call(fn, args) {
    const response = await client.rpc(fn, args);
    if (response?.error) throw response.error;
    return response?.data;
  }

  async function load() {
    const today = now();
    const [setting, queue] = await Promise.all([call('admin_session_pilot_setting'), call('admin_session_pilot_queue', { p_lesson_date: kstLessonDate(today) })]);
    let metrics = null;
    try {
      metrics = await call('admin_session_pilot_metrics', { p_from: kstLessonDate(new Date(today.getTime() - 13 * DAY_MS)), p_to: kstLessonDate(today) });
    } catch {
      metrics = null;
    }
    return { setting, queue, metrics };
  }

  const coordinator = createRefreshCoordinator((data) => {
    if (!active()) return;
    state.setting = data.setting;
    state.items = sortQueue(data.queue?.items);
    byId('sessionPilotAdminNotice').hidden = true;
    byId('sessionPilotAdminError').textContent = '';
    render(data.metrics);
  });

  async function refresh() {
    try {
      return await coordinator.refresh(load);
    } catch (error) {
      if (!active()) return false;
      if (isSessionPilotBackendMissing(error)) {
        byId('sessionPilotAdminNotice').hidden = false;
        byId('sessionPilotEnabled').disabled = true;
        byId('sessionPilotQueue').replaceChildren();
        byId('sessionPilotAdminError').textContent = '';
        return false;
      }
      byId('sessionPilotAdminError').textContent = '수업 개입 대기열을 불러오지 못했습니다.';
      return false;
    }
  }

  // After a committed write: false only when this post-commit refresh was the latest one and failed.
  // Superseded by a newer refresh (which then owns the screen and its own error) is not a failure.
  async function refreshedAfterCommit() {
    try {
      await coordinator.refreshOutcome(load); // 'applied' or 'superseded' — both mean nothing failed for this caller
      return true;
    } catch {
      return false;
    }
  }

  function detailLines(item) {
    const lines = [
      `먼저: ${focusLabel(item.first_focus)}`,
      `주의: ${cautionLabel(item.caution)}`,
      item.plan_response ? `계획 응답: ${planResponseLabel(item.plan_response)} (rev ${item.plan_revision})` : '계획 응답: 발행된 계획 없음',
    ];
    if (item.problem_refs) lines.push(`문제 번호: ${item.problem_refs}`);
    if (item.checked_in_at) lines.push(`체크인: ${kstTimeText(item.checked_in_at)}`);
    const iv = item.intervention;
    if (iv) {
      lines.push(`최근 기록: ${iv.actual_progress || '진행 메모 없음'} · ${optionLabel(BLOCKED_OPTIONS, iv.blocked_type)}${iv.blocked_note ? `(${iv.blocked_note})` : ''} · ${optionLabel(ADMIN_REDO_OPTIONS, iv.redo_result)}`);
      if (iv.next_first_action) lines.push(`다음 첫 행동: ${iv.next_first_action}`);
      if (iv.confirmed_homework) lines.push(`확정 숙제: ${iv.confirmed_homework}`);
    }
    const co = item.checkout;
    if (co) lines.push(`체크아웃: 목표 ${goalLabel(co.goal_status)} · 재풀이 ${studentRedoLabel(co.redo_result)}${co.next_problem_refs ? ` · 다음 ${co.next_problem_refs}` : ''}`);
    return lines;
  }

  function card(item) {
    const li = el('li', 'card session-pilot-card session-pilot-' + item.priority);
    li.dataset.checkinId = item.checkin_id;
    li.dataset.studentName = item.student_name;
    const head = el('div', 'session-pilot-head');
    head.append(
      el('span', 'session-pilot-priority', PRIORITY_COPY[item.priority] || PRIORITY_COPY.can_start),
      el('span', 'session-pilot-state', STATE_COPY[item.state] || ''),
      el('strong', 'session-pilot-name', item.student_name),
    );
    if (item.grade) head.append(el('small', 'meta', item.grade));
    const current = el('p', 'session-pilot-current', `숙제 ${homeworkLabel(item.homework_status)} · 첫 할 일: ${item.first_task || '발행된 계획 없음'}`);
    const action = el('p', 'session-pilot-action', '권장: ' + recommendedAction(item));
    const record = el('button', 'secondary small session-pilot-record', '개입 기록');
    record.type = 'button';
    record.setAttribute('aria-controls', 'sessionPilotInterventionForm');
    record.addEventListener('click', () => openForm(item));
    const details = el('details', 'session-pilot-details');
    const list = el('ul');
    list.append(...detailLines(item).map((line) => el('li', '', line)));
    details.append(el('summary', '', '세부'), list);
    li.append(head, current, action, record, details);
    return li;
  }

  function render(metrics) {
    const toggle = byId('sessionPilotEnabled');
    toggle.disabled = false;
    toggle.checked = state.setting?.enabled === true;
    byId('sessionPilotQueue').replaceChildren(...state.items.map(card));
    byId('sessionPilotQueueEmpty').hidden = state.items.length > 0;
    const dl = byId('sessionPilotMetrics');
    if (metrics) {
      dl.replaceChildren(...metricsRows(metrics).flatMap(([term, value]) => [el('dt', '', term), el('dd', '', value)]));
    } else {
      dl.replaceChildren(el('dt', '', '지표'), el('dd', '', '불러오지 못했습니다.'));
    }
    if (state.selected && !state.items.some((i) => i.checkin_id === state.selected.checkin_id)) {
      closeForm();
      setResult('선택한 학생이 대기열에서 사라져 선택을 해제했습니다.');
    }
  }

  function resetFormFields() {
    for (const id of ['sessionPilotActualProgress', 'sessionPilotBlockedNote', 'sessionPilotNextFirstAction', 'sessionPilotConfirmedHomework']) byId(id).value = '';
    for (const input of document.querySelectorAll('input[name=sessionPilotBlocked]')) input.checked = input.value === 'none';
    for (const input of document.querySelectorAll('input[name=sessionPilotRedo]')) input.checked = input.value === 'not_checked';
  }

  function openForm(item) {
    if (!active()) return;
    if (state.selected?.checkin_id !== item.checkin_id) resetFormFields();
    state.selected = { checkin_id: item.checkin_id, student_name: item.student_name };
    // A write that may have committed keeps its request id until a success, so retries are idempotent.
    if (state.pending?.checkinId !== item.checkin_id) state.pending = { checkinId: item.checkin_id, requestId: newRequestId() };
    byId('sessionPilotInterventionTitle').textContent = `${item.student_name} · 개입 기록`;
    byId('sessionPilotInterventionForm').hidden = false;
    byId('sessionPilotInterventionTitle').focus();
  }

  // Focus that sat in the (now hidden) form, or fell back to <body>, returns to the originating
  // "개입 기록" button for that check-in if it is still in the queue, else to the visible refresh button.
  function focusLost() {
    const activeEl = document.activeElement;
    return !activeEl || activeEl === document.body || !activeEl.isConnected || byId('sessionPilotInterventionForm').contains(activeEl);
  }
  function restoreFocus(checkinId) {
    if (!active() || !focusLost()) return;
    const card = [...byId('sessionPilotQueue').children].find((li) => li.dataset.checkinId === checkinId);
    (card?.querySelector('.session-pilot-record') || byId('sessionPilotRefresh')).focus();
  }

  function closeForm() {
    state.selected = null;
    byId('sessionPilotInterventionForm').hidden = true;
    byId('sessionPilotInterventionTitle').textContent = '';
  }

  async function submitIntervention() {
    if (state.busy || !active() || !state.selected) return;
    const target = state.selected.checkin_id;
    const requestId = state.pending?.checkinId === target ? state.pending.requestId : newRequestId();
    state.pending = { checkinId: target, requestId };
    const checked = (name) => document.querySelector(`input[name=${name}]:checked`)?.value;
    const built = buildInterventionArgs({
      actualProgress: byId('sessionPilotActualProgress').value,
      blockedType: checked('sessionPilotBlocked'),
      blockedNote: byId('sessionPilotBlockedNote').value,
      redoResult: checked('sessionPilotRedo'),
      nextFirstAction: byId('sessionPilotNextFirstAction').value,
      confirmedHomework: byId('sessionPilotConfirmedHomework').value,
    }, { requestId, checkinId: target });
    if (!built.ok) { setResult('입력 길이나 선택을 확인해 주세요.'); return; }
    state.busy = true;
    byId('sessionPilotInterventionSubmit').disabled = true;
    setResult('');
    try {
      await call('admin_record_session_intervention', built.args);
    } catch (error) {
      state.busy = false;
      byId('sessionPilotInterventionSubmit').disabled = false;
      if (active()) setResult(mutationErrorCopy(error));
      return;
    }
    state.busy = false;
    byId('sessionPilotInterventionSubmit').disabled = false;
    if (state.pending?.requestId === requestId) state.pending = null;
    if (!active()) return;
    if (state.selected?.checkin_id === target) closeForm();
    const refreshed = await refreshedAfterCommit();
    if (!active()) return;
    setResult(refreshed ? '개입 기록을 저장했습니다.' : REFRESH_FAILED_COPY);
    restoreFocus(target);
  }

  async function toggle() {
    const input = byId('sessionPilotEnabled');
    if (state.busy || !active() || !state.setting) { input.checked = state.setting?.enabled === true; return; }
    const wanted = input.checked;
    const expected = state.setting.revision;
    state.busy = true;
    input.disabled = true;
    setResult('');
    try {
      await call('admin_set_session_pilot_enabled', { p_enabled: wanted, p_expected_revision: expected });
    } catch (error) {
      state.busy = false;
      input.disabled = false;
      input.checked = state.setting.enabled === true;
      if (active()) setResult(mutationErrorCopy(error));
      return;
    }
    state.busy = false;
    input.disabled = false;
    if (!active()) return;
    if (active()) setResult(await refreshedAfterCommit() ? (wanted ? '수업 체크 시범 운영을 켰습니다.' : '수업 체크 시범 운영을 껐습니다.') : REFRESH_FAILED_COPY);
  }

  const onSubmit = (event) => { event.preventDefault(); submitIntervention(); };
  const onCancel = () => {
    const origin = state.selected?.checkin_id;
    closeForm();
    restoreFocus(origin);
  };
  const onRefresh = () => { setResult(''); refresh(); };
  byId('sessionPilotInterventionForm').addEventListener('submit', onSubmit);
  byId('sessionPilotInterventionCancel').addEventListener('click', onCancel);
  byId('sessionPilotEnabled').addEventListener('change', toggle);
  byId('sessionPilotRefresh').addEventListener('click', onRefresh);

  function destroy() {
    state.destroyed = true;
    byId('sessionPilotInterventionForm').removeEventListener('submit', onSubmit);
    byId('sessionPilotInterventionCancel').removeEventListener('click', onCancel);
    byId('sessionPilotEnabled').removeEventListener('change', toggle);
    byId('sessionPilotRefresh').removeEventListener('click', onRefresh);
    closeForm();
    byId('sessionPilotQueue').replaceChildren();
    byId('sessionPilotMetrics').replaceChildren();
    setResult('');
  }

  return { refresh, destroy };
}
