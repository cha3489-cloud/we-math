import { describe, expect, it } from 'vitest';
import {
  assignmentSlots, scheduleErrorCopy, weeklyTableModel,
  slotDuration, isStartAllowed, slotRange, slotLabel, toggleDraftSlot, draftComplete, draftProgress,
  reconcileDraftForMode, intervalMinRemaining, slotPayload, canonicalOccupancy, validSaveEnvelope, assignmentMatchesIntent,
  canonicalPlanner,
} from '../src/portal/consultation-schedule.js';
import { occupancyGrid as grid } from './helpers/schedule-occupancy-grid.js';

// Planner identities are UUID database columns: deterministic canonical UUID fixtures.
const I1 = '1000000a-0000-4000-8000-000000000001';
const I2 = '1000000b-0000-4000-8000-000000000002';
const I9 = '1000000c-0000-4000-8000-000000000009';
const A1 = '2000000a-0000-4000-8000-000000000001';
const A2 = '2000000b-0000-4000-8000-000000000002';
const A8 = '2000000c-0000-4000-8000-000000000008';
const A9 = '2000000d-0000-4000-8000-000000000009';

describe('학습시간 시작시간 자동 구간 (학생 + 시작시간만)', () => {
  it('derives duration from the weekday only: weekdays 120, Saturday 180', () => {
    for (const weekday of [1, 2, 3, 4, 5]) expect(slotDuration(weekday)).toBe(120);
    expect(slotDuration(6)).toBe(180);
    expect(slotDuration(7)).toBeNull();
    expect(slotRange(1, '15:00')).toEqual({ weekday: 1, start_time: '15:00', end_time: '17:00' });
    expect(slotRange(6, '11:00')).toEqual({ weekday: 6, start_time: '11:00', end_time: '14:00' });
    expect(slotLabel({ weekday: 1, start_time: '15:00' })).toBe('월 15:00 → 17:00');
    expect(slotLabel({ weekday: 6, start_time: '11:00' })).toBe('토 11:00 → 14:00');
  });

  it('allows only 30-minute starts whose automatic interval ends inside operating hours', () => {
    expect(isStartAllowed(1, '15:00')).toBe(true);
    expect(isStartAllowed(1, '20:00')).toBe(true);
    expect(isStartAllowed(1, '20:30')).toBe(false);
    expect(isStartAllowed(5, '21:30')).toBe(false);
    expect(isStartAllowed(1, '14:30')).toBe(false);
    expect(isStartAllowed(6, '11:00')).toBe(true);
    expect(isStartAllowed(6, '17:00')).toBe(true);
    expect(isStartAllowed(6, '17:30')).toBe(false);
    expect(isStartAllowed(6, '10:30')).toBe(false);
    expect(isStartAllowed(7, '15:00')).toBe(false);
    expect(isStartAllowed(1, '15:15')).toBe(false);
  });

  it('toggles, moves and rejects starts according to the exact basic pattern', () => {
    let result = toggleDraftSlot('basic', [], 1, '15:00');
    expect(result).toEqual({ slots: [{ weekday: 1, start_time: '15:00' }], error: '' });
    result = toggleDraftSlot('basic', result.slots, 3, '17:00');
    result = toggleDraftSlot('basic', result.slots, 5, '20:00');
    expect(result.slots.map((s) => s.weekday)).toEqual([1, 3, 5]);
    expect(draftComplete('basic', result.slots)).toBe(true);
    // Same weekday, different start → move (edit), never a duplicate weekday.
    const moved = toggleDraftSlot('basic', result.slots, 1, '16:00');
    expect(moved.slots).toEqual([{ weekday: 1, start_time: '16:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }]);
    // Same start → remove.
    expect(toggleDraftSlot('basic', moved.slots, 3, '17:00').slots.map((s) => s.weekday)).toEqual([1, 5]);
    // A fourth weekday and Saturday are rejected with a reason; slots are unchanged.
    const fourth = toggleDraftSlot('basic', moved.slots, 2, '15:00');
    expect(fourth.slots).toBe(moved.slots);
    expect(fourth.error).toMatch(/평일 3일/);
    expect(toggleDraftSlot('basic', [], 6, '11:00').error).toMatch(/토요일/);
    expect(toggleDraftSlot('basic', [], 1, '20:30').error).toMatch(/운영 종료/);
  });

  it('enforces the intensive pattern of two weekdays plus one Saturday', () => {
    let slots = toggleDraftSlot('intensive', [], 2, '15:30').slots;
    slots = toggleDraftSlot('intensive', slots, 6, '11:00').slots;
    expect(draftComplete('intensive', slots)).toBe(false);
    expect(draftProgress('intensive', slots)).toBe('평일 1일 더 선택하세요.');
    slots = toggleDraftSlot('intensive', slots, 4, '19:00').slots;
    expect(draftComplete('intensive', slots)).toBe(true);
    expect(draftProgress('intensive', slots)).toBe('');
    expect(toggleDraftSlot('intensive', slots, 5, '15:00').error).toMatch(/평일 2일/);
    expect(toggleDraftSlot('intensive', slots, 6, '13:00').slots.find((s) => s.weekday === 6).start_time).toBe('13:00');
    expect(draftProgress('basic', [])).toBe('평일 3일 더 선택하세요.');
    expect(draftProgress('intensive', [])).toBe('평일 2일, 토요일 1일 더 선택하세요.');
  });

  it('keeps only the valid subset when the mode changes and reports what was released', () => {
    const basic = [{ weekday: 1, start_time: '15:00' }, { weekday: 3, start_time: '17:00' }, { weekday: 5, start_time: '20:00' }];
    const toIntensive = reconcileDraftForMode('intensive', basic);
    expect(toIntensive.slots).toEqual(basic.slice(0, 2));
    expect(toIntensive.released).toEqual([{ weekday: 5, start_time: '20:00' }]);
    expect(draftComplete('intensive', toIntensive.slots)).toBe(false);
    const intensive = [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '11:00' }];
    const toBasic = reconcileDraftForMode('basic', intensive);
    expect(toBasic.slots).toEqual(intensive.slice(0, 2));
    expect(toBasic.released).toEqual([{ weekday: 6, start_time: '11:00' }]);
    expect(reconcileDraftForMode('basic', basic)).toEqual({ slots: basic, released: [] });
  });

  it('computes the minimum remaining seats across the whole automatic interval', () => {
    const occupancy = grid([
      [1, '15:00', 2, 0], [1, '15:30', 4, 0], [1, '16:00', 1, 0], [1, '16:30', 3, 0],
      [1, '17:00', 6, 0],
      [6, '13:30', 5, 0],
    ]);
    expect(intervalMinRemaining(occupancy, 1, '15:00', 6)).toBe(2);
    expect(intervalMinRemaining(occupancy, 1, '15:30', 6)).toBe(0);
    expect(intervalMinRemaining(occupancy, 6, '11:00', 6)).toBe(1);
    expect(intervalMinRemaining(occupancy, 2, '15:00', 6)).toBe(6);
    expect(intervalMinRemaining(occupancy, 1, '20:30', 6)).toBeNull();
  });

  it('Phase D — fails closed (null) when any cell of the interval is absent or malformed', () => {
    const full = grid();
    expect(intervalMinRemaining(full, 2, '15:00', 6)).toBe(6);
    // Absent cells are unknown, never an empty full-capacity seat.
    expect(intervalMinRemaining([], 2, '15:00', 6)).toBeNull();
    expect(intervalMinRemaining(null, 2, '15:00', 6)).toBeNull();
    expect(intervalMinRemaining(full.filter((row) => !(row.weekday === 2 && row.start_time === '16:30')), 2, '15:00', 6)).toBeNull();
    // A malformed cell inside the interval is unknown; one outside it does not matter here.
    for (const bad of [{ confirmed: -1 }, { tentative: 1.5 }, { confirmed: '2' }, { remaining: null }, { remaining: 5 }, { mix: null }, { mix: [{ label: 3, count: 1 }] }]) {
      const occupancy = full.map((row) => (row.weekday === 2 && row.start_time === '16:00' ? { ...row, ...bad } : row));
      expect(intervalMinRemaining(occupancy, 2, '15:00', 6), JSON.stringify(bad)).toBeNull();
      expect(intervalMinRemaining(occupancy, 2, '17:00', 6), JSON.stringify(bad)).toBe(6);
    }
  });

  it('Phase D — accepts only the complete unique canonical occupancy grid', () => {
    const full = grid();
    expect(full).toHaveLength(88);
    expect(canonicalOccupancy(full, 6)).toBeInstanceOf(Map);
    expect(canonicalOccupancy(full, 6).size).toBe(88);
    const without = (weekday, time) => full.filter((row) => !(row.weekday === weekday && row.start_time === time));
    const cases = {
      'not an array': null,
      empty: [],
      'missing weekday cell': without(3, '21:30'),
      'missing saturday cell': without(6, '19:30'),
      duplicate: [...without(1, '15:00'), full[1], full[1]],
      'extra duplicate': [...full, full[0]],
      'out-of-grid weekday': [...full, { ...full[0], weekday: 7 }],
      'out-of-grid early': [...without(1, '15:00'), { ...full[0], start_time: '14:30' }],
      'out-of-grid saturday close': [...without(6, '19:30'), { ...full.at(-1), start_time: '20:00' }],
      'out-of-grid weekday close': [...full, { ...full[0], start_time: '22:00' }],
      'non-object row': [...without(1, '15:00'), null],
      'string weekday': full.map((row, index) => (index === 0 ? { ...row, weekday: '1' } : row)),
      'negative count': full.map((row, index) => (index === 0 ? { ...row, confirmed: -1, remaining: 6 } : row)),
      'fractional count': full.map((row, index) => (index === 0 ? { ...row, tentative: 0.5 } : row)),
      'inconsistent remaining': full.map((row, index) => (index === 0 ? { ...row, remaining: 4 } : row)),
      'missing mix': full.map((row, index) => (index === 0 ? { ...row, mix: undefined } : row)),
      'malformed mix entry': full.map((row, index) => (index === 0 ? { ...row, mix: [null] } : row)),
    };
    for (const [label, occupancy] of Object.entries(cases)) expect(canonicalOccupancy(occupancy, 6), label).toBeNull();
    // Overbooked cells are reported by the server with remaining clamped at 0.
    expect(canonicalOccupancy(grid([[1, '15:00', 6, 1]]), 6)).toBeInstanceOf(Map);
  });

  // The normalized payload the admin client submits (captureDraft) and the server's echo of it:
  // admin_save_schedule_assignment returns to_jsonb(row) || {slots: p_slots} (no end_time), while
  // admin_schedule_planner lists the stored slots with their derived end_time.
  const intent = () => ({
    inquiry: I1, expected: 1, course: '중2 수학', unit: '함수', mode: 'intensive', status: 'consulting', reviewed: true,
    slots: [{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '11:00' }],
  });
  const echoed = (overrides = {}) => ({
    id: A1, inquiry_id: I1, course_title: '중2 수학', unit_title: '함수', mode: 'intensive', status: 'consulting',
    mix_reviewed: true, revision: 2, slots: intent().slots, ...overrides,
  });
  const stored = (overrides = {}) => echoed({
    slots: [
      { weekday: 2, start_time: '15:30', end_time: '17:30' }, { weekday: 4, start_time: '19:00', end_time: '21:00' },
      { weekday: 6, start_time: '11:00', end_time: '14:00' },
    ],
    ...overrides,
  });
  const contradictions = () => ({
    'other inquiry': { inquiry_id: I2 },
    'no assignment id': { id: '' },
    'numeric assignment id': { id: 7 },
    'revision unchanged': { revision: 1 },
    'revision skipped ahead': { revision: 3 },
    'string revision': { revision: '2' },
    'other course': { course_title: '중3 수학' },
    'untrimmed course': { course_title: ' 중2 수학' },
    'other unit': { unit_title: '방정식' },
    'other mode': { mode: 'basic' },
    'other status': { status: 'trial' },
    'other mix_reviewed': { mix_reviewed: false },
    'missing mix_reviewed': { mix_reviewed: undefined },
    'missing slots': { slots: undefined },
    'missing slot': { slots: intent().slots.slice(0, 2) },
    'extra slot': { slots: [...intent().slots, { weekday: 1, start_time: '15:00' }] },
    'duplicate slot': { slots: [intent().slots[0], intent().slots[0], intent().slots[2]] },
    'moved start': { slots: [{ weekday: 2, start_time: '16:00' }, ...intent().slots.slice(1)] },
    'moved weekday': { slots: [{ weekday: 3, start_time: '15:30' }, ...intent().slots.slice(1)] },
    'string weekday': { slots: [{ weekday: '2', start_time: '15:30' }, ...intent().slots.slice(1)] },
    'null slot': { slots: [null, ...intent().slots.slice(1)] },
    'wrong derived end': { slots: [{ weekday: 2, start_time: '15:30', end_time: '18:30' }, ...intent().slots.slice(1)] },
    'saturday as weekday duration': { slots: [...intent().slots.slice(0, 2), { weekday: 6, start_time: '11:00', end_time: '13:00' }] },
  });

  it('Phase E — accepts a save envelope only when it echoes the full submitted intent', () => {
    const ok = { result: 'saved', assignment: echoed(), occupancy: grid() };
    expect(validSaveEnvelope(ok, intent(), 6)).toBe(true);
    // Order-insensitive slots; an echoed end_time, when present, must be the derived one.
    expect(validSaveEnvelope({ ...ok, assignment: echoed({ slots: [...intent().slots].reverse() }) }, intent(), 6)).toBe(true);
    expect(validSaveEnvelope({ ...ok, assignment: stored() }, intent(), 6)).toBe(true);
    // A new assignment (expected 0) must come back at revision 1.
    expect(validSaveEnvelope({ ...ok, assignment: echoed({ revision: 1 }) }, { ...intent(), expected: 0 }, 6)).toBe(true);
    for (const [label, data] of Object.entries({
      null: null, string: 'saved', 'no result': { ...ok, result: undefined }, 'other result': { ...ok, result: 'queued' },
      'no assignment': { ...ok, assignment: null },
      'no occupancy': { ...ok, occupancy: undefined }, 'partial occupancy': { ...ok, occupancy: grid().slice(1) },
      ...Object.fromEntries(Object.entries(contradictions()).map(([key, overrides]) => [key, { ...ok, assignment: echoed(overrides) }])),
    })) expect(validSaveEnvelope(data, intent(), 6), label).toBe(false);
    // No intent (or a bare inquiry id) can never prove a save.
    expect(validSaveEnvelope(ok, I1, 6)).toBe(false);
    expect(validSaveEnvelope(ok, null, 6)).toBe(false);
  });

  it('Phase E — matches a canonical planner assignment against the submitted intent', () => {
    expect(assignmentMatchesIntent(stored(), intent())).toBe(true);
    expect(assignmentMatchesIntent(stored({ slots: [...stored().slots].reverse() }), intent())).toBe(true);
    // The planner always reports stored end times; a slot without one proves nothing.
    expect(assignmentMatchesIntent(echoed(), intent())).toBe(false);
    expect(assignmentMatchesIntent(null, intent())).toBe(false);
    expect(assignmentMatchesIntent(stored(), null)).toBe(false);
    // Same contradictions in planner form: every slot carries its own derived end_time.
    const withEnd = (slot) => (slot && typeof slot === 'object' && !slot.end_time
      ? { ...slot, end_time: slotRange(Number(slot.weekday), slot.start_time).end_time } : slot);
    for (const [label, overrides] of Object.entries(contradictions())) {
      const planner = Array.isArray(overrides.slots) ? { ...overrides, slots: overrides.slots.map(withEnd) } : overrides;
      expect(assignmentMatchesIntent(stored(planner), intent()), label).toBe(false);
    }
  });

  // ── Phase F: the planner response is a hostile / mixed-version boundary ─────────
  const plannerInquiry = (overrides = {}) => ({ id: I1, student_name: '가학생', grade: '중2', state: 'consulted', converted_student_id: null, ...overrides });
  const plannerData = (overrides = {}) => ({
    capacity: 6, occupancy: grid(),
    inquiries: [plannerInquiry(), plannerInquiry({ id: I2, student_name: '나학생', grade: '고1', state: 'decision_pending' })],
    assignments: [stored({ id: A1, revision: 2 })],
    ...overrides,
  });

  it('Phase F — accepts a fully valid planner and indexes exactly one assignment per inquiry', () => {
    const planner = canonicalPlanner(plannerData());
    expect(planner).not.toBeNull();
    expect(planner.capacity).toBe(6);
    expect(planner.inquiries.map((row) => row.id)).toEqual([I1, I2]);
    expect(planner.assignmentFor(I1)).toMatchObject({ id: A1, inquiry_id: I1, revision: 2 });
    expect(planner.assignmentFor(I2)).toBeNull();
    expect(planner.assignmentFor('nope')).toBeNull();
    // UUID identity is case-insensitive: a mixed-case FK still belongs to the same inquiry.
    const mixed = canonicalPlanner(plannerData({ assignments: [stored({ inquiry_id: I1.toUpperCase() })] }));
    expect(mixed?.assignmentFor(I1)).toMatchObject({ id: A1 });
    expect(mixed?.assignmentFor(I1.toUpperCase())).toMatchObject({ id: A1 });
    // Optional display fields the live RPC may omit or null out.
    expect(canonicalPlanner(plannerData({ inquiries: [plannerInquiry({ grade: null, state: undefined, converted_student_id: undefined })] }))).not.toBeNull();
  });

  it('Phase F — accepts an empty planner as truly empty', () => {
    const planner = canonicalPlanner(plannerData({ inquiries: [], assignments: [] }));
    expect(planner).not.toBeNull();
    expect(planner.inquiries).toEqual([]);
    expect(planner.assignmentFor(I1)).toBeNull();
  });

  it('Phase F — keeps a well-formed assignment of an inquiry outside the planner scope out of every lookup', () => {
    // admin_schedule_planner lists all assignments but only consulted/decision_pending inquiries, so an
    // assignment whose inquiry was enrolled or closed is a legitimate row with no inquiry in the response.
    const planner = canonicalPlanner(plannerData({
      assignments: [stored({ id: A1, revision: 2 }), stored({ id: A9, inquiry_id: I9, revision: 1 })],
    }));
    expect(planner).not.toBeNull();
    expect(planner.assignmentFor(I9)).toBeNull();
    expect(planner.inquiries.map((row) => row.id)).toEqual([I1, I2]);
  });

  it('Phase F — rejects every malformed, duplicate or ambiguous planner form', () => {
    const valid = stored({ id: A1, revision: 2 });
    const contradictory = stored({ id: A2, revision: 7, unit_title: '방정식' });
    const slot = (index, overrides) => valid.slots.map((row, i) => (i === index ? { ...row, ...overrides } : row));
    const variants = {
      null: null, array: [], string: 'planner',
      'inquiries missing': plannerData({ inquiries: undefined }),
      'inquiries object': plannerData({ inquiries: { 0: plannerInquiry() } }),
      'assignments missing': plannerData({ assignments: undefined }),
      'assignments object': plannerData({ assignments: { 0: valid } }),
      'capacity string': plannerData({ capacity: '6' }),
      'capacity zero': plannerData({ capacity: 0 }),
      'partial occupancy': plannerData({ occupancy: grid().slice(1) }),
      'null inquiry row': plannerData({ inquiries: [plannerInquiry(), null] }),
      'array inquiry row': plannerData({ inquiries: [plannerInquiry(), [I2]] }),
      'inquiry id missing': plannerData({ inquiries: [plannerInquiry({ id: undefined })] , assignments: [] }),
      'inquiry id empty': plannerData({ inquiries: [plannerInquiry({ id: '' })], assignments: [] }),
      'inquiry id number': plannerData({ inquiries: [plannerInquiry({ id: 1 })], assignments: [] }),
      'inquiry name number': plannerData({ inquiries: [plannerInquiry({ student_name: 7 })] }),
      'inquiry grade object': plannerData({ inquiries: [plannerInquiry({ grade: {} })] }),
      'inquiry converted id empty': plannerData({ inquiries: [plannerInquiry({ converted_student_id: '' })] }),
      'inquiry converted id number': plannerData({ inquiries: [plannerInquiry({ converted_student_id: 3 })] }),
      'inquiry converted id non-uuid': plannerData({ inquiries: [plannerInquiry({ converted_student_id: 'student-1' })] }),
      'inquiry converted id padded uuid': plannerData({ inquiries: [plannerInquiry({ converted_student_id: ` ${I9}` })] }),
      'duplicate inquiry (normal first, contradictory second)': plannerData({
        inquiries: [plannerInquiry(), plannerInquiry({ student_name: '다른학생', converted_student_id: 's9' })],
      }),
      'case-variant duplicate inquiry': plannerData({ inquiries: [plannerInquiry(), plannerInquiry({ id: I1.toUpperCase() })] }),
      'null assignment row': plannerData({ assignments: [valid, null] }),
      'array assignment row': plannerData({ assignments: [valid, []] }),
      'assignment id missing': plannerData({ assignments: [{ ...valid, id: undefined }] }),
      'assignment id empty': plannerData({ assignments: [{ ...valid, id: '' }] }),
      'assignment id number': plannerData({ assignments: [{ ...valid, id: 1 }] }),
      'duplicate assignment id': plannerData({ assignments: [valid, { ...valid, inquiry_id: I2 }] }),
      'case-variant duplicate assignment id': plannerData({ assignments: [valid, { ...valid, id: A1.toUpperCase(), inquiry_id: I2 }] }),
      'duplicate assignment inquiry (normal first, contradictory second)': plannerData({ assignments: [valid, contradictory] }),
      'case-variant duplicate assignment inquiry': plannerData({ assignments: [valid, { ...contradictory, inquiry_id: I1.toUpperCase() }] }),
      'duplicate assignment inquiry outside scope': plannerData({
        assignments: [valid, stored({ id: A8, inquiry_id: I9 }), stored({ id: A9, inquiry_id: I9 })],
      }),
      'assignment inquiry missing': plannerData({ assignments: [{ ...valid, inquiry_id: undefined }] }),
      'assignment inquiry null': plannerData({ assignments: [{ ...valid, inquiry_id: null }] }),
      'assignment inquiry empty': plannerData({ assignments: [{ ...valid, inquiry_id: '' }] }),
      'assignment inquiry number': plannerData({ assignments: [{ ...valid, inquiry_id: 1 }] }),
      'revision zero': plannerData({ assignments: [{ ...valid, revision: 0 }] }),
      'revision string': plannerData({ assignments: [{ ...valid, revision: '2' }] }),
      'mode unknown': plannerData({ assignments: [{ ...valid, mode: 'weekly' }] }),
      'status unknown': plannerData({ assignments: [{ ...valid, status: 'done' }] }),
      'course not string': plannerData({ assignments: [{ ...valid, course_title: null }] }),
      'unit not string': plannerData({ assignments: [{ ...valid, unit_title: 3 }] }),
      'mix_reviewed not boolean': plannerData({ assignments: [{ ...valid, mix_reviewed: 'true' }] }),
      'slots missing': plannerData({ assignments: [{ ...valid, slots: undefined }] }),
      'slot null': plannerData({ assignments: [{ ...valid, slots: [null, ...valid.slots.slice(1)] }] }),
      'slot weekday string': plannerData({ assignments: [{ ...valid, slots: slot(0, { weekday: '1' }) }] }),
      'slot weekday sunday': plannerData({ assignments: [{ ...valid, slots: slot(0, { weekday: 7 }) }] }),
      'slot weekday duplicate': plannerData({ assignments: [{ ...valid, slots: slot(1, { weekday: valid.slots[0].weekday }) }] }),
      'slot start malformed': plannerData({ assignments: [{ ...valid, slots: slot(0, { start_time: '3pm' }) }] }),
      'slot end missing': plannerData({ assignments: [{ ...valid, slots: slot(0, { end_time: undefined }) }] }),
      'slot end before start': plannerData({ assignments: [{ ...valid, slots: slot(0, { end_time: '14:00' }) }] }),
    };
    for (const [label, data] of Object.entries(variants)) expect(canonicalPlanner(data), label).toBeNull();
  });

  // ── Phase H: planner rows must be valid in the actual schedule domain ─────────────
  it('Phase H — requires canonical UUID inquiry, assignment and foreign-key ids (never trim-and-accept)', () => {
    const valid = stored({ id: A1, revision: 2 });
    const bad = {
      padded: ` ${I1}`, trailing: `${I1}\n`, short: 'i1', 'no dashes': I1.replaceAll('-', ''),
      'non-hex': '1000000g-0000-4000-8000-000000000001', braces: `{${I1}}`, 'too long': `${I1}0`,
    };
    for (const [label, id] of Object.entries(bad)) {
      expect(canonicalPlanner(plannerData({ inquiries: [plannerInquiry({ id })], assignments: [] })), `inquiry ${label}`).toBeNull();
      expect(canonicalPlanner(plannerData({ assignments: [{ ...valid, id }] })), `assignment ${label}`).toBeNull();
      expect(canonicalPlanner(plannerData({ assignments: [{ ...valid, inquiry_id: id }] })), `assignment inquiry ${label}`).toBeNull();
    }
    // Case-insensitive hex is still the canonical UUID syntax.
    const upper = canonicalPlanner(plannerData({
      inquiries: [plannerInquiry({ id: I1.toUpperCase() })], assignments: [{ ...valid, id: A1.toUpperCase(), inquiry_id: I1.toUpperCase() }],
    }));
    expect(upper).not.toBeNull();
    expect(upper.assignmentFor(I1.toUpperCase())).toMatchObject({ id: A1.toUpperCase() });
  });

  const slotRows = (rows) => rows.map(([weekday, start, end]) => ({ weekday, start_time: start, end_time: end }));
  const BASIC = slotRows([[1, '15:00', '17:00'], [3, '17:30', '19:30'], [5, '20:00', '22:00']]);
  const INTENSIVE = slotRows([[2, '15:30', '17:30'], [4, '19:00', '21:00'], [6, '11:00', '14:00']]);
  const basicRow = (overrides = {}) => stored({ id: A1, revision: 2, mode: 'basic', slots: BASIC, ...overrides });
  const intensiveRow = (overrides = {}) => stored({ id: A1, revision: 2, mode: 'intensive', slots: INTENSIVE, ...overrides });
  const swap = (rows, index, slot) => rows.map((row, i) => (i === index ? slot : row));
  const domainInvalid = {
    'weekday 30-minute duration': intensiveRow({ slots: swap(INTENSIVE, 0, { weekday: 2, start_time: '15:30', end_time: '16:00' }) }),
    'weekday 01:00–03:00 outside hours': intensiveRow({ slots: swap(INTENSIVE, 0, { weekday: 2, start_time: '01:00', end_time: '03:00' }) }),
    'basic containing Saturday (180)': basicRow({ slots: swap(BASIC, 2, { weekday: 6, start_time: '11:00', end_time: '14:00' }) }),
    'basic containing Saturday (120)': basicRow({ slots: swap(BASIC, 2, { weekday: 6, start_time: '11:00', end_time: '13:00' }) }),
    'intensive missing Saturday': intensiveRow({ slots: swap(INTENSIVE, 2, { weekday: 5, start_time: '15:00', end_time: '17:00' }) }),
    'intensive one weekday + Saturday': intensiveRow({ slots: INTENSIVE.slice(1) }),
    'intensive three weekdays + Saturday': intensiveRow({ slots: [{ weekday: 1, start_time: '15:00', end_time: '17:00' }, ...INTENSIVE] }),
    'intensive two Saturdays-worth (Sat only once allowed)': intensiveRow({ slots: [...INTENSIVE, { weekday: 6, start_time: '15:00', end_time: '18:00' }] }),
    'Saturday 120-minute duration': intensiveRow({ slots: swap(INTENSIVE, 2, { weekday: 6, start_time: '11:00', end_time: '13:00' }) }),
    'non-30-minute weekday start': intensiveRow({ slots: swap(INTENSIVE, 0, { weekday: 2, start_time: '15:15', end_time: '17:15' }) }),
    'non-30-minute Saturday start': intensiveRow({ slots: swap(INTENSIVE, 2, { weekday: 6, start_time: '11:10', end_time: '14:10' }) }),
    'basic missing slot': basicRow({ slots: BASIC.slice(0, 2) }),
    'basic extra slot': basicRow({ slots: [...BASIC, { weekday: 2, start_time: '15:00', end_time: '17:00' }] }),
    'basic no slots': basicRow({ slots: [] }),
    'malformed start (seconds)': basicRow({ slots: swap(BASIC, 0, { weekday: 1, start_time: '15:00:00', end_time: '17:00' }) }),
    'malformed end (single digit)': basicRow({ slots: swap(BASIC, 0, { weekday: 1, start_time: '15:00', end_time: '17:0' }) }),
    'non-canonical minute 15:90': basicRow({ slots: swap(BASIC, 0, { weekday: 1, start_time: '15:90', end_time: '17:30' }) }),
    'wrong derived weekday end (180)': basicRow({ slots: swap(BASIC, 0, { weekday: 1, start_time: '15:00', end_time: '18:00' }) }),
    'weekday start before 15:00': basicRow({ slots: swap(BASIC, 0, { weekday: 1, start_time: '14:30', end_time: '16:30' }) }),
    'weekday end after 22:00': basicRow({ slots: swap(BASIC, 2, { weekday: 5, start_time: '20:30', end_time: '22:30' }) }),
    'Saturday start before 11:00': intensiveRow({ slots: swap(INTENSIVE, 2, { weekday: 6, start_time: '10:30', end_time: '13:30' }) }),
    'Saturday end after 20:00': intensiveRow({ slots: swap(INTENSIVE, 2, { weekday: 6, start_time: '17:30', end_time: '20:30' }) }),
    'Sunday (0)': basicRow({ slots: swap(BASIC, 0, { weekday: 0, start_time: '15:00', end_time: '17:00' }) }),
    'Sunday (7)': basicRow({ slots: swap(BASIC, 0, { weekday: 7, start_time: '15:00', end_time: '17:00' }) }),
    'fractional weekday': basicRow({ slots: swap(BASIC, 0, { weekday: 1.5, start_time: '15:00', end_time: '17:00' }) }),
    'duplicate weekday/start pair': basicRow({ slots: [BASIC[0], BASIC[0], BASIC[2]] }),
    'duplicate weekday, different start': basicRow({ slots: [BASIC[0], { weekday: 1, start_time: '18:00', end_time: '20:00' }, BASIC[2]] }),
    'array slot': basicRow({ slots: [[1, '15:00', '17:00'], ...BASIC.slice(1)] }),
  };

  it.each(Object.entries(domainInvalid))('Phase H — rejects a domain-invalid planner assignment: %s', (_label, row) => {
    expect(canonicalPlanner(plannerData({ assignments: [row] }))).toBeNull();
  });

  it.each(Object.entries(domainInvalid))('Phase H — rejects a domain-invalid omitted (converted) assignment: %s', (_label, row) => {
    // The inquiry is outside the planner scope; the row must still be domain-valid before it is filtered.
    const omitted = { ...row, id: A9, inquiry_id: I9 };
    expect(canonicalPlanner(plannerData({ assignments: [stored({ id: A1, revision: 2 }), omitted] }))).toBeNull();
  });

  it('Phase H — rejects an omitted assignment with a non-canonical id or unknown mode/status', () => {
    const omitted = stored({ id: A9, inquiry_id: I9, revision: 1 });
    for (const [label, row] of Object.entries({
      'padded id': { ...omitted, id: ` ${A9}` }, 'padded inquiry id': { ...omitted, inquiry_id: `${I9} ` },
      'mode unknown': { ...omitted, mode: 'weekly' }, 'status unknown': { ...omitted, status: 'enrolled' },
    })) expect(canonicalPlanner(plannerData({ assignments: [row] })), label).toBeNull();
  });

  it('Phase H — accepts valid basic, valid intensive and valid omitted assignments', () => {
    const planner = canonicalPlanner(plannerData({
      assignments: [
        basicRow(), intensiveRow({ id: A2, inquiry_id: I2, revision: 1 }),
        basicRow({ id: A9, inquiry_id: I9, revision: 4, status: 'ended', mix_reviewed: false }),
      ],
    }));
    expect(planner).not.toBeNull();
    expect(planner.assignmentFor(I1)).toMatchObject({ id: A1, mode: 'basic' });
    expect(planner.assignmentFor(I2)).toMatchObject({ id: A2, mode: 'intensive' });
    // The valid omitted assignment is accepted but filtered from every lookup.
    expect(planner.assignmentFor(I9)).toBeNull();
    // Slot order is not part of the contract; window edges are inclusive.
    const edges = slotRows([[6, '17:00', '20:00'], [5, '20:00', '22:00'], [1, '15:00', '17:00']]);
    expect(canonicalPlanner(plannerData({ assignments: [intensiveRow({ slots: edges })] }))).not.toBeNull();
  });

  it('Phase H — the shared slot domain rejects non-canonical submitted intents too', () => {
    // assignmentSlots (save intents) and canonicalPlanner share one domain policy.
    const basic = (first) => [first, { weekday: 3, start_time: '17:30' }, { weekday: 5, start_time: '20:00' }];
    expect(() => assignmentSlots('basic', basic({ weekday: 1.5, start_time: '15:00' }))).toThrow();
    expect(() => assignmentSlots('basic', basic({ weekday: 1, start_time: '15:90' }))).toThrow();
    expect(() => assignmentSlots('basic', basic({ weekday: 1, start_time: '15:00:00' }))).toThrow();
    expect(() => assignmentSlots('basic', basic(null))).toThrow();
    expect(assignmentSlots('basic', basic({ weekday: 1, start_time: '15:00' }))[0]).toEqual({ weekday: 1, start_time: '15:00', end_time: '17:00' });
  });

  it('Phase D — never reports a missing cell as empty in the weekly model', () => {
    const model = weeklyTableModel([], []);
    expect(model.cell(1, '15:00')).toMatchObject({ open: true, confirmed: null, tentative: null, remaining: null });
  });

  it('excludes only the edited student\'s own canonical seat, and only from overlapping cells', () => {
    const row = (weekday, time, confirmed, tentative) => ({ weekday, start_time: time, confirmed, tentative, remaining: Math.max(0, 6 - confirmed - tentative), mix: [] });
    const occupancy = grid().filter((cell) => cell.weekday > 3).concat([
      // Mon 15:00–17:00 is full, and that includes the edited student's own current slot.
      row(1, '15:00', 5, 1), row(1, '15:30', 5, 1), row(1, '16:00', 5, 1), row(1, '16:30', 5, 1),
      row(1, '17:00', 3, 1), row(1, '17:30', 3, 0),
      // Tue 15:00–17:00 is full with other students only.
      row(2, '15:00', 5, 1), row(2, '15:30', 5, 1), row(2, '16:00', 5, 1), row(2, '16:30', 5, 1),
      // Wed is overbooked (7 occupants incl. the student); the server clamps remaining to 0.
      row(3, '15:00', 6, 1), row(3, '15:30', 6, 1), row(3, '16:00', 6, 1), row(3, '16:30', 6, 1),
    ], grid().filter((cell) => cell.weekday <= 3 && !(
      (cell.weekday === 1 && cell.start_time <= '17:30') || (cell.weekday === 2 && cell.start_time <= '16:30') || (cell.weekday === 3 && cell.start_time <= '16:30')
    )));
    const own = [{ weekday: 1, start_time: '15:00', end_time: '17:00' }, { weekday: 3, start_time: '15:00', end_time: '17:00' }];
    // Current student's existing slot: their own seat is not counted against them.
    expect(intervalMinRemaining(occupancy, 1, '15:00', 6, own)).toBe(1);
    // Moving inside/over the old interval: only the overlapping cells free one seat.
    expect(intervalMinRemaining(occupancy, 1, '16:00', 6, own)).toBe(1);
    expect(intervalMinRemaining(occupancy, 1, '15:30', 6, own)).toBe(1);
    // Adjacent, non-overlapping interval (17:00–19:00): nothing is excluded.
    expect(intervalMinRemaining(occupancy, 1, '17:00', 6, own)).toBe(2);
    // Another weekday held only by other students: nothing is excluded.
    expect(intervalMinRemaining(occupancy, 2, '15:00', 6, own)).toBe(0);
    // Another student's view of the same cells (no own slots): server numbers as-is.
    expect(intervalMinRemaining(occupancy, 1, '15:00', 6)).toBe(0);
    // Overbooked: excluding one of seven still leaves the interval full.
    expect(intervalMinRemaining(occupancy, 3, '15:00', 6, own)).toBe(0);
    // Clamp: excluding a seat from a reported empty cell never exceeds capacity.
    expect(intervalMinRemaining(grid(), 1, '15:00', 6, own)).toBe(6);
    // An own slot without end_time derives its automatic interval.
    expect(intervalMinRemaining(occupancy, 1, '15:00', 6, [{ weekday: 1, start_time: '15:00' }])).toBe(1);
  });

  it('builds a stable weekday-ordered RPC payload with only weekday and start time', () => {
    expect(slotPayload('intensive', [{ weekday: 6, start_time: '11:00' }, { weekday: 4, start_time: '19:00' }, { weekday: 2, start_time: '15:30' }]))
      .toEqual([{ weekday: 2, start_time: '15:30' }, { weekday: 4, start_time: '19:00' }, { weekday: 6, start_time: '11:00' }]);
    expect(() => slotPayload('basic', [{ weekday: 1, start_time: '15:00' }])).toThrow(/평일 3일/);
  });
});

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
