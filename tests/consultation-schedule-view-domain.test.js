import { describe, expect, it } from 'vitest';
import {
  AVAILABILITY_LABELS, VIEW_VERSION, canonicalConsultationView, candidateMatchesIntent, readConsultationFragment,
  startAvailability, validCandidateSaveEnvelope,
} from '../src/portal/consultation-schedule-view.js';
import { consultationCells as cells } from './helpers/consultation-view-cells.js';

const INQ = '44444444-4444-4444-8444-444444444444';
const candidate = (extra = {}) => ({
  revision: 2, mode: 'basic', editable: true, counted: true,
  slots: [
    { weekday: 1, start_time: '15:00', end_time: '17:00' }, { weekday: 3, start_time: '17:30', end_time: '19:30' },
    { weekday: 5, start_time: '20:00', end_time: '22:00' }],
  ...extra,
});
const data = (extra = {}) => ({ version: VIEW_VERSION, cells: cells(), candidate: null, ...extra });

describe('consultation view contract', () => {
  it('accepts exactly the coarse view and the target candidate', () => {
    expect(VIEW_VERSION).toBe('consultation_schedule_view.v1');
    expect(canonicalConsultationView(data())).toMatchObject({ candidate: null });
    expect(canonicalConsultationView(data({ candidate: candidate() })).candidate).toEqual(candidate());
    expect(AVAILABILITY_LABELS).toEqual({ open: '가능', few: '마감 임박', full: '마감', unknown: '확인 불가' });
  });

  it('rejects extra, missing or malformed keys anywhere (fail closed)', () => {
    const bad = [
      null, [], 'x', { ...data(), extra: 1 }, { version: VIEW_VERSION, cells: cells() }, data({ version: 'v2' }),
      data({ cells: cells().slice(1) }), data({ cells: [...cells().slice(1), cells()[1]] }),
      data({ cells: cells().map((c, i) => (i === 0 ? { ...c, remaining: 3 } : c)) }),
      data({ cells: cells().map((c, i) => (i === 0 ? { ...c, availability: 'busy' } : c)) }),
      data({ cells: cells().map((c, i) => (i === 0 ? { ...c, weekday: '1' } : c)) }),
      data({ cells: cells().map((c, i) => (i === 0 ? { ...c, start_time: '14:30' } : c)) }),
      data({ cells: cells().map((c, i) => (i === 0 ? { ...c, student_name: '홍길동' } : c)) }),
      data({ candidate: { ...candidate(), student_name: '홍길동' } }), data({ candidate: { ...candidate(), id: INQ } }),
      data({ candidate: candidate({ revision: 0 }) }), data({ candidate: candidate({ editable: 'yes' }) }),
      data({ candidate: candidate({ mode: 'weekly' }) }),
      data({ candidate: candidate({ slots: candidate().slots.slice(1) }) }),
      data({ candidate: candidate({ slots: candidate().slots.map((s, i) => (i === 0 ? { ...s, end_time: '18:00' } : s)) }) }),
      data({ candidate: candidate({ slots: candidate().slots.map((s, i) => (i === 0 ? { ...s, label: 'x' } : s)) }) }),
    ];
    for (const value of bad) expect(canonicalConsultationView(value), JSON.stringify(value)?.slice(0, 120)).toBeNull();
  });

  it('rates a start by the worst 30-minute cell of its automatic interval; missing cells are unknown', () => {
    const view = canonicalConsultationView(data({ cells: cells({ '1@16:30': 'few', '2@15:30': 'full', '6@19:30': 'few' }) }));
    expect(startAvailability(view, 1, '15:00')).toBe('few');
    expect(startAvailability(view, 1, '17:00')).toBe('open');
    expect(startAvailability(view, 2, '15:00')).toBe('full');
    expect(startAvailability(view, 2, '16:00')).toBe('open');
    // Saturday intervals are 180 minutes: 17:00 covers 19:30, 16:00 does not.
    expect(startAvailability(view, 6, '17:00')).toBe('few');
    expect(startAvailability(view, 6, '16:00')).toBe('open');
    // Starts outside the operating window, or no view at all, are never available.
    expect(startAvailability(view, 1, '20:30')).toBe('unknown');
    expect(startAvailability(view, 7, '15:00')).toBe('unknown');
    expect(startAvailability(null, 1, '15:00')).toBe('unknown');
  });

  it('reads only #inquiry=<uuid> from the fragment', () => {
    expect(readConsultationFragment(`#inquiry=${INQ}`)).toBe(INQ);
    expect(readConsultationFragment(`#inquiry=${INQ.toUpperCase()}`)).toBe(INQ);
    for (const hash of ['', '#', `#inquiry=${INQ}&name=x`, `#id=${INQ}`, '#inquiry=not-a-uuid', `?inquiry=${INQ}`, `#inquiry= ${INQ}`, null, undefined]) {
      expect(readConsultationFragment(hash)).toBe('');
    }
  });

  it('proves a save only by the exact editable, counted candidate written by that intent', () => {
    const intent = { expected: 1, mode: 'basic', slots: [{ weekday: 5, start_time: '20:00' }, { weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:30' }] };
    const envelope = { version: VIEW_VERSION, result: 'saved', candidate: candidate() };
    expect(candidateMatchesIntent(candidate(), intent)).toBe(true);
    expect(validCandidateSaveEnvelope(envelope, intent)).toBe(true);
    expect(candidateMatchesIntent(candidate(), { ...intent, expected: 0 })).toBe(false);
    expect(candidateMatchesIntent(candidate({ counted: false }), intent)).toBe(false);
    expect(candidateMatchesIntent(candidate({ editable: false }), intent)).toBe(false);
    expect(candidateMatchesIntent(candidate(), { ...intent, slots: [...intent.slots.slice(1), { weekday: 5, start_time: '19:30' }] })).toBe(false);
    expect(candidateMatchesIntent(candidate(), { ...intent, mode: 'intensive' })).toBe(false);
    expect(validCandidateSaveEnvelope({ ...envelope, extra: 1 }, intent)).toBe(false);
    expect(validCandidateSaveEnvelope({ ...envelope, result: 'ok' }, intent)).toBe(false);
    expect(validCandidateSaveEnvelope({ ...envelope, version: 'x' }, intent)).toBe(false);
    expect(validCandidateSaveEnvelope(null, intent)).toBe(false);
  });
});
