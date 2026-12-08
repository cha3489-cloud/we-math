import { describe, expect, it, vi } from 'vitest';
import {
  createStudentRegistryRepository,
  isMissingStudentRegistryBackend,
  loadPersistentStudentRegistry,
  normalizeStudentRegistryRow,
} from '../src/portal/student-registry-repository.js';

const registrationResponse = (studentId = '11111111-1111-4111-8111-111111111111', effectiveFrom = '2026-10-31', overrides = {}) => ({
  result: 'registered', student_id: studentId,
  student: {
    id: studentId, name: '홍길동4', grade: '중등 1학년', school: '테스트중학교', status: 'active',
    is_test_data: true, registered_on: '2026-10-31', note: '테스트', ...(overrides.student || {}),
  },
  primary_guardian: overrides.primary_guardian === null ? null : {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', student_id: studentId, is_primary: true,
    name: '테스트 보호자', phone: '010-0000-0004', ...(overrides.primary_guardian || {}),
  },
  schedule: {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', student_id: studentId, mode: 'basic', active: true, revision: 1,
    effective_from: effectiveFrom, effective_to: null,
    slots: [
      { weekday: 1, start_time: '15:00', duration_minutes: 120 },
      { weekday: 3, start_time: '17:30', duration_minutes: 120 },
      { weekday: 5, start_time: '20:00', duration_minutes: 120 },
    ],
    ...(overrides.schedule || {}),
  },
});

describe('student registry repository', () => {
  it('classifies only exact missing table or expected RPC errors as staged rollout', () => {
    expect(isMissingStudentRegistryBackend({ code: 'PGRST205', message: "Could not find the table 'public.students'" })).toBe(true);
    expect(isMissingStudentRegistryBackend({ code: '42P01', message: 'relation "public.students" does not exist' })).toBe(true);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST202', message: 'Could not find public.admin_create_student' })).toBe(true);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST202', message: 'Could not find public.admin_update_student' })).toBe(true);
    expect(isMissingStudentRegistryBackend({ code: '42501', message: 'permission denied for table students' })).toBe(false);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST205', message: "Could not find the table 'public.profiles'" })).toBe(false);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST205', message: "Could not find the table 'public.students_archive'" })).toBe(false);
    expect(isMissingStudentRegistryBackend({ code: '42P01', message: 'relation "public.students_private" does not exist' })).toBe(false);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST202', message: 'Could not find public.other_rpc' })).toBe(false);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST202', message: 'Could not find public.admin_create_student$archive' })).toBe(false);
    expect(isMissingStudentRegistryBackend({ code: 'PGRST202', message: 'Could not find notpublic.admin_update_student' })).toBe(false);
  });

  it('normalizes null, object, and array relation shapes without exposing login profile data', () => {
    const base = {
      id: 'student-1', name: '홍길동1', status: 'active', grade: '중등 1학년', school: '테스트중학교',
      is_test_data: true, account_profile_id: null, registered_on: '2026-10-31', note: '테스트',
    };
    expect(normalizeStudentRegistryRow({ ...base, guardians: null, enrollments: null })).toMatchObject({
      guardianName: '', guardianPhone: '', course: '', classGroup: '', accountProfileId: null,
    });
    expect(normalizeStudentRegistryRow({
      ...base,
      guardians: { name: '보호자', phone: '010-0000-0001', is_primary: true },
      enrollments: { status: 'active', courses: { name: '중등과정' }, class_groups: { name: 'A반' } },
    })).toMatchObject({ guardianName: '보호자', guardianPhone: '010-0000-0001', course: '중등과정', classGroup: 'A반' });
    expect(normalizeStudentRegistryRow({
      ...base,
      guardians: [{ name: '보조', phone: 'x', is_primary: false }, { name: '주보호자', phone: 'y', is_primary: true }],
      enrollments: [{ status: 'paused', courses: [{ name: '이전과정' }], class_groups: null }, { status: 'active', courses: [{ name: '현재과정' }], class_groups: [{ name: 'B반' }] }],
    })).toMatchObject({ guardianName: '주보호자', guardianPhone: 'y', course: '현재과정', classGroup: 'B반' });
  });

  it('loads rows through the admin-only table projection and maps create/update RPC parameters', async () => {
    const rows = [{ id: 'student-1', name: '홍길동1', status: 'active', grade: '', school: '', is_test_data: true, guardians: [], enrollments: [] }];
    const order = vi.fn().mockResolvedValue({ data: rows, error: null });
    const select = vi.fn(() => ({ order }));
    const from = vi.fn(() => ({ select }));
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: registrationResponse(), error: null })
      .mockResolvedValueOnce({ data: registrationResponse(), error: null })
      .mockResolvedValueOnce({ data: null, error: null });
    const repository = createStudentRegistryRepository({ from, rpc });

    await expect(repository.list()).resolves.toMatchObject([{ id: 'student-1', name: '홍길동1', isTestData: true }]);
    expect(from).toHaveBeenCalledWith('students');
    expect(select.mock.calls[0][0]).toContain('guardians(name,phone,is_primary)');
    expect(select.mock.calls[0][0]).not.toContain('profiles');

    const payload = {
      name: '홍길동4', grade: '중등 1학년', school: '테스트중학교', status: 'active',
      isTestData: true, guardianName: '테스트 보호자', guardianPhone: '010-0000-0004', registeredOn: '2026-10-31', note: '테스트',
      schedule: { mode: 'basic', effectiveFrom: '2026-10-31', effectiveTo: '', slots: [
        { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' },
      ] },
    };
    await expect(repository.create(payload)).resolves.toBe('11111111-1111-4111-8111-111111111111');
    await expect(repository.update('student-1', payload)).resolves.toBeUndefined();
    expect(rpc.mock.calls[0]).toEqual(['admin_register_student_with_individual_schedule', expect.objectContaining({
      p_name: '홍길동4', p_is_test_data: true, p_schedule_mode: 'basic', p_schedule_slots: payload.schedule.slots,
    })]);
    expect(rpc.mock.calls[0][1].p_request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rpc.mock.calls[0][1]).not.toHaveProperty('created_by');
    expect(rpc.mock.calls[1]).toEqual(['admin_reconcile_individual_registration', {
      p_request_id: rpc.mock.calls[0][1].p_request_id,
    }]);
    expect(rpc.mock.calls[2]).toEqual(['admin_update_student', expect.objectContaining({ p_student_id: 'student-1', p_name: '홍길동4' })]);
    expect(rpc.mock.calls[2][1]).not.toHaveProperty('p_is_test_data');
  });

  it('uses a fresh validated reconciliation graph instead of a different-UUID mutation response', async () => {
    const wrongId = '22222222-2222-4222-8222-222222222222';
    const canonicalId = '11111111-1111-4111-8111-111111111111';
    const payload = {
      name: '홍길동4', grade: '중등 1학년', school: '테스트중학교', status: 'active', isTestData: true,
      guardianName: '테스트 보호자', guardianPhone: '010-0000-0004', registeredOn: '2026-10-31', note: '테스트',
      schedule: { mode: 'basic', effectiveFrom: '2026-10-31', effectiveTo: '', slots: [
        { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' },
      ] },
    };
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: registrationResponse(wrongId), error: null })
      .mockResolvedValueOnce({ data: registrationResponse(canonicalId), error: null });
    const repository = createStudentRegistryRepository({ rpc }, () => '11111111-1111-4111-8111-111111111190');

    await expect(repository.create(payload)).resolves.toBe(canonicalId);
    expect(rpc.mock.calls.map(([name]) => name)).toEqual([
      'admin_register_student_with_individual_schedule', 'admin_reconcile_individual_registration',
    ]);
    expect(rpc.mock.calls[1][1]).toEqual({ p_request_id: rpc.mock.calls[0][1].p_request_id });
  });

  it('accepts a malformed mutation response only after valid reconciliation proves the exact graph', async () => {
    const payload = {
      name: '홍길동4', grade: '중등 1학년', school: '테스트중학교', status: 'active', isTestData: true,
      guardianName: '테스트 보호자', guardianPhone: '010-0000-0004', registeredOn: '2026-10-31', note: '테스트',
      schedule: { mode: 'basic', effectiveFrom: '2026-10-31', effectiveTo: '', slots: [
        { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' },
      ] },
    };
    const rpc = vi.fn()
      .mockResolvedValueOnce({ data: { result: 'registered' }, error: null })
      .mockResolvedValueOnce({ data: registrationResponse(), error: null });
    const repository = createStudentRegistryRepository({ rpc }, () => '11111111-1111-4111-8111-111111111190');
    await expect(repository.create(payload)).resolves.toBe('11111111-1111-4111-8111-111111111111');
  });

  it('keeps malformed, absent, or field-mismatched reconciliation indeterminate and retains the request id', async () => {
    const payload = {
      name: '홍길동4', grade: '중등 1학년', school: '테스트중학교', status: 'active', isTestData: true,
      guardianName: '테스트 보호자', guardianPhone: '010-0000-0004', registeredOn: '2026-10-31', note: '테스트',
      schedule: { mode: 'basic', effectiveFrom: '2026-10-31', effectiveTo: '', slots: [
        { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' },
      ] },
    };
    const mismatchedId = '22222222-2222-4222-8222-222222222222';
    const unresolved = [
      null,
      { result: 'registered' },
      registrationResponse(undefined, undefined, { student: { name: '다른학생' } }),
      registrationResponse(undefined, undefined, { primary_guardian: { phone: '010-9999-9999' } }),
      registrationResponse(undefined, undefined, { primary_guardian: {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        student_id: '33333333-3333-4333-8333-333333333333',
        is_primary: false,
      } }),
      registrationResponse(undefined, undefined, { schedule: { student_id: mismatchedId } }),
    ];
    for (const reconciliation of unresolved) {
      const rpc = vi.fn().mockImplementation((name) => Promise.resolve({
        data: name === 'admin_reconcile_individual_registration' ? reconciliation : { result: 'registered' }, error: null,
      }));
      const repository = createStudentRegistryRepository({ rpc }, () => '11111111-1111-4111-8111-111111111190');
      await expect(repository.create(payload)).rejects.toMatchObject({
        code: 'REGISTRATION_INDETERMINATE', message: '등록 결과 확인 필요/같은 내용 재시도',
      });
      await expect(repository.create(payload)).rejects.toMatchObject({ code: 'REGISTRATION_INDETERMINATE' });
      expect(rpc.mock.calls[0][1].p_request_id).toBe(rpc.mock.calls[2][1].p_request_id);
    }
  });

  it('reuses the registration request id after a transport failure and rejects missing schedules before RPC', async () => {
    const ids = ['11111111-1111-4111-8111-111111111190', '11111111-1111-4111-8111-111111111191'];
    const rpc = vi.fn().mockResolvedValueOnce({ data: null, error: new Error('lost') })
      .mockResolvedValueOnce({ data: registrationResponse(undefined, '2026-12-07', { student: {
        name: '원자학생', grade: '', school: '', is_test_data: false, registered_on: '2026-12-07', note: '',
      }, primary_guardian: null }), error: null })
      .mockResolvedValueOnce({ data: registrationResponse(undefined, '2026-12-07', { student: {
        name: '원자학생', grade: '', school: '', is_test_data: false, registered_on: '2026-12-07', note: '',
      }, primary_guardian: null }), error: null });
    const repository = createStudentRegistryRepository({ rpc }, () => ids.shift());
    const payload = { name: '원자학생', status: 'active', registeredOn: '2026-12-07', schedule: { mode: 'basic', effectiveFrom: '2026-12-07', effectiveTo: '', slots: [
      { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' },
    ] } };
    await expect(repository.create({ name: '누락', status: 'active' })).rejects.toThrow(/schedule/i);
    await expect(repository.create({ ...payload, registeredOn: '' })).rejects.toThrow(/registered date/i);
    expect(rpc).not.toHaveBeenCalled();
    await expect(repository.create(payload)).rejects.toThrow('lost');
    await expect(repository.create(payload)).resolves.toBe('11111111-1111-4111-8111-111111111111');
    expect(rpc.mock.calls[0][1].p_request_id).toBe(rpc.mock.calls[1][1].p_request_id);
  });

  it('falls back only for a missing registry backend and rethrows permission failures', async () => {
    await expect(loadPersistentStudentRegistry({ list: vi.fn().mockRejectedValue({ code: 'PGRST205', message: "Could not find the table 'public.students'" }) }))
      .resolves.toEqual({ available: false, students: null });
    const permission = { code: '42501', message: 'permission denied for table students' };
    await expect(loadPersistentStudentRegistry({ list: vi.fn().mockRejectedValue(permission) })).rejects.toBe(permission);
  });
});
