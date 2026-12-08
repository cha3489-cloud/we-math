const DAY = Object.freeze({ 1: '월', 2: '화', 3: '수', 4: '목', 5: '금', 6: '토' });

export function kstDateValue(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${value.year}-${value.month}-${value.day}`;
}

function resultData(result) {
  if (result?.error) throw result.error;
  return result?.data ?? result;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(?:[01]\d|2[0-3]):(?:00|30)$/;
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const validDate = (value) => typeof value === 'string' && DATE.test(value)
  && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

export function normalizedIndividualRecurringSchedule(schedule, studentId) {
  if (!plainObject(schedule) || !UUID.test(schedule.id) || schedule.student_id !== studentId || !UUID.test(schedule.student_id)
    || !['basic', 'intensive'].includes(schedule.mode) || schedule.active !== true
    || !Number.isInteger(schedule.revision) || schedule.revision < 1 || !validDate(schedule.effective_from)
    || !(schedule.effective_to === null || validDate(schedule.effective_to))
    || (schedule.effective_to && schedule.effective_to < schedule.effective_from) || !Array.isArray(schedule.slots)
    || schedule.slots.length !== 3) throw new Error('invalid schedule response');
  const slots = schedule.slots.map((slot) => {
    if (!plainObject(slot) || !Number.isInteger(slot.weekday) || slot.weekday < 1 || slot.weekday > 6
      || !TIME.test(slot.start_time) || !Number.isInteger(slot.duration_minutes)) throw new Error('invalid schedule response');
    const duration = schedule.mode === 'intensive' && slot.weekday === 6 ? 180 : 120;
    if (slot.duration_minutes !== duration) throw new Error('invalid schedule response');
    const [hour, minute] = slot.start_time.split(':').map(Number);
    const end = hour * 60 + minute + duration;
    if ((slot.weekday <= 5 && (hour * 60 + minute < 900 || end > 1320))
      || (slot.weekday === 6 && (hour * 60 + minute < 660 || end > 1200))) throw new Error('invalid schedule response');
    return { weekday: slot.weekday, start_time: slot.start_time, duration_minutes: duration };
  }).sort((a, b) => a.weekday - b.weekday);
  if (new Set(slots.map(({ weekday }) => weekday)).size !== 3
    || (schedule.mode === 'basic' && slots.some(({ weekday }) => weekday === 6))
    || (schedule.mode === 'intensive' && (slots.filter(({ weekday }) => weekday <= 5).length !== 2 || slots.filter(({ weekday }) => weekday === 6).length !== 1))) {
    throw new Error('invalid schedule response');
  }
  return { ...schedule, slots };
}

export class IndeterminateScheduleMutationError extends Error {
  constructor() { super('individual schedule mutation response was not verifiable'); this.name = 'IndeterminateScheduleMutationError'; this.indeterminate = true; }
}

export function createIndividualRecurringScheduleRepository(client, requestId = () => crypto.randomUUID()) {
  let retry = null;
  return {
    async read(studentId) {
      const data = resultData(await client.rpc('admin_get_individual_recurring_schedule', { p_student_id: studentId }));
      return data === null ? null : normalizedIndividualRecurringSchedule(data, studentId);
    },
    async save(studentId, value) {
      const slots = value.slots.map(({ weekday, start_time }) => ({ weekday: Number(weekday), start_time }));
      const payloadKey = JSON.stringify({ studentId, ...value, slots });
      const id = retry?.payloadKey === payloadKey ? retry.id : requestId();
      retry = { payloadKey, id };
      const result = resultData(await client.rpc('admin_save_individual_recurring_schedule', {
        p_request_id: id,
        p_student_id: studentId,
        p_expected_revision: value.expectedRevision,
        p_mode: value.mode,
        p_effective_from: value.effectiveFrom,
        p_effective_to: value.effectiveTo || null,
        p_slots: slots,
      }));
      try {
        if (!plainObject(result) || result.result !== 'saved') throw new Error('invalid mutation result');
        const schedule = normalizedIndividualRecurringSchedule(result.schedule, studentId);
        const expectedSlots = slots.map(({ weekday, start_time }) => ({
          weekday, start_time, duration_minutes: value.mode === 'intensive' && weekday === 6 ? 180 : 120,
        })).sort((a, b) => a.weekday - b.weekday);
        if (schedule.revision !== value.expectedRevision + 1 || schedule.mode !== value.mode
          || schedule.effective_from !== value.effectiveFrom || schedule.effective_to !== (value.effectiveTo || null)
          || JSON.stringify(schedule.slots) !== JSON.stringify(expectedSlots)) throw new Error('invalid mutation schedule');
        retry = null;
        return { ...result, schedule };
      } catch {
        throw new IndeterminateScheduleMutationError();
      }
    },
  };
}

export function bindIndividualRecurringSchedule(document, { repository } = {}) {
  const section = document.getElementById('studentIndividualSchedule');
  if (!section) return { show() {}, clear() {}, whenIdle: () => Promise.resolve() };
  const form = document.getElementById('studentIndividualScheduleForm');
  const truth = document.getElementById('studentIndividualScheduleTruth');
  const status = document.getElementById('studentIndividualScheduleStatus');
  const submit = form.querySelector('button[type="submit"]');
  const weekdays = [...form.querySelectorAll('[data-slot-weekday]')];
  const times = [...form.querySelectorAll('[data-slot-time]')];
  const state = {
    studentId: null,
    schedule: null,
    readGeneration: 0,
    intentGeneration: 0,
    saveStudentId: null,
    pendingRead: Promise.resolve(),
    pendingSave: Promise.resolve(),
  };
  const currentRead = (generation, studentId) => generation === state.readGeneration && studentId === state.studentId;
  const currentIntent = (generation, studentId) => generation === state.intentGeneration && studentId === state.studentId;

  function render(schedule) {
    state.schedule = schedule || null;
    if (!schedule) {
      truth.textContent = '현재 저장된 정기 개별 일정이 없습니다.';
      form.elements.mode.value = 'basic';
      form.elements.effectiveFrom.value = kstDateValue();
      form.elements.effectiveTo.value = '';
      const defaults = [[1, '15:00'], [3, '17:30'], [5, '20:00']];
      defaults.forEach(([day, time], i) => { weekdays[i].value = String(day); times[i].value = time; });
      return;
    }
    const mode = schedule.mode === 'intensive' ? '집중' : '기본';
    const dates = `${schedule.effective_from} ~ ${schedule.effective_to || '종료일 없음'}`;
    const slots = schedule.slots.map((slot) => `${DAY[slot.weekday]} ${slot.start_time} (${slot.duration_minutes}분)`).join(' · ');
    truth.textContent = `${mode} · ${dates} · ${slots}`;
    form.elements.mode.value = schedule.mode;
    form.elements.effectiveFrom.value = schedule.effective_from;
    form.elements.effectiveTo.value = schedule.effective_to || '';
    schedule.slots.forEach((slot, i) => { if (weekdays[i]) weekdays[i].value = String(slot.weekday); if (times[i]) times[i].value = slot.start_time; });
  }

  async function load(studentId, generation, successMessage = '') {
    try {
      const schedule = await repository.read(studentId);
      if (!currentRead(generation, studentId)) return;
      render(schedule);
      status.textContent = successMessage;
    } catch (error) {
      if (currentRead(generation, studentId)) {
        status.textContent = successMessage
          ? `${successMessage} 다만 최신 일정을 다시 불러오지 못했습니다: ${error?.message || '알 수 없는 오류'}`
          : `정기 개별 일정을 불러오지 못했습니다: ${error?.message || '알 수 없는 오류'}`;
      }
    }
  }

  function show(student) {
    const nextStudentId = student?.id || null;
    const sameStudent = Boolean(nextStudentId && nextStudentId === state.studentId);
    if (!sameStudent) {
      state.intentGeneration += 1;
      state.saveStudentId = null;
      state.schedule = null;
      truth.textContent = '';
      submit.disabled = false;
    }
    state.studentId = nextStudentId;
    const generation = ++state.readGeneration;
    section.hidden = !state.studentId;
    if (!state.studentId) return;
    if (state.saveStudentId !== state.studentId) status.textContent = '정기 개별 일정을 불러오는 중입니다.';
    state.pendingRead = load(state.studentId, generation);
  }

  function clear() {
    state.readGeneration += 1;
    state.intentGeneration += 1;
    state.studentId = null;
    state.schedule = null;
    state.saveStudentId = null;
    section.hidden = true;
    truth.textContent = '';
    status.textContent = '';
    submit.disabled = false;
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!state.studentId || state.saveStudentId) return;
    const studentId = state.studentId;
    const generation = state.intentGeneration;
    const payload = {
      expectedRevision: state.schedule?.revision || 0,
      mode: form.elements.mode.value,
      effectiveFrom: form.elements.effectiveFrom.value,
      effectiveTo: form.elements.effectiveTo.value,
      slots: weekdays.map((weekday, i) => ({ weekday: Number(weekday.value), start_time: times[i].value })),
    };
    state.saveStudentId = studentId;
    submit.disabled = true;
    status.textContent = '정기 개별 일정을 저장하는 중입니다.';
    state.pendingSave = (async () => {
      try {
        const result = await repository.save(studentId, payload);
        if (!currentIntent(generation, studentId)) return;
        const readGeneration = ++state.readGeneration;
        if (result?.schedule?.student_id === studentId) render(result.schedule);
        status.textContent = '정기 개별 일정을 저장했습니다.';
        state.pendingRead = load(studentId, readGeneration, '정기 개별 일정을 저장했습니다.');
        await state.pendingRead;
      } catch (error) {
        if (currentIntent(generation, studentId) && error?.indeterminate === true) {
          state.schedule = null;
          truth.textContent = '저장 응답을 검증하지 못해 이전 화면 상태를 폐기했습니다.';
          const readGeneration = ++state.readGeneration;
          state.pendingRead = load(studentId, readGeneration, '저장 결과를 확인할 수 없어 최신 서버 상태를 다시 불러왔습니다.');
          await state.pendingRead;
        } else if (currentIntent(generation, studentId)) {
          status.textContent = `정기 개별 일정을 저장하지 못했습니다: ${error?.message || '알 수 없는 오류'}`;
        }
      } finally {
        if (currentIntent(generation, studentId)) {
          state.saveStudentId = null;
          submit.disabled = false;
        }
      }
    })();
  });

  return { state, show, clear, whenIdle: () => Promise.all([state.pendingRead, state.pendingSave]) };
}
