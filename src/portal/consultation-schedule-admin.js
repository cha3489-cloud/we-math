import { assignmentSlots, scheduleErrorCopy, weeklyTableModel } from './consultation-schedule.js';

const STATUS_COUNTED = new Set(['consulting', 'trial', 'confirmed']);

export function bindConsultationScheduleAdmin(document, {
  client, isCurrent = () => true, newRequestId = () => globalThis.crypto.randomUUID(),
}) {
  const byId = (id) => document.getElementById(id);
  const state = { data: null, selectedId: '', generation: 0, destroyed: false, pending: null, busy: false };
  const active = () => !state.destroyed && isCurrent();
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
  const assignment = () => (state.data?.assignments || []).find((row) => row.inquiry_id === state.selectedId) || null;

  function renderInquirySelect() {
    const select = byId('scheduleInquiry');
    const prompt = el('option', '상담 완료 학생 선택'); prompt.value = '';
    const options = (Array.isArray(state.data?.inquiries) ? state.data.inquiries : []).map((row) => {
      const option = el('option', `${row.student_name}${row.grade ? ` · ${row.grade}` : ''}`);
      option.value = row.id;
      return option;
    });
    select.replaceChildren(prompt, ...options);
    select.value = options.some((option) => option.value === state.selectedId) ? state.selectedId : '';
    if (!select.value) state.selectedId = '';
  }

  function renderTable(targetSlots = null) {
    const current = assignment();
    const model = weeklyTableModel(state.data?.occupancy, targetSlots ?? current?.slots ?? []);
    const rows = model.times.map((time) => {
      const tr = el('tr'); tr.append(el('th', time)); tr.firstChild.scope = 'row';
      for (let weekday = 1; weekday <= 6; weekday += 1) {
        const cell = model.cell(weekday, time);
        const td = el('td'); td.dataset.weekday = String(weekday); td.dataset.time = time;
        if (!cell.open) { td.className = 'schedule-closed'; td.textContent = '—'; }
        else {
          if (cell.current) td.classList.add('schedule-current-target');
          const counts = el('span', `확정 ${cell.confirmed} · 상담·체험 ${cell.tentative} · 잔여 ${cell.remaining}`, 'schedule-cell-counts');
          const mix = el('small', cell.mixText || '과정 없음', 'schedule-cell-mix');
          td.append(counts, mix);
        }
        tr.append(td);
      }
      return tr;
    });
    byId('scheduleWeeklyBody').replaceChildren(...rows);
  }

  function fillForm() {
    const form = byId('scheduleAssignmentForm');
    form.hidden = !state.selectedId;
    if (!state.selectedId) return;
    const current = assignment();
    byId('scheduleCourse').value = current?.course_title || '';
    byId('scheduleUnit').value = current?.unit_title || '';
    byId('scheduleMode').value = current?.mode || 'basic';
    byId('scheduleStatus').value = current?.status || 'consulting';
    // Review is an explicit acknowledgement for this save, never a sticky preference.
    byId('scheduleMixReviewed').checked = false;
    const defaults = [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }];
    const slots = current?.slots?.length === 3 ? current.slots : defaults;
    [...document.querySelectorAll('[data-slot-weekday]')].forEach((node, index) => { node.value = String(slots[index].weekday); });
    [...document.querySelectorAll('[data-slot-time]')].forEach((node, index) => { node.value = slots[index].start_time; });
  }

  function draftSlots() {
    if (!state.selectedId || byId('scheduleAssignmentForm').hidden) return [];
    const weekdays = [...document.querySelectorAll('[data-slot-weekday]')];
    const times = [...document.querySelectorAll('[data-slot-time]')];
    try {
      return assignmentSlots(byId('scheduleMode').value, weekdays.map((node, index) => ({
        weekday: Number(node.value), start_time: times[index].value,
      })));
    } catch { return []; }
  }

  function publish(data) {
    if (!data || !Array.isArray(data.inquiries) || !Array.isArray(data.assignments) || !Array.isArray(data.occupancy)) {
      throw new Error('학습시간 배정 서버 응답 형식이 올바르지 않습니다.');
    }
    state.data = data;
    renderInquirySelect(); fillForm(); renderTable(draftSlots());
    byId('scheduleError').textContent = '';
  }

  async function refresh() {
    const generation = ++state.generation;
    try {
      const data = await call('admin_schedule_planner');
      if (!active() || generation !== state.generation) return false;
      publish(data);
      return true;
    } catch (error) {
      if (active() && generation === state.generation) byId('scheduleError').textContent = scheduleErrorCopy(error);
      return false;
    }
  }

  function onSelect() {
    state.selectedId = byId('scheduleInquiry').value;
    state.pending = null;
    byId('scheduleResult').textContent = '';
    fillForm(); renderTable(draftSlots());
  }

  function draft() {
    const rawSlots = [...document.querySelectorAll('[data-slot-weekday]')].map((weekday, index) => ({
      weekday: Number(weekday.value), start_time: document.querySelectorAll('[data-slot-time]')[index].value,
    }));
    const mode = byId('scheduleMode').value;
    return {
      inquiry: state.selectedId,
      expected: assignment()?.revision || 0,
      course: byId('scheduleCourse').value.trim(), unit: byId('scheduleUnit').value.trim(), mode,
      status: byId('scheduleStatus').value, reviewed: byId('scheduleMixReviewed').checked,
      slots: assignmentSlots(mode, rawSlots).map(({ weekday, start_time }) => ({ weekday, start_time })),
    };
  }

  async function onSave(event) {
    event.preventDefault();
    if (state.busy || !active() || !state.selectedId) return;
    byId('scheduleResult').textContent = '';
    let value;
    try {
      value = draft();
      if (!value.course || !value.unit) throw new Error('과정과 단원을 입력해 주세요.');
      if (STATUS_COUNTED.has(value.status) && !value.reviewed) throw new Error('현재 과정 구성을 확인하고 과정 구성 확인란에 체크해 주세요.');
    } catch (error) { byId('scheduleResult').textContent = scheduleErrorCopy(error); return; }
    const signature = JSON.stringify(value);
    if (!state.pending || state.pending.signature !== signature) state.pending = { signature, id: newRequestId() };
    const pending = state.pending;
    state.busy = true; byId('scheduleSave').disabled = true;
    try {
      await call('admin_save_schedule_assignment', {
        p_request_id: pending.id, p_inquiry_id: value.inquiry, p_expected_revision: value.expected,
        p_course_title: value.course, p_unit_title: value.unit, p_mode: value.mode, p_status: value.status,
        p_mix_reviewed: value.reviewed, p_slots: value.slots,
      });
      if (!active()) return;
      state.pending = null;
      const refreshed = await refresh();
      if (active()) byId('scheduleResult').textContent = refreshed
        ? '학습시간 배정을 저장했습니다. 서버 정원과 과정 구성을 다시 확인했습니다.'
        : '저장은 완료됐지만 최신 시간표를 다시 불러오지 못했습니다. 새로고침해 주세요.';
    } catch (error) {
      if (/schedule request conflict/.test(String(error?.message || ''))) state.pending = null;
      if (active()) byId('scheduleResult').textContent = scheduleErrorCopy(error);
    } finally {
      state.busy = false;
      if (!state.destroyed) byId('scheduleSave').disabled = false;
    }
  }

  const onRefresh = () => { byId('scheduleResult').textContent = ''; refresh(); };
  const onDraftChange = () => renderTable(draftSlots());
  const draftControls = [byId('scheduleMode'), ...document.querySelectorAll('[data-slot-weekday], [data-slot-time]')];
  byId('scheduleInquiry').addEventListener('change', onSelect);
  byId('scheduleAssignmentForm').addEventListener('submit', onSave);
  byId('scheduleRefresh').addEventListener('click', onRefresh);
  for (const control of draftControls) control.addEventListener('change', onDraftChange);
  return {
    refresh,
    destroy() {
      state.destroyed = true; state.generation += 1;
      byId('scheduleInquiry').removeEventListener('change', onSelect);
      byId('scheduleAssignmentForm').removeEventListener('submit', onSave);
      byId('scheduleRefresh').removeEventListener('click', onRefresh);
      for (const control of draftControls) control.removeEventListener('change', onDraftChange);
    },
  };
}
