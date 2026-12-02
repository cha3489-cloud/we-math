import { describe, expect, it } from 'vitest';
import {
  CHECKIN_GROUPS, CHECKOUT_GROUPS, priorityOf, recommendedAction, normalizeProblemRefs, buildCheckinArgs,
  buildCheckoutArgs, buildInterventionArgs, kstLessonDate, isSessionPilotBackendMissing, pilotErrorCopy,
  metricsRows, sortQueue, PRIORITY_COPY,
} from '../src/portal/session-pilot.js';

const RID = '11111111-1111-4111-8111-111111111111';

describe('session pilot tap groups', () => {
  it('offers exactly the pilot choices with Korean labels', () => {
    const values = (groups) => Object.fromEntries(groups.map((g) => [g.key, g.options.map((o) => o.value)]));
    expect(values(CHECKIN_GROUPS)).toEqual({
      homework: ['complete', 'partial', 'not_done'],
      focus: ['previous_errors', 'stuck_problem', 'concept', 'new_progress'],
      caution: ['condition_marking', 'first_line', 'calculation_work', 'redo'],
      plan: ['confirm', 'request_change'],
    });
    expect(values(CHECKOUT_GROUPS)).toEqual({ goal: ['complete', 'partial', 'incomplete'], redo: ['success', 'needs_help', 'none'] });
    for (const g of [...CHECKIN_GROUPS, ...CHECKOUT_GROUPS]) {
      expect(g.legend).toMatch(/[가-힣]/);
      for (const o of g.options) expect(o.label).toMatch(/[가-힣]/);
    }
  });
});

describe('priority and recommended action', () => {
  it('ranks not_done/concept > stuck_problem > previous_errors > can_start like the database', () => {
    expect(priorityOf({ homework_status: 'not_done', first_focus: 'new_progress' })).toEqual({ priority: 'urgent', rank: 1 });
    expect(priorityOf({ homework_status: 'complete', first_focus: 'concept' })).toEqual({ priority: 'urgent', rank: 1 });
    expect(priorityOf({ homework_status: 'partial', first_focus: 'stuck_problem' })).toEqual({ priority: 'stuck_problem', rank: 2 });
    expect(priorityOf({ homework_status: 'complete', first_focus: 'previous_errors' })).toEqual({ priority: 'previous_errors', rank: 3 });
    expect(priorityOf({ homework_status: 'partial', first_focus: 'new_progress' })).toEqual({ priority: 'can_start', rank: 4 });
    expect(Object.keys(PRIORITY_COPY)).toEqual(['urgent', 'stuck_problem', 'previous_errors', 'can_start']);
  });

  it('recommends one concrete first action, including problem numbers and the caution', () => {
    expect(recommendedAction({ homework_status: 'not_done', first_focus: 'new_progress', caution: 'redo' })).toBe('숙제 미완료 — 숙제 범위부터 확인하고 오늘 순서를 정해 주세요. · 주의: 재풀이');
    expect(recommendedAction({ homework_status: 'complete', first_focus: 'concept', caution: 'first_line' })).toBe('개념 질문 — 시작 전에 개념을 짧게 설명해 주세요. · 주의: 첫 줄 쓰기');
    expect(recommendedAction({ homework_status: 'partial', first_focus: 'stuck_problem', caution: 'calculation_work', problem_refs: '7, 9' })).toBe('막힌 문제(7, 9) — 첫 줄을 함께 확인해 주세요. · 주의: 계산 과정');
    expect(recommendedAction({ homework_status: 'complete', first_focus: 'previous_errors', caution: 'condition_marking' })).toBe('지난 오답 — 재풀이부터 확인해 주세요. · 주의: 조건 표시');
    expect(recommendedAction({ homework_status: 'complete', first_focus: 'new_progress', caution: 'redo' })).toBe('바로 시작 — 순회하며 확인해 주세요. · 주의: 재풀이');
    expect(recommendedAction({ homework_status: 'complete', first_focus: 'new_progress', caution: 'redo', plan_response: 'request_change' })).toBe('계획 변경 요청 · 바로 시작 — 순회하며 확인해 주세요. · 주의: 재풀이');
  });

  it('sorts waiting before in-progress before checked-out, then by priority and check-in time', () => {
    const items = [
      { checkin_id: 'a', state: 'checked_out', priority_rank: 1, checked_in_at: '2099-01-01T00:00:00Z' },
      { checkin_id: 'b', state: 'waiting', priority_rank: 4, checked_in_at: '2099-01-01T00:00:00Z' },
      { checkin_id: 'c', state: 'in_progress', priority_rank: 1, checked_in_at: '2099-01-01T00:00:00Z' },
      { checkin_id: 'd', state: 'waiting', priority_rank: 1, checked_in_at: '2099-01-01T00:05:00Z' },
      { checkin_id: 'e', state: 'waiting', priority_rank: 1, checked_in_at: '2099-01-01T00:01:00Z' },
    ];
    expect(sortQueue(items).map((i) => i.checkin_id)).toEqual(['e', 'd', 'b', 'c', 'a']);
    expect(items[0].checkin_id).toBe('a');
  });
});

describe('problem refs', () => {
  it('mirrors the server: optional, trimmed, ≤ 60 short characters', () => {
    expect(normalizeProblemRefs('  3,  7-2 ')).toEqual({ ok: true, value: '3, 7-2' });
    expect(normalizeProblemRefs('')).toEqual({ ok: true, value: null });
    expect(normalizeProblemRefs(undefined)).toEqual({ ok: true, value: null });
    expect(normalizeProblemRefs('p.12 (3)~5번')).toEqual({ ok: true, value: 'p.12 (3)~5번' });
    expect(normalizeProblemRefs('x'.repeat(61)).ok).toBe(false);
    expect(normalizeProblemRefs('<b>1</b>').ok).toBe(false);
    expect(normalizeProblemRefs('3;drop').ok).toBe(false);
  });
});

describe('RPC argument builders', () => {
  const sel = { homework: 'partial', focus: 'stuck_problem', caution: 'first_line', plan: 'confirm' };
  it('builds check-in args only when every required tap is chosen', () => {
    expect(buildCheckinArgs(sel, { requestId: RID, planRevision: 3, problemRefs: ' 7 ', clientReportedDurationSeconds: 41.6 })).toEqual({ ok: true, args: {
      p_request_id: RID, p_homework_status: 'partial', p_first_focus: 'stuck_problem', p_caution: 'first_line',
      p_plan_revision: 3, p_plan_response: 'confirm', p_problem_refs: '7', p_client_reported_duration_seconds: 42,
    } });
    expect(buildCheckinArgs({ ...sel, caution: null }, { requestId: RID, planRevision: 3 })).toEqual({ ok: false, missing: ['caution'] });
    expect(buildCheckinArgs({ ...sel, plan: null }, { requestId: RID, planRevision: 3 })).toEqual({ ok: false, missing: ['plan'] });
    // Without a published plan, the plan tap is neither required nor sent.
    expect(buildCheckinArgs({ ...sel, plan: null }, { requestId: RID, planRevision: null }).args).toMatchObject({ p_plan_revision: null, p_plan_response: null });
    expect(buildCheckinArgs(sel, { requestId: RID, planRevision: 3, problemRefs: '<x>' })).toEqual({ ok: false, missing: ['problemRefs'] });
    expect(buildCheckinArgs(sel, { requestId: RID, planRevision: 3, clientReportedDurationSeconds: 99999 }).args.p_client_reported_duration_seconds).toBe(3600);
    expect(buildCheckinArgs(sel, { requestId: RID, planRevision: 3, clientReportedDurationSeconds: NaN }).args.p_client_reported_duration_seconds).toBeNull();
  });

  it('builds checkout and intervention args', () => {
    expect(buildCheckoutArgs({ goal: 'complete', redo: 'none' }, { requestId: RID, problemRefs: '12' })).toEqual({ ok: true, args: {
      p_request_id: RID, p_goal_status: 'complete', p_redo_result: 'none', p_next_problem_refs: '12',
    } });
    expect(buildCheckoutArgs({ goal: null, redo: null }, { requestId: RID })).toEqual({ ok: false, missing: ['goal', 'redo'] });
    expect(buildInterventionArgs({ actualProgress: ' p.31 ', blockedType: 'concept', blockedNote: '분배법칙', redoResult: 'success', nextFirstAction: '7번', confirmedHomework: 'p.32' }, { requestId: RID, checkinId: 'c1' })).toEqual({ ok: true, args: {
      p_request_id: RID, p_checkin_id: 'c1', p_actual_progress: 'p.31', p_blocked_type: 'concept', p_blocked_note: '분배법칙',
      p_redo_result: 'success', p_next_first_action: '7번', p_confirmed_homework: 'p.32',
    } });
    expect(buildInterventionArgs({ blockedType: 'none', redoResult: 'not_checked', actualProgress: 'x'.repeat(201) }, { requestId: RID, checkinId: 'c1' })).toEqual({ ok: false, missing: ['actualProgress'] });
    expect(buildInterventionArgs({}, { requestId: RID, checkinId: null }).ok).toBe(false);
  });
});

describe('KST, errors and metrics', () => {
  it('computes the Asia/Seoul lesson date', () => {
    expect(kstLessonDate(new Date('2099-11-18T14:59:00Z'))).toBe('2099-11-18');
    expect(kstLessonDate(new Date('2099-11-18T15:00:00Z'))).toBe('2099-11-19');
  });

  it('detects only the exact missing-backend rollout error', () => {
    expect(isSessionPilotBackendMissing({ code: 'PGRST202', message: 'Could not find the function public.student_session_pilot_today without parameters' })).toBe(true);
    expect(isSessionPilotBackendMissing({ code: '42883', message: 'function public.admin_session_pilot_queue(date) does not exist' })).toBe(true);
    expect(isSessionPilotBackendMissing({ code: '42501', message: 'admin required' })).toBe(false);
    expect(isSessionPilotBackendMissing(null)).toBe(false);
  });

  it('maps server errors to truthful Korean copy', () => {
    expect(pilotErrorCopy({ code: '40001', message: 'plan revision changed' })).toBe('선생님이 계획을 방금 바꿨어요. 바뀐 계획을 확인하고 다시 눌러 주세요.');
    expect(pilotErrorCopy({ code: '55000', message: 'session pilot disabled' })).toBe('지금은 수업 체크를 쓰지 않아요.');
    expect(pilotErrorCopy({ code: '23514', message: 'check-in required before checkout' })).toBe('수업 시작 체크를 먼저 해 주세요.');
    expect(pilotErrorCopy({ code: '22023', message: 'invalid problem refs' })).toBe('문제 번호는 숫자·글자·쉼표로 60자까지 적어 주세요.');
    expect(pilotErrorCopy({ message: 'Failed to fetch' })).toBe('저장하지 못했어요. 다시 눌러 주세요.');
  });

  it('formats aggregate metrics with dashes for missing values', () => {
    expect(metricsRows({
      checkins: 12, eligible_attendance: 15, missing_checkin_rate: 0.2, change_request_rate: null,
      client_reported_checkin_seconds: { median: 38.5 }, first_intervention_minutes: { median: 6 }, checkout_completion_rate: 0.917,
    })).toEqual([
      ['체크인', '12건 / 출석 15건'],
      ['체크인 누락률', '20%'],
      ['계획 변경 요청률', '—'],
      ['체크인 소요(기기 보고값·참고용, 중앙값)', '38.5초'],
      ['첫 개입까지(중앙값)', '6분'],
      ['체크아웃 완료율', '91.7%'],
    ]);
  });

  it('never labels the tablet-reported check-in duration as a measured or authoritative value', () => {
    const rows = metricsRows({ client_reported_checkin_seconds: { median: 40 } });
    const label = rows.find(([, value]) => value === '40초')?.[0];
    expect(label).toMatch(/기기 보고값/);
    expect(label).toMatch(/참고용/);
    // The old server-sounding key is not read at all.
    expect(metricsRows({ checkin_duration_seconds: { median: 40 } }).some(([, value]) => value === '40초')).toBe(false);
  });
});
