import { describe, expect, it } from 'vitest';
import { assignmentSlots, scheduleErrorCopy, weeklyTableModel } from '../src/portal/consultation-schedule.js';

describe('consultation schedule domain', () => {
  it('validates the exact basic and intensive slot patterns and operating windows', () => {
    expect(assignmentSlots('basic', [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }])).toEqual([
      { weekday: 1, start_time: '15:00', end_time: '17:00' }, { weekday: 3, start_time: '17:30', end_time: '19:30' }, { weekday: 5, start_time: '20:00', end_time: '22:00' },
    ]);
    expect(assignmentSlots('intensive', [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '11:00' }])).toEqual([
      { weekday: 2, start_time: '15:30', end_time: '17:30' }, { weekday: 4, start_time: '19:00', end_time: '21:00' }, { weekday: 6, start_time: '11:00', end_time: '14:00' },
    ]);
    expect(() => assignmentSlots('basic', [{ weekday: 1, start_time: '15:00' }, { weekday: 1, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }])).toThrow(/서로 다른 평일 3일/);
    expect(() => assignmentSlots('intensive', [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 5, start_time: '18:00' }])).toThrow(/토요일/);
    expect(() => assignmentSlots('basic', [{ weekday: 1, start_time: '15:15' }, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }])).toThrow(/30분 단위/);
    expect(() => assignmentSlots('intensive', [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '20:30' }, { weekday: 6, start_time: '17:30' }])).toThrow(/운영 시간/);
  });

  it('builds all 30-minute weekly rows and marks every current-target interval', () => {
    const occupancy = [{ weekday: 1, start_time: '15:00', confirmed: 2, tentative: 1, remaining: 3, mix: [{ label: '중2 · 공통수학 · 함수', count: 3 }] }];
    const model = weeklyTableModel(occupancy, [{ weekday: 1, start_time: '15:00', end_time: '17:00' }]);
    expect(model.times[0]).toBe('11:00');
    expect(model.times.at(-1)).toBe('21:30');
    expect(model.cell(1, '15:00')).toMatchObject({ confirmed: 2, tentative: 1, remaining: 3, current: true, mixText: '중2 · 공통수학 · 함수 3' });
    expect(model.cell(1, '16:30').current).toBe(true);
    expect(model.cell(1, '17:00').current).toBe(false);
    expect(model.cell(2, '11:00').open).toBe(false);
    expect(model.cell(6, '11:00').open).toBe(true);
  });

  it('maps capacity, conflict and permission failures without hiding unknown errors', () => {
    expect(scheduleErrorCopy({ message: 'schedule capacity exceeded' })).toContain('정원 6명');
    expect(scheduleErrorCopy({ message: 'schedule assignment changed' })).toContain('다른 관리자');
    expect(scheduleErrorCopy({ message: 'course mix review required' })).toContain('과정 구성');
    expect(scheduleErrorCopy({ message: 'custom failure' })).toBe('custom failure');
  });
});
