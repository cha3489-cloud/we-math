import { normalizedIndividualRecurringSchedule } from './individual-recurring-schedule.js';

const STUDENT_REGISTRY_SELECT = [
  'id', 'name', 'status', 'grade', 'school', 'is_test_data', 'account_profile_id', 'registered_on', 'note',
  'guardians(name,phone,is_primary)',
  'enrollments(status,enrolled_on,ended_on,courses(name),class_groups(name))',
].join(',');

function asArray(value) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function firstRelation(value) {
  return asArray(value)[0] || null;
}

export function isMissingStudentRegistryBackend(error) {
  const code = String(error?.code || '');
  const message = `${error?.message || ''} ${error?.details || ''}`;
  if ((code === 'PGRST205' || code === '42P01') && /(?:^|[^A-Za-z0-9_$])public[.]students(?![A-Za-z0-9_$])/i.test(message)) return true;
  return code === 'PGRST202' && /(?:^|[^A-Za-z0-9_$])public[.](admin_create_student|admin_update_student|admin_register_student_with_individual_schedule)(?![A-Za-z0-9_$])/i.test(message);
}

export function normalizeStudentRegistryRow(row) {
  const guardians = asArray(row?.guardians);
  const guardian = guardians.find((entry) => entry?.is_primary) || guardians[0] || null;
  const enrollments = asArray(row?.enrollments);
  const enrollment = enrollments.find((entry) => entry?.status === 'active') || enrollments[0] || null;
  const course = firstRelation(enrollment?.courses);
  const classGroup = firstRelation(enrollment?.class_groups);
  return {
    id: String(row?.id || ''),
    name: String(row?.name || ''),
    status: String(row?.status || ''),
    grade: String(row?.grade || ''),
    school: String(row?.school || ''),
    course: String(course?.name || ''),
    classGroup: String(classGroup?.name || ''),
    guardianName: String(guardian?.name || ''),
    guardianPhone: String(guardian?.phone || ''),
    registeredOn: String(row?.registered_on || ''),
    note: String(row?.note || ''),
    isTestData: row?.is_test_data === true,
    accountProfileId: row?.account_profile_id || null,
  };
}

function rpcPayload(payload) {
  return {
    p_name: String(payload?.name || '').trim(),
    p_grade: String(payload?.grade || '').trim(),
    p_school: String(payload?.school || '').trim(),
    p_status: String(payload?.status || ''),
    p_guardian_name: String(payload?.guardianName || '').trim(),
    p_guardian_phone: String(payload?.guardianPhone || '').trim(),
    p_registered_on: payload?.registeredOn || null,
    p_note: String(payload?.note || '').trim(),
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validatedRegistrationGraph(data, normalized) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.result !== 'registered'
    || !UUID_PATTERN.test(data.student_id)) throw new Error('invalid registration graph');
  const student = data.student;
  const guardian = data.primary_guardian;
  if (!student || typeof student !== 'object' || Array.isArray(student) || student.id !== data.student_id
    || student.name !== normalized.p_name || student.grade !== normalized.p_grade
    || student.school !== normalized.p_school || student.status !== normalized.p_status
    || student.is_test_data !== normalized.p_is_test_data || student.registered_on !== normalized.p_registered_on
    || student.note !== normalized.p_note) {
    throw new Error('registration graph semantic mismatch');
  }
  const guardianExpected = normalized.p_guardian_name !== '' || normalized.p_guardian_phone !== '';
  if ((guardianExpected && (!guardian || typeof guardian !== 'object' || Array.isArray(guardian)
    || !UUID_PATTERN.test(guardian.id) || guardian.student_id !== data.student_id || guardian.is_primary !== true
    || guardian.name !== normalized.p_guardian_name || guardian.phone !== normalized.p_guardian_phone))
    || (!guardianExpected && guardian !== null)) {
    throw new Error('registration graph semantic mismatch');
  }
  const returned = normalizedIndividualRecurringSchedule(data.schedule, data.student_id);
  const expectedSlots = normalized.p_schedule_slots.map(({ weekday, start_time }) => ({
    weekday, start_time,
    duration_minutes: normalized.p_schedule_mode === 'intensive' && weekday === 6 ? 180 : 120,
  })).sort((a, b) => a.weekday - b.weekday);
  if (returned.revision !== 1 || returned.active !== true || returned.mode !== normalized.p_schedule_mode
    || returned.effective_from !== normalized.p_schedule_effective_from
    || returned.effective_to !== normalized.p_schedule_effective_to
    || JSON.stringify(returned.slots) !== JSON.stringify(expectedSlots)) {
    throw new Error('registration graph semantic mismatch');
  }
  return data.student_id;
}

function indeterminateRegistrationError() {
  const error = new Error('등록 결과 확인 필요/같은 내용 재시도');
  error.code = 'REGISTRATION_INDETERMINATE';
  return error;
}

export function createStudentRegistryRepository(client, requestId = () => crypto.randomUUID()) {
  let registrationRetry = null;
  return {
    async list() {
      const { data, error } = await client.from('students').select(STUDENT_REGISTRY_SELECT).order('name', { ascending: true });
      if (error) throw error;
      return (data || []).map(normalizeStudentRegistryRow);
    },
    async create(payload) {
      const schedule = payload?.schedule;
      if (!schedule || !['basic', 'intensive'].includes(schedule.mode) || !schedule.effectiveFrom
        || !Array.isArray(schedule.slots) || schedule.slots.length !== 3) throw new Error('registration schedule is required');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(payload?.registeredOn || ''))) throw new Error('registered date is required');
      const slots = schedule.slots.map(({ weekday, start_time }) => ({ weekday: Number(weekday), start_time }));
      const normalized = { ...rpcPayload(payload), p_is_test_data: payload?.isTestData === true,
        p_schedule_mode: schedule.mode, p_schedule_effective_from: schedule.effectiveFrom,
        p_schedule_effective_to: schedule.effectiveTo || null, p_schedule_slots: slots };
      const payloadKey = JSON.stringify(normalized);
      const id = registrationRetry?.payloadKey === payloadKey ? registrationRetry.id : requestId();
      registrationRetry = { payloadKey, id };
      const { data, error } = await client.rpc('admin_register_student_with_individual_schedule', { p_request_id: id, ...normalized });
      if (error) throw error;
      try { validatedRegistrationGraph(data, normalized); } catch { /* Reconciliation is authoritative. */ }
      const reconciliation = await client.rpc('admin_reconcile_individual_registration', { p_request_id: id });
      if (reconciliation.error) throw indeterminateRegistrationError();
      let studentId;
      try { studentId = validatedRegistrationGraph(reconciliation.data, normalized); } catch { throw indeterminateRegistrationError(); }
      registrationRetry = null;
      return studentId;
    },
    async update(studentId, payload) {
      const parameters = { ...rpcPayload(payload), p_student_id: studentId };
      const { error } = await client.rpc('admin_update_student', parameters);
      if (error) throw error;
    },
  };
}

export async function loadPersistentStudentRegistry(repository) {
  try {
    return { available: true, students: await repository.list() };
  } catch (error) {
    if (isMissingStudentRegistryBackend(error)) return { available: false, students: null };
    throw error;
  }
}
