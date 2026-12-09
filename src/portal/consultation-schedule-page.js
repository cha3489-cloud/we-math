// 상담용 시간표 controller. The page opens only for the inquiry the operator explicitly picked
// (#inquiry=<uuid>, removed from the URL at once and never stored anywhere). Everything the page knows
// lives in memory for one consultation entry ("epoch"); a new entry, an emptied fragment, pagehide or a
// bfcache restore wipes it, and every in-flight response captured under an older epoch is dropped.
import {
  WEEKDAY_LABELS, draftComplete, draftProgress, isStartAllowed, reconcileDraftForMode, slotDuration, slotLabel, slotPayload,
  toggleDraftSlot,
} from './consultation-schedule.js';
import {
  AVAILABILITY_LABELS, canonicalConsultationView, candidateMatchesIntent, readConsultationFragment, startAvailability,
  validCandidateSaveEnvelope,
} from './consultation-schedule-view.js';

const TIMES = [];
for (let minute = 11 * 60; minute < 22 * 60; minute += 30) TIMES.push(`${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`);
const WEEKDAYS = [1, 2, 3, 4, 5, 6];
const toMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
// Definite server answers: nothing was written. KEEP leaves the draft; RESET shows the server truth.
const DEFINITE_KEEP = /schedule capacity exceeded|schedule capacity busy/;
const DEFINITE_RESET = /consultation candidate changed|candidate not editable|consultation target unavailable|consultation request conflict/;
const COPY = {
  saved: '상담 후보로 저장했습니다. 확정 일정이 아닙니다. 자리 현황을 다시 확인했습니다.',
  reconciled: '상담 후보로 저장된 것을 자리 현황에서 확인했습니다. 확정 일정이 아닙니다.',
  unconfirmed: '저장 결과 확인 필요: 저장됐는지 확인하지 못했습니다. 고른 시간은 그대로 두었습니다. 같은 내용으로 다시 저장하면 한 번만 반영됩니다.',
  unconfirmedReloadFailed: '저장 결과 확인 필요: 자리 현황도 다시 불러오지 못했습니다. 운영자 화면에서 상담 학생을 다시 열어 확인해 주세요.',
  reloadFailed: '자리 현황을 다시 불러오지 못했습니다. 운영자 화면에서 상담 학생을 다시 열어 주세요.',
  capacity: '그 시간은 방금 정원이 찼거나 다른 저장이 진행 중입니다. 다른 시간을 고르거나 잠시 후 다시 저장해 주세요.',
  changed: '다른 기기에서 먼저 바뀌었습니다. 최신 상담 후보를 다시 표시했습니다.',
  readOnly: '운영자가 정한 일정이라 상담 화면에서 바꿀 수 없습니다.',
  ready: '시간을 모두 골랐습니다. 상담 후보로 저장할 수 있습니다.',
};
function viewErrorCopy(error) {
  const message = String(error?.message || '');
  if (/admin required/.test(message) || error?.code === '42501') return '관리자 로그인이 필요합니다. 운영자 화면에서 로그인한 상담 기기에서 다시 여세요.';
  if (/consultation target unavailable/.test(message)) return '이 상담 학생은 열 수 없습니다. 운영자 화면에서 다시 선택해 주세요.';
  return '자리 현황을 불러오지 못해 화면을 닫았습니다. 운영자 화면에서 상담 학생을 다시 열어 주세요.';
}
const messageOf = (error) => String(error?.message || '');

export function bindConsultationSchedulePage(document, { client, window, newRequestId = () => globalThis.crypto.randomUUID() }) {
  const byId = (id) => document.getElementById(id);
  const fresh = () => ({ target: '', view: null, draft: null, saving: false, pending: new Map() });
  const state = { epoch: 0, ...fresh() };

  async function call(name, args) {
    const response = await client.rpc(name, args);
    if (response?.error) throw response.error;
    return response?.data;
  }
  const readOnly = () => Boolean(state.view?.candidate && !state.view.candidate.editable);
  const locked = () => state.saving || readOnly() || !state.view;
  function draftFromView(view) {
    const candidate = view?.candidate;
    return {
      expected: candidate ? candidate.revision : 0,
      mode: candidate ? candidate.mode : 'basic',
      slots: candidate ? candidate.slots.map(({ weekday, start_time: start }) => ({ weekday, start_time: start })) : [],
      notice: '',
    };
  }
  function clearMessages() { byId('consultError').textContent = ''; byId('consultResult').textContent = ''; }

  function renderTable() {
    const body = byId('consultBody');
    // The grid is rebuilt on every change; keep keyboard focus on the same weekday/time cell.
    const focused = document.activeElement;
    const focusKey = focused && body.contains(focused) && focused.dataset?.weekday ? [focused.dataset.weekday, focused.dataset.time] : null;
    if (!state.view || !state.draft) { body.replaceChildren(); return; }
    const rows = TIMES.map((time) => {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row'; th.textContent = time; tr.append(th);
      for (const weekday of WEEKDAYS) {
        const td = document.createElement('td');
        if (!isStartAllowed(weekday, time)) {
          td.textContent = '–';
          td.setAttribute('aria-hidden', 'true');
          tr.append(td);
          continue;
        }
        const selected = state.draft.slots.some((slot) => slot.weekday === weekday && slot.start_time === time);
        const level = startAvailability(state.view, weekday, time);
        const label = AVAILABILITY_LABELS[level];
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'consult-cell';
        button.dataset.weekday = String(weekday);
        button.dataset.time = time;
        button.dataset.availability = level;
        button.setAttribute('aria-pressed', String(selected));
        button.setAttribute('aria-label', `${WEEKDAY_LABELS[weekday]} ${time} 시작 ${label}${selected ? ' (선택됨)' : ''}`);
        button.textContent = label;
        button.disabled = locked() || (!selected && (level === 'full' || level === 'unknown'));
        const at = toMinutes(time);
        if (state.draft.slots.some((slot) => slot.weekday === weekday && at > toMinutes(slot.start_time)
          && at < toMinutes(slot.start_time) + slotDuration(weekday))) button.dataset.inClass = 'true';
        td.append(button);
        tr.append(td);
      }
      return tr;
    });
    body.replaceChildren(...rows);
    if (focusKey) {
      const again = body.querySelector(`button[data-weekday="${focusKey[0]}"][data-time="${focusKey[1]}"]`);
      if (again && !again.disabled) again.focus();
    }
  }
  function renderSummary() {
    const draft = state.draft;
    for (const radio of document.querySelectorAll('input[name=consultMode]')) {
      radio.checked = radio.value === (draft?.mode || 'basic');
      radio.disabled = locked();
    }
    if (!draft) {
      byId('consultDraftStatus').textContent = '';
      byId('consultSelected').replaceChildren();
    } else {
      byId('consultDraftStatus').textContent = readOnly() ? COPY.readOnly
        : [draft.notice, draftProgress(draft.mode, draft.slots)].filter(Boolean).join(' ') || COPY.ready;
      byId('consultSelected').replaceChildren(...draft.slots.map((slot) => {
        const li = document.createElement('li'); li.textContent = slotLabel(slot); return li;
      }));
    }
    byId('consultSave').disabled = locked() || !draft || !draftComplete(draft.mode, draft.slots);
    byId('consultSave').setAttribute('aria-busy', String(state.saving));
  }
  function render() {
    const open = Boolean(state.target);
    byId('consultNoTarget').hidden = open;
    byId('consultPlanner').hidden = !open || !state.view;
    byId('consultSummary').hidden = !open || !state.view;
    renderTable();
    renderSummary();
  }

  // Loads the server truth for the current target. false when the epoch moved on meanwhile.
  async function load(epoch, { resetDraft }) {
    const data = await call('consultation_schedule_view_v1', { p_inquiry_id: state.target });
    if (epoch !== state.epoch) return false;
    const view = canonicalConsultationView(data);
    if (!view) throw new Error('malformed consultation view');
    state.view = view;
    if (resetDraft || !state.draft || readOnly()) state.draft = draftFromView(view);
    return true;
  }

  // One consultation entry. Everything from the previous entry is discarded first, synchronously.
  async function enter(target) {
    state.epoch += 1;
    const epoch = state.epoch;
    Object.assign(state, fresh(), { target });
    clearMessages();
    render();
    if (!target) return;
    try {
      await load(epoch, { resetDraft: true });
    } catch (error) {
      if (epoch !== state.epoch) return;
      state.view = null;
      state.draft = null;
      byId('consultError').textContent = viewErrorCopy(error);
    }
    if (epoch === state.epoch) render();
  }
  // Reads and immediately erases the fragment (and any query) from the address bar and history entry.
  function takeFragment() {
    const { hash, pathname, origin, href } = window.location;
    const clean = new URL(pathname, origin).href;
    if (href !== clean) window.history.replaceState(null, '', pathname);
    if (!hash) return '';
    return readConsultationFragment(hash);
  }

  function applyStart(weekday, time) {
    if (locked() || !state.draft) return;
    const selected = state.draft.slots.some((slot) => slot.weekday === weekday && slot.start_time === time);
    const level = startAvailability(state.view, weekday, time);
    if (!selected && (level === 'full' || level === 'unknown')) return;
    const result = toggleDraftSlot(state.draft.mode, state.draft.slots, weekday, time);
    state.draft.notice = result.error;
    if (!result.error) state.draft.slots = result.slots;
    byId('consultResult').textContent = '';
    render();
  }
  function changeMode(mode) {
    if (locked() || !state.draft || state.draft.mode === mode || !['basic', 'intensive'].includes(mode)) { render(); return; }
    const { slots, released } = reconcileDraftForMode(mode, state.draft.slots);
    state.draft.mode = mode;
    state.draft.slots = slots;
    state.draft.notice = released.length ? `${released.map((slot) => `${WEEKDAY_LABELS[slot.weekday]} ${slot.start_time}`).join(', ')} 선택을 풀었습니다.` : '';
    render();
  }

  async function save() {
    if (locked() || !state.draft || !draftComplete(state.draft.mode, state.draft.slots)) return;
    const epoch = state.epoch;
    const intent = { expected: state.draft.expected, mode: state.draft.mode, slots: slotPayload(state.draft.mode, state.draft.slots) };
    // An uncertain save retried with the same payload reuses its request id (server replays it once);
    // any payload change mints a new id. Ids live only in this page's memory for this epoch.
    const signature = JSON.stringify([state.target, intent.expected, intent.mode, intent.slots]);
    const requestId = state.pending.get(signature) || newRequestId();
    state.pending.set(signature, requestId);
    state.saving = true;
    clearMessages();
    render();
    let response; let failure = null;
    try {
      response = await call('consultation_save_candidate_v1', {
        p_request_id: requestId, p_inquiry_id: state.target, p_expected_revision: intent.expected, p_mode: intent.mode, p_slots: intent.slots,
      });
    } catch (error) { failure = error; }
    if (epoch !== state.epoch) return;
    state.saving = false;
    const proven = !failure && validCandidateSaveEnvelope(response, intent);
    const keep = failure && DEFINITE_KEEP.test(messageOf(failure));
    const reset = failure && DEFINITE_RESET.test(messageOf(failure));
    if (keep || reset) state.pending.delete(signature);
    try {
      if (!(await load(epoch, { resetDraft: reset }))) return;
    } catch {
      if (epoch !== state.epoch) return;
      byId('consultError').textContent = keep || reset ? COPY.reloadFailed : COPY.unconfirmedReloadFailed;
      render();
      return;
    }
    const canonical = candidateMatchesIntent(state.view.candidate, intent);
    if (proven && canonical) {
      state.pending.delete(signature);
      state.draft = draftFromView(state.view);
      byId('consultResult').textContent = COPY.saved;
    } else if (proven) {
      // The mutation answer committed, but the canonical row has already changed or been released.
      // Never present the historical envelope as current success.
      state.pending.delete(signature);
      state.draft = draftFromView(state.view);
      byId('consultError').textContent = COPY.changed;
    } else if (keep) byId('consultError').textContent = COPY.capacity;
    else if (reset) byId('consultError').textContent = COPY.changed;
    else if (canonical) {
      // Indeterminate answer, but the server truth proves exactly this save.
      state.pending.delete(signature);
      state.draft = draftFromView(state.view);
      byId('consultResult').textContent = COPY.reconciled;
    } else byId('consultError').textContent = COPY.unconfirmed;
    render();
  }

  const cellFrom = (event) => event.target?.closest?.('button[data-weekday]');
  const onClick = (event) => {
    const button = cellFrom(event);
    if (button) applyStart(Number(button.dataset.weekday), button.dataset.time);
  };
  const onKeydown = (event) => {
    const button = cellFrom(event);
    const steps = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[event.key];
    if (!button || !steps) return;
    event.preventDefault();
    const index = TIMES.indexOf(button.dataset.time);
    for (let w = Number(button.dataset.weekday) + steps[0], t = index + steps[1]; w >= 1 && w <= 6 && t >= 0 && t < TIMES.length; w += steps[0], t += steps[1]) {
      const next = byId('consultBody').querySelector(`button[data-weekday="${w}"][data-time="${TIMES[t]}"]`);
      // Unavailable (full/unknown/locked) and non-start cells are skipped, never a dead end.
      if (next && !next.disabled) { next.focus(); return; }
    }
  };
  const onMode = (event) => { if (event.target?.name === 'consultMode') changeMode(event.target.value); };
  const onSave = () => { save(); };
  // Every hash change is a lifecycle boundary. An emptied hash is a synchronous exit: target, draft,
  // pending request ids and in-flight responses are all retired. (replaceState never fires hashchange.)
  const onHashChange = (event) => {
    let next = window.location.hash;
    try { if (event?.newURL) next = new URL(event.newURL).hash; } catch { next = ''; }
    if (!next) { enter(''); return; }
    // A notification for a fragment this page already consumed (stripped) is a duplicate.
    if (!window.location.hash) return;
    enter(takeFragment());
  };
  const onPageHide = () => {
    state.epoch += 1;
    Object.assign(state, fresh());
    clearMessages();
    render();
  };
  const onPageShow = (event) => { if (event.persisted) enter(''); };

  const listeners = [
    [byId('consultBody'), 'click', onClick], [byId('consultBody'), 'keydown', onKeydown],
    [byId('consultPlanner'), 'change', onMode], [byId('consultSave'), 'click', onSave],
    [window, 'hashchange', onHashChange], [window, 'pagehide', onPageHide], [window, 'pageshow', onPageShow],
  ];
  for (const [node, type, handler] of listeners) node.addEventListener(type, handler);
  enter(takeFragment());

  return {
    destroy() {
      state.epoch += 1;
      for (const [node, type, handler] of listeners) node.removeEventListener(type, handler);
    },
  };
}
