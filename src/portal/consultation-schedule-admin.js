import { kstDateValue } from './individual-recurring-schedule.js';
import {
  STUDENT_PREFIX, studentScheduleMatchesIntent,
  WEEKDAY_LABELS, assignmentMatchesIntent, canonicalPlanner, draftComplete, draftProgress, intervalMinRemaining, isStartAllowed, reconcileDraftForMode,
  scheduleErrorCopy, slotLabel, slotPayload, slotRange, toggleDraftSlot, validSaveEnvelope, weeklyTableModel,
} from './consultation-schedule.js';

const STATUS_COUNTED = new Set(['consulting', 'trial', 'confirmed']);
const MODE_COPY = { basic: '기본 · 평일 3일 × 120분', intensive: '집중 · 평일 2일 × 120분 + 토 180분' };
const MODE_SHORT = { basic: '기본', intensive: '집중' };
// Definite server rejections: nothing was written, so the latest server truth is reloaded and shown.
const DEFINITE_REJECTION = /schedule capacity exceeded|schedule assignment changed|individual schedule changed|overlaps existing student session/;
const NO_STUDENT_COPY = '학생 이름을 먼저 선택하세요.';
const STUDENT_APPLY_COPY = '재원생은 오늘부터 이 시간표로 바뀝니다. 이전 시간표의 앞으로 예정된 수업은 취소되고 새 시간표로 다시 만들어집니다.';
const READY_COPY = '시간을 모두 골랐습니다. 저장 전 확인을 마치고 저장하세요.';
const RESPONSE_COPY = '학습시간 배정 서버 응답 형식이 올바르지 않습니다.';
const UNKNOWN_SEATS = '확인 불가';
const SAVED_COPY = '학습시간 배정을 저장했습니다. 서버 정원과 과정 구성을 다시 확인했습니다.';
const RECONCILED_COPY = '학습시간 배정을 저장했습니다. 저장 응답은 확인하지 못했지만 서버 시간표에서 같은 내용이 저장된 것을 확인했습니다.';
// A save the canonical planner cannot prove (null/malformed/contradictory envelope, or a reload that
// shows something else) may or may not have committed: never claimed as saved, never as failed.
const UNCONFIRMED_COPY = '저장 결과 확인 필요: 서버 시간표에서 제출한 내용이 저장된 것을 확인하지 못했습니다. 작성 중인 내용은 그대로 두었습니다. 저장됐는지 확인하고, 필요하면 같은 내용 그대로 다시 저장하세요.';
// The selector also lists first-consultation (consult_scheduled) inquiries so the consultation page can
// be opened for them; this post-consultation decision record is saved only after the consultation.
const PRE_CONSULT_COPY = '상담 예약 학생은 이 정원 판단 기록을 아직 저장할 수 없습니다. 위의 상담용 시간표 열기에서 상담 후보로 고르세요.';
const RELOADED_COPY = '저장된 일정을 다시 표시했습니다.';
const RELOAD_FAILED_COPY = '최신 시간표를 다시 불러오지 못했습니다. 새로고침해 주세요.';
const UNCONFIRMED_RELOAD_FAILED_COPY = '저장 결과 확인 필요: 저장 결과를 확인할 수 없고 최신 시간표도 다시 불러오지 못했습니다. 새로고침한 뒤 저장됐는지 확인해 주세요.';

// The operator picks only a student and start times. The draft belongs to exactly one inquiry
// (draft.owner); switching students replaces it with that student's server assignment (or empty),
// so unsaved changes never move to another student and are never saved automatically.
export function bindConsultationScheduleAdmin(document, {
  client, isCurrent = () => true, newRequestId = () => globalThis.crypto.randomUUID(),
}) {
  const byId = (id) => document.getElementById(id);
  const state = {
    data: null, generation: 0, destroyed: false,
    // Screen lifecycle epoch, distinct from load generation and student selection. Every screen
    // entry/refresh and explicit exit bumps it; a save captured under an older epoch may still finish
    // on the server but never again reloads, writes result/error/focus or unlocks this screen.
    lifecycle: 0,
    // Uncertain (indeterminate) saves by student: inquiry id → { signature, id }. Kept across student
    // switches so the same student + same canonical payload retries with the same request id.
    pending: new Map(),
    // The save intent in flight ({ inquiry }); that student's whole editor is locked until it settles
    // or the screen lifecycle moves on.
    saving: null,
    selection: 0, draft: null, dragId: '',
  };
  const active = () => !state.destroyed && isCurrent();
  const locked = () => state.saving !== null && state.saving.inquiry === state.draft?.owner;
  const busy = () => state.saving !== null;
  const el = (tag, text, className = '') => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  async function call(name, args) {
    const response = await client.rpc(name, args);
    if (response?.error) throw response.error;
    return response?.data;
  }
  // state.data is only ever a canonicalPlanner() value: identities are unique, so lookups never pick
  // the first of several contradictory rows.
  const inquiries = () => state.data?.inquiries ?? [];
  const inquiryFor = (id) => inquiries().find((row) => row.id === id) || null;
  const preConsultation = (id) => inquiryFor(id)?.state === 'consult_scheduled';
  const assignmentFor = (id) => state.data?.assignmentFor(id) ?? null;
  const capacity = () => state.data?.capacity ?? 6;
  const isStudentKey = (id) => typeof id === 'string' && id.startsWith(STUDENT_PREFIX);
  const studentRow = (id) => (isStudentKey(id) ? state.data?.studentFor(id) ?? null : null);
  // The person a draft belongs to: a consultation inquiry or a registered student (key 'student:<uuid>').
  const personFor = (id) => {
    const student = studentRow(id);
    if (student) return { name: student.name, grade: student.grade };
    const inquiry = inquiryFor(id);
    return inquiry ? { name: inquiry.student_name, grade: inquiry.grade } : null;
  };
  const studentName = () => personFor(state.draft?.owner)?.name || '';
  // The edited student's own canonical slots that the server counts in occupancy (same rule as
  // private.schedule_occupancy_sources: counted status, inquiry not yet converted). Never the draft.
  const ownCountedSlots = () => {
    const owner = state.draft?.owner;
    const current = owner ? assignmentFor(owner) : null;
    if (!current || !STATUS_COUNTED.has(current.status) || inquiryFor(owner)?.converted_student_id) return [];
    return Array.isArray(current.slots) ? current.slots : [];
  };
  const shortSlot = (slot) => `${WEEKDAY_LABELS[slot.weekday]} ${slot.start_time}`;

  function draftFromServer(id) {
    const current = assignmentFor(id);
    return {
      owner: id,
      // CAS base: the revision this draft was built from, not whatever a later reload carried.
      revision: Number.isInteger(current?.revision) ? current.revision : 0,
      mode: current?.mode === 'intensive' ? 'intensive' : 'basic',
      slots: (Array.isArray(current?.slots) ? current.slots : [])
        .map((slot) => ({ weekday: Number(slot.weekday), start_time: String(slot.start_time) })),
      notice: '',
    };
  }
  function fillConfirmFields(id) {
    const current = assignmentFor(id);
    const student = isStudentKey(id);
    for (const node of document.querySelectorAll('[data-inquiry-only]')) node.hidden = student;
    const note = document.getElementById('scheduleStudentNote');
    if (note) { note.hidden = !student; note.textContent = student ? STUDENT_APPLY_COPY : ''; }
    byId('scheduleCourse').value = current?.course_title || '';
    byId('scheduleUnit').value = current?.unit_title || '';
    byId('scheduleStatus').value = current?.status || 'consulting';
    // Review is an explicit acknowledgement for this save, never a sticky preference.
    byId('scheduleMixReviewed').checked = false;
  }

  function renderChips() {
    // A converted inquiry is already a registered student and is listed once, under 재원생.
    const rows = inquiries().filter((row) => !row.converted_student_id);
    const students = state.data?.students ?? [];
    const makeChip = (key, name, meta) => {
      const chip = el('button', undefined, 'schedule-chip');
      chip.type = 'button';
      chip.dataset.inquiryId = key;
      chip.setAttribute('draggable', 'true');
      chip.append(el('strong', name || '학생'));
      const text = meta.filter(Boolean).join(' · ');
      if (text) chip.append(el('small', text));
      return chip;
    };
    const chips = [
      ...rows.map((row) => makeChip(row.id, row.student_name, [row.grade, row.state === 'consult_scheduled' ? '상담 예약' : '', assignmentFor(row.id) ? '배정됨' : ''])),
      ...students.map((row) => makeChip(`${STUDENT_PREFIX}${row.id}`, row.name, [row.grade, '재원생', row.schedule ? '시간표 있음' : '시간표 없음'])),
    ];
    byId('scheduleStudentChips').replaceChildren(...chips);
    byId('scheduleStudentsEmpty').hidden = chips.length > 0;
  }
  function syncChips() {
    for (const chip of byId('scheduleStudentChips').querySelectorAll('[data-inquiry-id]')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.inquiryId === state.draft?.owner));
    }
  }

  function renderTable() {
    const focused = document.activeElement?.closest?.('#scheduleWeeklyBody td');
    const focusKey = focused ? `${focused.dataset.weekday}@${focused.dataset.time}` : '';
    const occupancy = state.data?.occupancy;
    const model = weeklyTableModel(occupancy, []);
    const slots = state.draft?.slots || [];
    const own = ownCountedSlots();
    const name = studentName() || '학생 미선택';
    const rows = model.times.map((time) => {
      const tr = el('tr');
      const th = el('th', time); th.scope = 'row'; tr.append(th);
      for (let weekday = 1; weekday <= 6; weekday += 1) {
        const info = model.cell(weekday, time);
        const td = el('td'); td.dataset.weekday = String(weekday); td.dataset.time = time;
        if (!info.open) { td.className = 'schedule-closed'; td.textContent = '—'; tr.append(td); continue; }
        const day = WEEKDAY_LABELS[weekday];
        const button = el('button', undefined, 'schedule-start');
        button.type = 'button';
        const chosen = slots.find((slot) => slot.weekday === weekday);
        const range = chosen ? slotRange(weekday, chosen.start_time) : null;
        // Inside the selected interval: shown as the class range, but a legal start there remains a
        // move target (same weekday → toggleDraftSlot moves the start); only illegal starts are disabled.
        const continuation = range && range.start_time < time && time < range.end_time;
        const rangeCopy = continuation ? `현재 ${range.start_time} → ${range.end_time} 수업 구간 안` : '';
        button.title = info.remaining === null
          ? `정원 ${UNKNOWN_SEATS}`
          : `확정 ${info.confirmed} · 상담·체험 ${info.tentative} · 잔여 ${info.remaining}${info.mixText ? ` · ${info.mixText}` : ''}`;
        if (continuation) td.classList.add('schedule-continuation');
        if (!isStartAllowed(weekday, time)) {
          if (!continuation) td.classList.add('schedule-no-start');
          button.disabled = true;
          button.textContent = continuation ? '수업 중' : '시작 불가';
          button.setAttribute('aria-label', continuation
            ? `${day} ${time}, ${name} 수업 중 (${range.start_time} → ${range.end_time}), 이 시각 시작은 운영 종료 시각을 넘습니다`
            : `${day} ${time} 시작 불가, 운영 종료 시각을 넘습니다`);
        } else {
          const { end_time: end } = slotRange(weekday, time);
          const remaining = intervalMinRemaining(occupancy, weekday, time, capacity(), own);
          const selected = chosen?.start_time === time;
          // Unknown occupancy (missing/malformed server cells) never becomes an assumed free seat:
          // the start is disabled; an already-selected start stays pressable so it can be released.
          const unknown = remaining === null;
          button.setAttribute('aria-pressed', String(selected));
          button.textContent = selected ? `${time} → ${end}` : unknown ? UNKNOWN_SEATS : `잔여 ${remaining}`;
          if (unknown && !selected) button.disabled = true;
          if (selected) td.classList.add('schedule-selected-start');
          if (remaining === 0) td.classList.add('schedule-full');
          const seat = unknown ? `정원 ${UNKNOWN_SEATS}, 서버 정원 정보를 확인하지 못했습니다`
            : remaining === 0 ? '잔여 0, 정원 참 · 저장 시 서버가 확인' : `잔여 ${remaining}`;
          const state = selected ? '선택됨' : continuation ? `선택 안 됨 (${rangeCopy}, 누르면 이 시각으로 이동)` : '선택 안 됨';
          button.setAttribute('aria-label', `${day} ${time} 시작 → ${end} 종료, ${name}, ${state}, ${seat}`);
        }
        if (locked()) button.disabled = true;
        td.append(button);
        tr.append(td);
      }
      return tr;
    });
    byId('scheduleWeeklyBody').replaceChildren(...rows);
    if (focusKey) {
      const [weekday, time] = focusKey.split('@');
      const next = byId('scheduleWeeklyBody').querySelector(`td[data-weekday="${weekday}"][data-time="${time}"] button`);
      if (next && !next.disabled) next.focus();
    }
  }

  function renderDraftPanel() {
    const draft = state.draft;
    byId('scheduleConfirm').hidden = !draft;
    for (const radio of document.querySelectorAll('input[name=scheduleMode]')) radio.checked = radio.value === (draft?.mode || 'basic');
    const status = byId('scheduleDraftStatus');
    if (!draft) {
      status.textContent = NO_STUDENT_COPY;
      byId('scheduleSelectedSummary').replaceChildren();
      byId('scheduleConfirmStudent').textContent = '';
      byId('scheduleConfirmMode').textContent = '';
    } else {
      const progress = draftProgress(draft.mode, draft.slots);
      status.textContent = preConsultation(draft.owner) ? [draft.notice, PRE_CONSULT_COPY].filter(Boolean).join(' ')
        : [draft.notice, progress].filter(Boolean).join(' ') || READY_COPY;
      const person = personFor(draft.owner);
      byId('scheduleConfirmStudent').textContent = [person?.name, person?.grade, isStudentKey(draft.owner) ? '재원생' : ''].filter(Boolean).join(' · ');
      byId('scheduleConfirmMode').textContent = MODE_COPY[draft.mode];
      byId('scheduleSelectedSummary').replaceChildren(...draft.slots.map((slot) => el('li', slotLabel(slot))));
    }
    syncSave();
  }
  function syncSave() {
    const draft = state.draft;
    byId('scheduleSave').disabled = busy() || !draft || !draftComplete(draft.mode, draft.slots) || preConsultation(draft.owner);
    const lock = locked();
    for (const control of [...document.querySelectorAll('input[name=scheduleMode]'),
      byId('scheduleCourse'), byId('scheduleUnit'), byId('scheduleStatus'), byId('scheduleMixReviewed')]) {
      if (control) control.disabled = lock;
    }
    byId('scheduleAssignmentForm').setAttribute('aria-busy', String(lock));
  }
  // 상담용 시간표 entry for the explicitly selected inquiry of a validated planner only. The UUID
  // travels in the fragment (never sent to a server; the page erases it at once); no name or contact.
  function syncConsultationLink() {
    const link = byId('scheduleConsultationLink');
    if (!link) return;
    const owner = state.draft?.owner && inquiryFor(state.draft.owner) ? state.draft.owner : '';
    link.hidden = !owner;
    if (owner) link.setAttribute('href', `../consultation-schedule/#inquiry=${owner}`);
    else link.removeAttribute('href');
  }
  function render() {
    syncChips();
    renderTable();
    renderDraftPanel();
    syncConsultationLink();
  }

  function selectStudent(id) {
    if (!personFor(id)) return false;
    if (state.draft?.owner === id) return true;
    state.selection += 1;
    state.draft = draftFromServer(id);
    fillConfirmFields(id);
    byId('scheduleResult').textContent = '';
    render();
    return true;
  }

  function applyStart(weekday, time) {
    if (!state.draft) {
      byId('scheduleDraftStatus').textContent = NO_STUDENT_COPY;
      return;
    }
    if (locked()) return;
    const result = toggleDraftSlot(state.draft.mode, state.draft.slots, weekday, time);
    state.draft.notice = result.error;
    if (!result.error) state.draft.slots = result.slots;
    render();
  }

  function publish(data, resetOwner) {
    // Identity-complete planner with the complete unique canonical grid, or nothing at all: a
    // malformed/ambiguous response never replaces the last validated planner.
    const planner = canonicalPlanner(data);
    if (!planner) throw new Error(RESPONSE_COPY);
    state.data = planner;
    if (state.draft && !personFor(state.draft.owner)) {
      state.selection += 1;
      state.draft = null;
    } else if (state.draft && state.draft.owner === resetOwner) {
      state.draft = draftFromServer(resetOwner);
      fillConfirmFields(resetOwner);
    }
    renderChips();
    render();
    byId('scheduleError').textContent = '';
  }

  // resetOwner: the student whose draft should be replaced by the newly loaded server truth.
  // Any other student's in-progress draft is left untouched.
  async function load(resetOwner) {
    const generation = ++state.generation;
    try {
      const data = await call('admin_schedule_planner');
      if (!active() || generation !== state.generation) return false;
      publish(data, resetOwner);
      return true;
    } catch (error) {
      if (active() && generation === state.generation) byId('scheduleError').textContent = scheduleErrorCopy(error);
      return false;
    }
  }
  // Retire every save intent of the previous screen lifecycle and release its editor lock. The
  // uncertain request-id map is kept, so an unchanged payload still retries with the same id.
  function invalidate() {
    state.lifecycle += 1;
    state.generation += 1;
    state.saving = null;
  }
  // Screen entry / explicit refresh: a new lifecycle, then the latest server truth for the draft owner.
  const refresh = () => {
    invalidate();
    return load(state.draft?.owner ?? null);
  };

  function captureDraft() {
    const draft = state.draft;
    return {
      inquiry: draft.owner,
      expected: draft.revision,
      course: byId('scheduleCourse').value.trim(), unit: byId('scheduleUnit').value.trim(), mode: draft.mode,
      status: byId('scheduleStatus').value, reviewed: byId('scheduleMixReviewed').checked,
      slots: slotPayload(draft.mode, draft.slots),
    };
  }

  async function onSave(event) {
    event.preventDefault();
    if (busy() || !active() || !state.draft) return;
    if (preConsultation(state.draft.owner)) { byId('scheduleResult').textContent = PRE_CONSULT_COPY; return; }
    byId('scheduleResult').textContent = '';
    let value;
    try {
      value = captureDraft();
      value.student = isStudentKey(value.inquiry);
      if (!value.student) {
        if (!value.course || !value.unit) throw new Error('과정과 단원을 입력해 주세요.');
        if (STATUS_COUNTED.has(value.status) && !value.reviewed) throw new Error('현재 과정 구성을 확인하고 과정 구성 확인란에 체크해 주세요.');
      }
    } catch (error) { byId('scheduleResult').textContent = scheduleErrorCopy(error); return; }
    // Same student + same canonical payload (an uncertain retry) reuses the request id, even after
    // switching students in between; any change to the payload mints a new one.
    const signature = JSON.stringify(value);
    let pending = state.pending.get(value.inquiry);
    if (!pending || pending.signature !== signature) {
      pending = { signature, id: newRequestId() };
      state.pending.set(value.inquiry, pending);
    }
    const settle = () => { if (state.pending.get(value.inquiry) === pending) state.pending.delete(value.inquiry); };
    const selection = state.selection;
    const lifecycle = state.lifecycle;
    const intent = { inquiry: value.inquiry };
    // The screen lifecycle that started this save is still the one on screen.
    const owns = () => active() && state.lifecycle === lifecycle;
    const sameIntent = () => owns() && state.selection === selection && state.draft?.owner === value.inquiry;
    state.saving = intent;
    render();
    try {
      const response = value.student
        ? await call('admin_save_individual_recurring_schedule', {
          p_request_id: pending.id, p_student_id: value.inquiry.slice(STUDENT_PREFIX.length), p_expected_revision: value.expected,
          p_mode: value.mode, p_effective_from: kstDateValue(), p_effective_to: null, p_slots: value.slots,
        })
        : await call('admin_save_schedule_assignment', {
          p_request_id: pending.id, p_inquiry_id: value.inquiry, p_expected_revision: value.expected,
          p_course_title: value.course, p_unit_title: value.unit, p_mode: value.mode, p_status: value.status,
          p_mix_reviewed: value.reviewed, p_slots: value.slots,
        });
      // A valid envelope must echo exactly this intent; either way, success is only shown once the
      // canonical planner still proves it. Reload without resetting any draft until that is proven.
      const envelopeOk = value.student ? response?.result === 'saved' : validSaveEnvelope(response, value, capacity());
      const proves = (assignment) => (value.student ? studentScheduleMatchesIntent(assignment, value) : assignmentMatchesIntent(assignment, value));
      if (!owns()) return;
      const reloaded = await load(null);
      if (!owns()) return;
      if (!reloaded || !proves(assignmentFor(value.inquiry))) {
        // Indeterminate: keep the request id for a same-payload retry and leave every draft as is.
        if (sameIntent()) byId('scheduleResult').textContent = reloaded ? UNCONFIRMED_COPY : UNCONFIRMED_RELOAD_FAILED_COPY;
        return;
      }
      settle();
      // This student's editor was locked for the whole save, so its draft is the submitted one (or a
      // server copy); replace it with the proven server truth as the next CAS base.
      if (state.draft?.owner === value.inquiry) {
        state.draft = draftFromServer(value.inquiry);
        fillConfirmFields(value.inquiry);
        render();
      }
      if (sameIntent()) byId('scheduleResult').textContent = envelopeOk ? SAVED_COPY : RECONCILED_COPY;
    } catch (error) {
      const message = String(error?.message || '');
      const definite = DEFINITE_REJECTION.test(message);
      if (definite || /schedule request conflict/.test(message)) settle();
      if (definite && owns()) {
        // Show the latest server truth (the saved schedule is preserved), never the rejected draft.
        const reloaded = await load(value.inquiry);
        if (sameIntent()) {
          byId('scheduleResult').textContent = `${scheduleErrorCopy(error)} ${reloaded ? RELOADED_COPY : RELOAD_FAILED_COPY}`;
        }
      } else if (sameIntent()) byId('scheduleResult').textContent = scheduleErrorCopy(error);
    } finally {
      // Only the intent that still holds the lock releases it; a retired intent writes nothing.
      if (state.saving === intent) {
        state.saving = null;
        if (!state.destroyed) render();
      }
    }
  }

  const chipFrom = (event) => event.target?.closest?.('[data-inquiry-id]');
  const startFrom = (event) => {
    const button = event.target?.closest?.('#scheduleWeeklyBody td > button');
    return button && !button.disabled ? button : null;
  };
  const coordinates = (button) => {
    const td = button.closest('td');
    return [Number(td.dataset.weekday), td.dataset.time];
  };
  const onChipClick = (event) => { const chip = chipFrom(event); if (chip) selectStudent(chip.dataset.inquiryId); };
  const onDragStart = (event) => {
    const chip = chipFrom(event);
    if (!chip) return;
    state.dragId = chip.dataset.inquiryId;
    if (event.dataTransfer) {
      event.dataTransfer.setData('text/plain', chip.dataset.inquiryId);
      event.dataTransfer.effectAllowed = 'copyMove';
    }
  };
  const onDragEnd = () => { state.dragId = ''; };
  const onTableClick = (event) => {
    const button = startFrom(event);
    if (button) applyStart(...coordinates(button));
  };
  const onDragOver = (event) => {
    if (!state.dragId || !startFrom(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  };
  const onDrop = (event) => {
    const button = startFrom(event);
    const id = event.dataTransfer?.getData?.('text/plain') || state.dragId;
    if (!button || !id) return;
    event.preventDefault();
    state.dragId = '';
    const [weekday, time] = coordinates(button);
    if (selectStudent(id)) applyStart(weekday, time);
  };
  const onModeChange = (event) => {
    const mode = event.target?.value;
    if (!state.draft || locked() || !MODE_COPY[mode] || mode === state.draft.mode) { renderDraftPanel(); return; }
    const { slots, released } = reconcileDraftForMode(mode, state.draft.slots);
    state.draft.mode = mode;
    state.draft.slots = slots;
    state.draft.notice = released.length
      ? `${MODE_SHORT[mode]} 과정에 맞지 않는 ${released.map(shortSlot).join(', ')} 시간을 해제했습니다.`
      : '';
    render();
  };
  const onRefresh = () => { byId('scheduleResult').textContent = ''; refresh(); };

  const chips = byId('scheduleStudentChips');
  const body = byId('scheduleWeeklyBody');
  const modeControls = [...document.querySelectorAll('input[name=scheduleMode]')];
  const listeners = [
    [chips, 'click', onChipClick], [chips, 'dragstart', onDragStart], [chips, 'dragend', onDragEnd],
    [body, 'click', onTableClick], [body, 'dragover', onDragOver], [body, 'drop', onDrop],
    [byId('scheduleAssignmentForm'), 'submit', onSave], [byId('scheduleRefresh'), 'click', onRefresh],
    ...modeControls.map((control) => [control, 'change', onModeChange]),
  ];
  for (const [node, type, handler] of listeners) node.addEventListener(type, handler);
  render();
  return {
    refresh,
    invalidate,
    destroy() {
      state.destroyed = true; invalidate();
      for (const [node, type, handler] of listeners) node.removeEventListener(type, handler);
    },
  };
}
