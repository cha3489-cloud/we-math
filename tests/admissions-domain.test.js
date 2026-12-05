import { describe, expect, it } from 'vitest';
import {
  ADMISSION_STATES, STATE_LABELS, admissionErrorCopy, boardView, canConvert, isAdmissionsBackendMissing,
  firstClass, isoToKstInput, kstInputToIso, kstDateTimeText, nextActions, scheduleLabel, validateChoices,
} from '../src/portal/admissions.js';
import { CONFLICT_COPY } from '../src/portal/operations-dashboard.js';

describe('admissions domain', () => {
  it('names the pipeline stages in order', () => {
    expect(ADMISSION_STATES).toEqual(['new', 'contacted', 'consult_scheduled', 'consulted', 'decision_pending', 'enrolled', 'closed']);
    expect(ADMISSION_STATES.map((s) => STATE_LABELS[s])).toEqual(['신규 접수', '연락 완료', '상담 예약', '상담 완료', '결정 대기', '등록 전환', '종료']);
  });

  it('offers only the server-allowed transitions; enrollment happens only through conversion', () => {
    expect(nextActions('new').map((a) => a.to)).toEqual(['contacted', 'consult_scheduled', 'closed']);
    expect(nextActions('consult_scheduled').map((a) => a.to)).toEqual(['consulted', 'contacted', 'closed']);
    expect(nextActions('decision_pending').map((a) => a.to)).toEqual(['closed']);
    expect(nextActions('closed').map((a) => a.to)).toEqual(['contacted']);
    expect(nextActions('enrolled')).toEqual([]);
    expect(nextActions('consult_scheduled').find((a) => a.to === 'contacted').label).toBe('예약 취소·재연락');
    expect(nextActions('new').find((a) => a.to === 'consult_scheduled').needsConsultAt).toBe(true);
    expect(['consulted', 'decision_pending'].every(canConvert)).toBe(true);
    expect(['new', 'contacted', 'consult_scheduled', 'enrolled', 'closed'].some(canConvert)).toBe(false);
  });

  it('validates 1st/2nd choices before calling the server', () => {
    expect(validateChoices('', '')).toEqual({ ok: true, first: null, second: null });
    expect(validateChoices('a', '')).toEqual({ ok: true, first: 'a', second: null });
    expect(validateChoices('', 'b')).toEqual({ ok: false, message: '1순위를 먼저 선택해 주세요.' });
    expect(validateChoices('a', 'a')).toEqual({ ok: false, message: '1순위와 2순위는 서로 다른 시간표여야 합니다.' });
  });

  it('labels a schedule with its server-calculated seats', () => {
    const choice = { course_name: '중2 심화', class_group_name: 'A반', iso_weekday: 3, local_start_time: '16:00', capacity: 3, enrolled: 2, remaining: 1 };
    expect(scheduleLabel(choice)).toBe('중2 심화 · A반 · 수 16:00 · 잔여 1/3석');
    expect(scheduleLabel({ ...choice, remaining: 0, enrolled: 3 })).toBe('중2 심화 · A반 · 수 16:00 · 마감(0/3석)');
    expect(scheduleLabel({ ...choice, available: false })).toBe('중2 심화 · A반 · 수 16:00 · 잔여 1/3석 · 운영 종료');
    expect(scheduleLabel(null)).toBe('미선택');
  });

  it('converts KST datetime-local input and renders KST times', () => {
    expect(kstInputToIso('2026-12-10T16:00')).toBe('2026-12-10T16:00:00+09:00');
    expect(kstInputToIso('')).toBeNull();
    expect(kstInputToIso('2026-13-10T16:00')).toBeNull();
    expect(kstDateTimeText('2026-12-10T07:00:00Z')).toBe('12. 10.(목) 16:00');
    expect(kstDateTimeText(null)).toBe('');
    expect(isoToKstInput('2026-12-10T07:00:00Z')).toBe('2026-12-10T16:00');
    expect(isoToKstInput('2026-12-31T15:30:00Z')).toBe('2027-01-01T00:30');
    expect(isoToKstInput(null)).toBe('');
  });

  it('detects only the exact missing admissions backend', () => {
    expect(isAdmissionsBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_admissions_board without parameters in the schema cache' })).toBe(true);
    expect(isAdmissionsBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_admission_detail(p_inquiry_id) in the schema cache' })).toBe(true);
    expect(isAdmissionsBackendMissing({ code: '42883', message: 'function public.admin_admissions_board() does not exist' })).toBe(true);
    expect(isAdmissionsBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.admin_admissions_board_v2 in the schema cache' })).toBe(false);
    expect(isAdmissionsBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.other in the schema cache' })).toBe(false);
    expect(isAdmissionsBackendMissing({ code: '42501', message: 'admin required' })).toBe(false);
    expect(isAdmissionsBackendMissing(new TypeError('Failed to fetch'))).toBe(false);
    expect(isAdmissionsBackendMissing(null)).toBe(false);
  });

  it('turns server errors into actionable Korean copy without hiding unknown ones', () => {
    expect(admissionErrorCopy({ code: '40001', message: 'admission state changed' })).toBe(CONFLICT_COPY);
    expect(admissionErrorCopy({ code: 'P0001', message: 'no seats remaining' })).toBe('선택한 시간표에 남은 자리가 없습니다. 다른 순위나 시간표를 선택해 주세요.');
    expect(admissionErrorCopy({ message: 'identical schedule choices' })).toBe('1순위와 2순위는 서로 다른 시간표여야 합니다.');
    expect(admissionErrorCopy({ message: 'student already actively enrolled in this course' })).toBe('이 학생은 이미 같은 과정에 재원 중입니다.');
    expect(admissionErrorCopy({ message: 'admission not ready for enrollment' })).toBe('상담 완료 또는 결정 대기 상태에서만 등록 전환할 수 있습니다.');
    expect(admissionErrorCopy({ message: 'schedule choice required' })).toBe('선택한 순위의 시간표가 없습니다.');
    expect(admissionErrorCopy({ code: '42501', message: 'admin required' })).toBe('관리자 권한이 필요합니다. 다시 로그인해 주세요.');
    expect(admissionErrorCopy(new TypeError('Failed to fetch'))).toBe('Failed to fetch');
    expect(admissionErrorCopy({})).toBe('처리하지 못했습니다.');
  });

  it('builds tiles from all-eligible counts and keeps the server-filtered page as is', () => {
    const board = {
      counts: { new: 1, contacted: 1, consult_scheduled: 0, consulted: 0, decision_pending: 0, enrolled: 0, closed: 1 },
      state: null, total: 2, offset: 0, limit: 50, has_more: false,
      items: [{ id: 'a', state: 'new' }, { id: 'b', state: 'contacted' }],
    };
    const view = boardView(board);
    expect(view.items.map((i) => i.id)).toEqual(['a', 'b']);
    expect(view.tiles.map((t) => [t.state, t.count])).toEqual([
      ['', 2], ['new', 1], ['contacted', 1], ['consult_scheduled', 0], ['consulted', 0], ['decision_pending', 0], ['enrolled', 0], ['closed', 1],
    ]);
    expect(view).toMatchObject({ total: 2, hasMore: false });
    expect(boardView({ ...board, has_more: true, total: 80 })).toMatchObject({ total: 80, hasMore: true });
    expect(boardView(null)).toMatchObject({ items: [], total: 0, hasMore: false });
  });

  it('rejects 1st and 2nd choices in the same class group because enrollment takes the whole group', () => {
    const options = [
      { schedule_id: 'wed', class_group_id: 'A' }, { schedule_id: 'fri', class_group_id: 'A' }, { schedule_id: 'tue', class_group_id: 'B' },
    ];
    expect(validateChoices('wed', 'fri', options)).toEqual({ ok: false, message: '1순위와 2순위는 서로 다른 반이어야 합니다. 등록은 반 전체 시간표로 이루어집니다.' });
    expect(validateChoices('wed', 'tue', options)).toEqual({ ok: true, first: 'wed', second: 'tue' });
    expect(admissionErrorCopy({ message: 'schedule choices in the same class group' })).toBe('1순위와 2순위는 서로 다른 반이어야 합니다. 등록은 반 전체 시간표로 이루어집니다.');
  });

  it('labels a choice with every weekly slot of its class group', () => {
    const choice = { course_name: '중2 심화', class_group_name: 'A반', iso_weekday: 3, local_start_time: '16:00', capacity: 3, enrolled: 2, remaining: 1,
      group_slots: [{ iso_weekday: 3, local_start_time: '16:00' }, { iso_weekday: 5, local_start_time: '18:30' }] };
    expect(scheduleLabel(choice)).toBe('중2 심화 · A반 · 반 전체 수 16:00, 금 18:30 · 잔여 1/3석');
    expect(scheduleLabel({ ...choice, group_slots: [{ iso_weekday: 3, local_start_time: '16:00' }] })).toBe('중2 심화 · A반 · 수 16:00 · 잔여 1/3석');
  });

  it('computes the first actual class of the class group on or after the enrollment date', () => {
    const wed = [{ iso_weekday: 3, local_start_time: '16:00', effective_from: '2026-01-01', effective_to: null }];
    // 2026-12-17 is a Thursday: a Wednesday class first meets on 2026-12-23.
    expect(firstClass('2026-12-17', wed)).toEqual({ date: '2026-12-23', text: '12. 23.(수) 16:00' });
    expect(firstClass('2026-12-16', wed)).toEqual({ date: '2026-12-16', text: '12. 16.(수) 16:00' });
    const both = [...wed, { iso_weekday: 5, local_start_time: '18:30', effective_from: '2026-01-01', effective_to: null }];
    expect(firstClass('2026-12-17', both)).toEqual({ date: '2026-12-18', text: '12. 18.(금) 18:30' });
    expect(firstClass('2026-12-17', [{ ...wed[0], effective_to: '2026-12-20' }])).toBeNull();
    expect(firstClass('2026-12-01', [{ ...wed[0], effective_from: '2027-01-01' }])).toEqual({ date: '2027-01-06', text: '1. 6.(수) 16:00' });
    expect(firstClass('', wed)).toBeNull();
    expect(firstClass('2026-12-17', [])).toBeNull();
  });

  it('explains request conflicts and enrollment dates without a class', () => {
    expect(admissionErrorCopy({ code: '23505', message: 'admission request conflict' })).toBe('같은 요청 번호로 다른 내용이 이미 등록되었습니다. 입력 내용을 확인한 뒤 다시 등록해 주세요.');
    expect(admissionErrorCopy({ message: 'no class on or after enrollment date' })).toBe('등록일 이후 이 반의 수업이 없습니다. 등록일이나 시간표를 확인해 주세요.');
  });
});
