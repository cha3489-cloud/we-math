import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_LINK_EMBED, AdminPopulationError, accountIdentity, partitionAccountRows,
} from '../src/portal/admin-population.js';

// The one boundary every Home destination uses to decide which learning rows (assignments,
// questions) belong to the population the canonical Home counts: the row's own profile UUID
// (student_id) and the declared registry bridge students.account_profile_id, embedded under the
// profile. Never names or phones.
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const S1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const S2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const row = (studentId, students, profile = {}) => ({ id: 'r-' + Math.random(), student_id: studentId, profiles: { name: '김학생', suspended_at: null, students, ...profile } });

describe('admin population boundary — declared account bridge', () => {
  it('embeds exactly the declared students.account_profile_id relationship and only id + is_test_data', () => {
    expect(ACCOUNT_LINK_EMBED).toBe('students!students_account_profile_id_fkey(id,is_test_data)');
  });

  it('reads identity from the profile UUID and the embedded registry link (object, one-element array or none)', () => {
    expect(accountIdentity(row(P1, { id: S1, is_test_data: false }))).toEqual({ profileId: P1, studentId: S1, isTestData: false });
    expect(accountIdentity(row(P1, [{ id: S1, is_test_data: true }]))).toEqual({ profileId: P1, studentId: S1, isTestData: true });
    expect(accountIdentity(row(P2, null))).toEqual({ profileId: P2, studentId: null, isTestData: false });
    expect(accountIdentity(row(P2, []))).toEqual({ profileId: P2, studentId: null, isTestData: false });
    // A profile relation delivered as a one-element array is the same profile.
    expect(accountIdentity({ student_id: P1, profiles: [{ name: 'x', students: null }] })).toEqual({ profileId: P1, studentId: null, isTestData: false });
  });

  it('fails closed when the identity or the link cannot be proven', () => {
    const broken = [
      null, 'row', [],
      { profiles: { students: null } }, // no profile UUID
      row('김학생', null), // a name is never an identity
      row(S1.toUpperCase(), null), // PostgreSQL renders uuid in lowercase
      { student_id: P1 }, // no profile relation
      { student_id: P1, profiles: null },
      { student_id: P1, profiles: [] },
      { student_id: P1, profiles: [{ students: null }, { students: null }] },
      { student_id: P1, profiles: { name: '김학생' } }, // link not embedded: unknown, not "unlinked"
      row(P1, undefined),
      row(P1, { id: S1 }), // flag missing
      row(P1, { id: S1, is_test_data: 'false' }),
      row(P1, { id: S1, is_test_data: null }),
      row(P1, { id: 'not-a-uuid', is_test_data: false }),
      row(P1, { is_test_data: false }),
      row(P1, [{ id: S1, is_test_data: false }, { id: S2, is_test_data: false }]), // the bridge is unique
      row(P1, 'x'),
    ];
    for (const [index, value] of broken.entries()) {
      expect(() => accountIdentity(value), String(index)).toThrow(AdminPopulationError);
    }
  });
});

describe('admin population boundary — partition', () => {
  it('splits rows into the Home population (real + unlinked) and test-linked rows, keeping order and identity', () => {
    const a = row(P1, { id: S1, is_test_data: false });
    const b = row(P2, { id: S2, is_test_data: true });
    const P3 = '33333333-3333-4333-8333-333333333333';
    const c = row(P3, null);
    const { eligible, test } = partitionAccountRows([a, b, c]);
    expect(eligible.map((entry) => entry.row)).toEqual([a, c]);
    expect(test.map((entry) => entry.row)).toEqual([b]);
    expect(eligible.map((entry) => entry.identity.profileId)).toEqual([P1, P3]);
  });

  it('rejects the whole batch when any one row is malformed (no row is silently dropped or kept)', () => {
    expect(() => partitionAccountRows([row(P1, null), row(P1, undefined)])).toThrow(AdminPopulationError);
    expect(() => partitionAccountRows('rows')).toThrow(AdminPopulationError);
    expect(partitionAccountRows([])).toEqual({ eligible: [], test: [] });
  });

  it('rejects one profile linked to two different registry students across rows (the bridge is unique)', () => {
    expect(() => partitionAccountRows([row(P1, { id: S1, is_test_data: false }), row(P1, { id: S2, is_test_data: false })])).toThrow(AdminPopulationError);
    expect(() => partitionAccountRows([row(P1, { id: S1, is_test_data: false }), row(P1, null)])).toThrow(AdminPopulationError);
    expect(() => partitionAccountRows([row(P1, { id: S1, is_test_data: false }), row(P2, { id: S1, is_test_data: false })])).toThrow(AdminPopulationError);
  });
});
