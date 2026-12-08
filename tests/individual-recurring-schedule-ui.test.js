import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bindIndividualRecurringSchedule, createIndividualRecurringScheduleRepository, IndeterminateScheduleMutationError, kstDateValue } from '../src/portal/individual-recurring-schedule.js';

const SA = '11111111-1111-4111-8111-111111111111';
const SB = '22222222-2222-4222-8222-222222222222';
const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const current = (studentId = SA) => ({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', student_id: studentId, mode: 'basic', revision: 2, active: true,
  effective_from: '2026-12-07', effective_to: null, slots: [
    { weekday: 1, start_time: '15:00', duration_minutes: 120 },
    { weekday: 3, start_time: '17:30', duration_minutes: 120 },
    { weekday: 5, start_time: '20:00', duration_minutes: 120 },
  ] });
function dom() {
  return new JSDOM(`<section id="studentIndividualSchedule" hidden>
    <strong id="studentIndividualScheduleTruth"></strong><p id="studentIndividualScheduleStatus"></p>
    <form id="studentIndividualScheduleForm"><select name="mode"><option value="basic">basic</option><option value="intensive">intensive</option></select>
      ${[0, 1, 2].map((n) => `<select data-slot-weekday="${n}"><option value="1">월</option><option value="2">화</option><option value="3">수</option><option value="4">목</option><option value="5">금</option><option value="6">토</option></select><input data-slot-time="${n}" type="time">`).join('')}
      <input name="effectiveFrom" type="date"><input name="effectiveTo" type="date"><button type="submit">저장</button>
    </form></section>`);
}

describe('individual recurring schedule repository and student-detail UI', () => {
  it('defaults dates using the academy KST calendar day rather than UTC', () => {
    expect(kstDateValue(new Date('2026-12-07T16:05:00.000Z'))).toBe('2026-12-08');
  });

  it('uses narrow admin RPCs and sends the selected student, CAS revision, request id and normalized slots', async () => {
    const client = { rpc: vi.fn(async (name) => ({ data: name.startsWith('admin_get') ? current() : { result: 'saved', schedule: { ...current(), revision: 3 } }, error: null })) };
    const repo = createIndividualRecurringScheduleRepository(client, () => '00000000-0000-4000-8000-000000000099');
    await repo.read(SA);
    await repo.save(SA, { expectedRevision: 2, mode: 'basic', effectiveFrom: '2026-12-07', effectiveTo: '', slots: current().slots });
    expect(client.rpc.mock.calls).toEqual([
      ['admin_get_individual_recurring_schedule', { p_student_id: SA }],
      ['admin_save_individual_recurring_schedule', {
        p_request_id: '00000000-0000-4000-8000-000000000099', p_student_id: SA, p_expected_revision: 2,
        p_mode: 'basic', p_effective_from: '2026-12-07', p_effective_to: null,
        p_slots: current().slots.map(({ weekday, start_time }) => ({ weekday, start_time })),
      }],
    ]);
  });

  it('reuses the same request id when an identical save is retried after an uncertain failure', async () => {
    const ids = ['00000000-0000-4000-8000-000000000091', '00000000-0000-4000-8000-000000000092'];
    const client = { rpc: vi.fn()
      .mockResolvedValueOnce({ data: null, error: new Error('network response lost') })
      .mockResolvedValueOnce({ data: { result: 'saved', schedule: { ...current(), revision: 3 } }, error: null }) };
    const repo = createIndividualRecurringScheduleRepository(client, () => ids.shift());
    const value = { expectedRevision: 2, mode: 'basic', effectiveFrom: '2026-12-07', effectiveTo: '', slots: current().slots };

    await expect(repo.save(SA, value)).rejects.toThrow('network response lost');
    await repo.save(SA, value);

    expect(client.rpc.mock.calls[0][1].p_request_id).toBe('00000000-0000-4000-8000-000000000091');
    expect(client.rpc.mock.calls[1][1].p_request_id).toBe('00000000-0000-4000-8000-000000000091');
  });

  it('rejects semantically malformed reads and mutation responses and retains the mutation request id', async () => {
    const malformedReads = [
      [], { ...current(), student_id: SB }, { ...current(), mode: 'other' }, { ...current(), active: false },
      { ...current(), effective_from: '07-12-2026' }, { ...current(), slots: [...current().slots, current().slots[0]] },
      { ...current(), slots: current().slots.map((slot, i) => (i ? slot : { ...slot, start_time: '15:15' })) },
    ];
    for (const data of malformedReads) {
      const repo = createIndividualRecurringScheduleRepository({ rpc: vi.fn(async () => ({ data, error: null })) });
      await expect(repo.read(SA)).rejects.toThrow(/invalid schedule response/i);
    }
    const client = { rpc: vi.fn()
      .mockResolvedValueOnce({ data: { result: 'unknown', schedule: current() }, error: null })
      .mockResolvedValueOnce({ data: { result: 'saved', schedule: { ...current(), revision: 3 } }, error: null }) };
    const repo = createIndividualRecurringScheduleRepository(client, () => '00000000-0000-4000-8000-000000000090');
    const value = { expectedRevision: 2, mode: 'basic', effectiveFrom: '2026-12-07', effectiveTo: '', slots: current().slots };
    await expect(repo.save(SA, value)).rejects.toBeInstanceOf(IndeterminateScheduleMutationError);
    await expect(repo.save(SA, value)).resolves.toMatchObject({ result: 'saved', schedule: { revision: 3 } });
    expect(client.rpc.mock.calls[0][1].p_request_id).toBe(client.rpc.mock.calls[1][1].p_request_id);
  });

  it('treats wrong revision, dates, mode, student and slot sets as indeterminate mutation responses', async () => {
    const value = { expectedRevision: 2, mode: 'basic', effectiveFrom: '2026-12-07', effectiveTo: '', slots: current().slots };
    const bad = [
      { ...current(), revision: 2 }, { ...current(SB), revision: 3 }, { ...current(), revision: 3, mode: 'intensive' },
      { ...current(), revision: 3, effective_from: '2026-12-08' }, { ...current(), revision: 3, slots: current().slots.slice(0, 2) },
      { ...current(), revision: 3, slots: current().slots.map((slot, i) => (i ? slot : { ...slot, duration_minutes: 180 })) },
    ];
    for (const schedule of bad) {
      const repo = createIndividualRecurringScheduleRepository({ rpc: vi.fn(async () => ({ data: { result: 'saved', schedule }, error: null })) });
      await expect(repo.save(SA, value)).rejects.toBeInstanceOf(IndeterminateScheduleMutationError);
    }
  });

  it('revokes stale UI authority and performs a validated read after an indeterminate mutation response', async () => {
    const d = dom();
    const replacement = { ...current(), revision: 3, slots: current().slots.map((slot) => ({ ...slot })) };
    replacement.slots[0] = { weekday: 2, start_time: '15:30', duration_minutes: 120 };
    const reads = vi.fn().mockResolvedValueOnce(current()).mockResolvedValueOnce(replacement);
    const save = vi.fn().mockRejectedValue(new IndeterminateScheduleMutationError());
    const view = bindIndividualRecurringSchedule(d.window.document, { repository: { read: reads, save } });
    view.show({ id: SA }); await view.whenIdle();
    d.window.document.getElementById('studentIndividualScheduleForm').dispatchEvent(new d.window.Event('submit', { cancelable: true }));
    await view.whenIdle();
    const message = d.window.document.getElementById('studentIndividualScheduleStatus').textContent;
    expect(reads).toHaveBeenCalledTimes(2);
    expect(message).toContain('저장 결과를 확인할 수 없어');
    expect(message).not.toContain('저장했습니다');
    expect(message).not.toContain('저장하지 못했습니다');
    expect(d.window.document.getElementById('studentIndividualScheduleTruth').textContent).toContain('화 15:30');
  });

  it('loads truthful state, submits with pending/error/success, reloads server truth and drops stale selection responses', async () => {
    const d = dom();
    const first = deferred();
    const reads = vi.fn((id) => (id === SA ? first.promise : Promise.resolve(current(SB))));
    const save = vi.fn().mockRejectedValueOnce(new Error('capacity full')).mockResolvedValueOnce({ schedule: current(SB) });
    const view = bindIndividualRecurringSchedule(d.window.document, { repository: { read: reads, save } });
    view.show({ id: SA, status: 'active' });
    expect(d.window.document.getElementById('studentIndividualScheduleStatus').textContent).toContain('불러오는 중');
    view.show({ id: SB, status: 'returning' });
    await flush();
    first.resolve(current(SA)); await flush();
    expect(d.window.document.getElementById('studentIndividualScheduleTruth').textContent).toContain('월 15:00');
    expect(d.window.document.getElementById('studentIndividualScheduleTruth').textContent).not.toContain('가학생');

    const form = d.window.document.getElementById('studentIndividualScheduleForm');
    form.dispatchEvent(new d.window.Event('submit', { cancelable: true }));
    expect(form.querySelector('button').disabled).toBe(true);
    await view.whenIdle();
    expect(d.window.document.getElementById('studentIndividualScheduleStatus').textContent).toContain('저장하지 못했습니다');
    expect(d.window.document.getElementById('studentIndividualScheduleStatus').textContent).toContain('capacity full');
    form.dispatchEvent(new d.window.Event('submit', { cancelable: true }));
    await view.whenIdle();
    expect(save).toHaveBeenLastCalledWith(SB, expect.objectContaining({ expectedRevision: 2, mode: 'basic', effectiveFrom: '2026-12-07' }));
    expect(d.window.document.getElementById('studentIndividualScheduleStatus').textContent).toContain('저장했습니다');
    expect(reads).toHaveBeenCalledTimes(3);
    view.clear();
    expect(d.window.document.getElementById('studentIndividualSchedule').hidden).toBe(true);
    expect(d.window.document.getElementById('studentIndividualScheduleTruth').textContent).toBe('');
  });

  it('keeps a same-student save authoritative when detail is reopened and an older read resolves later', async () => {
    const d = dom();
    const reopenRead = deferred();
    const saveCommit = deferred();
    const replacement = { ...current(SA), id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 3, slots: [
      { weekday: 2, start_time: '15:30', duration_minutes: 120 },
      { weekday: 4, start_time: '17:30', duration_minutes: 120 },
      { weekday: 5, start_time: '19:30', duration_minutes: 120 },
    ] };
    const reads = vi.fn()
      .mockResolvedValueOnce(current(SA))
      .mockImplementationOnce(() => reopenRead.promise)
      .mockResolvedValueOnce(replacement);
    const save = vi.fn(() => saveCommit.promise);
    const view = bindIndividualRecurringSchedule(d.window.document, { repository: { read: reads, save } });
    view.show({ id: SA, status: 'active' });
    await view.whenIdle();

    const form = d.window.document.getElementById('studentIndividualScheduleForm');
    form.dispatchEvent(new d.window.Event('submit', { cancelable: true }));
    view.show({ id: SA, status: 'active' });
    saveCommit.resolve({ result: 'saved', schedule: replacement });
    await flush();
    reopenRead.resolve(current(SA));
    await view.whenIdle();
    await flush();

    expect(d.window.document.getElementById('studentIndividualScheduleTruth').textContent).toContain('화 15:30');
    expect(d.window.document.getElementById('studentIndividualScheduleTruth').textContent).not.toContain('월 15:00');
    expect(d.window.document.getElementById('studentIndividualScheduleStatus').textContent).toContain('저장했습니다');
  });

  it('is placed in canonical student detail after attendance code and before 360 history, with temporary/makeup manual copy', () => {
    const html = readFileSync(resolve(import.meta.dirname, '../admin/index.html'), 'utf8');
    const code = html.indexOf('id=studentRegistryAttendanceCode');
    const schedule = html.indexOf('id=studentIndividualSchedule');
    const history = html.indexOf('id=student360');
    expect(code).toBeGreaterThan(0);
    expect(schedule).toBeGreaterThan(code);
    expect(history).toBeGreaterThan(schedule);
    expect(html.slice(schedule, history)).toMatch(/임시|보강/);
    expect(html).not.toContain('individualScheduleSection class=operations-surface');
  });
});
