// Strict contract for the assignment + submission rows behind 제출 검토 and the operations summary
// (후속 확인, 학생별 현재 상태, legacy Home learning numbers). A row that cannot prove the facts the
// classifier reads makes the whole batch unprovable: nothing is guessed into or out of a bucket.
import { describe, expect, it } from 'vitest';
import { AdminPopulationError } from '../src/portal/admin-population.js';
import { assertLearningAssignments } from '../src/portal/admin-learning-rows.js';
import { reviewQueue, summarizeAdminWorkflows } from '../src/portal/domain.js';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const profile = { name: '학생', suspended_at: null, students: null };
const reviewSubmission = (n, attempt, status = 'submitted') => ({
  id: uuid(9000 + n), attempt_no: attempt, status, body: '풀이', file_paths: ['a/b.png'], submitted_at: `2026-12-0${attempt}T01:00:00+00:00`,
});
const summarySubmission = (attempt, status = 'submitted', reviewed_at = null) => ({
  attempt_no: attempt, status, submitted_at: `2026-12-0${attempt}T01:00:00Z`, reviewed_at,
});
const assignment = (n, submissions = [], extra = {}) => ({
  id: uuid(n), student_id: uuid(100), title: `과제 ${n}`, due_at: null, profiles: profile, submissions, ...extra,
});
const reviewBatch = () => [
  assignment(1, [reviewSubmission(1, 1, 'needs_revision'), reviewSubmission(2, 2)]),
  assignment(2, []),
  assignment(3, [reviewSubmission(3, 1, 'completed')], { due_at: '2026-12-01T00:00:00.123456+09:00', profiles: [profile] }),
];
const summaryBatch = () => [
  assignment(1, [summarySubmission(1, 'needs_revision', '2026-12-02T00:00:00Z'), summarySubmission(2)]),
  assignment(2, [], { due_at: '2026-11-01T00:00:00Z' }),
];
const reject = (rows, kind) => expect(() => assertLearningAssignments(rows, kind)).toThrow(AdminPopulationError);

describe('assertLearningAssignments — canonical shapes pass unchanged', () => {
  it('accepts review rows (to-one profile as an object or a one-element array, empty submissions)', () => {
    const rows = reviewBatch();
    expect(assertLearningAssignments(rows, 'review')).toBe(rows);
  });
  it('accepts summary rows (reviewed_at null or a timestamp)', () => {
    const rows = summaryBatch();
    expect(assertLearningAssignments(rows, 'summary')).toBe(rows);
  });
  it('finds the latest attempt by attempt_no whatever the embed order', () => {
    const rows = [assignment(1, [reviewSubmission(2, 2), reviewSubmission(1, 1, 'needs_revision')])];
    assertLearningAssignments(rows, 'review');
    expect(reviewQueue(rows).map((entry) => entry.attempt.id)).toEqual([uuid(9002)]);
    const reversed = [assignment(1, [reviewSubmission(1, 1, 'needs_revision'), reviewSubmission(2, 2)])];
    expect(reviewQueue(reversed).map((entry) => entry.attempt.id)).toEqual([uuid(9002)]);
  });
});

describe('assertLearningAssignments — adversarial rows fail the whole batch', () => {
  const mutate = (batch, index, change) => batch.map((row, i) => (i === index ? change(row) : row));
  const cases = {
    'rows that are not an array': () => [{ rows: null }],
    'a primitive row': () => [['과제']],
    'a null row': () => [[null]],
    'a non-UUID assignment id': () => [mutate(reviewBatch(), 0, (row) => ({ ...row, id: 'as1' }))],
    'a duplicate assignment id': () => [[...reviewBatch(), reviewBatch()[1]]],
    'a missing title': () => [mutate(reviewBatch(), 1, ({ title: _t, ...row }) => row)],
    'a malformed due_at': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, due_at: '내일' }))],
    'an impossible due_at date': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, due_at: '2026-02-30T00:00:00Z' }))],
    'a null profile': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, profiles: null }))],
    'a primitive profile': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, profiles: '학생' }))],
    'two profiles for one assignment': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, profiles: [profile, profile] }))],
    'a malformed suspended_at': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, profiles: { ...profile, suspended_at: 'yes' } }))],
    'primitive submissions': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: 'submitted' }))],
    'a to-one submissions object': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: reviewSubmission(5, 1) }))],
    'null submissions': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: null }))],
    'missing submissions': () => [mutate(reviewBatch(), 1, ({ submissions: _s, ...row }) => row)],
    'a primitive submission': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: ['submitted'] }))],
    'a null submission': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [null] }))],
    'an array submission': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [[reviewSubmission(5, 1)]] }))],
    'an unknown status': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), status: 'pending' }] }))],
    'a missing attempt_no': () => [mutate(reviewBatch(), 1, (row) => { const { attempt_no: _a, ...s } = reviewSubmission(5, 1); return { ...row, submissions: [s] }; })],
    'attempt_no 0': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), attempt_no: 0 }] }))],
    'a fractional attempt_no': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), attempt_no: 1.5 }] }))],
    'a string attempt_no': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), attempt_no: '2' }] }))],
    'a duplicate attempt_no in one assignment': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [reviewSubmission(5, 1), { ...reviewSubmission(6, 1), status: 'completed' }] }))],
    'a duplicate submission id across assignments': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(1, 1) }] }))],
    'a non-UUID submission id': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), id: 'sub-1' }] }))],
    'a malformed submitted_at': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), submitted_at: '어제' }] }))],
    'a submitted_at without a zone': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), submitted_at: '2026-12-01T01:00:00' }] }))],
    'non-string file paths': () => [mutate(reviewBatch(), 1, (row) => ({ ...row, submissions: [{ ...reviewSubmission(5, 1), file_paths: [7] }] }))],
    'a malformed reviewed_at (summary)': () => [mutate(summaryBatch(), 1, (row) => ({ ...row, submissions: [summarySubmission(1, 'completed', 'done')] })), 'summary'],
    'a missing reviewed_at (summary)': () => [mutate(summaryBatch(), 1, (row) => { const { reviewed_at: _r, ...s } = summarySubmission(1); return { ...row, submissions: [s] }; }), 'summary'],
    'an unknown kind': () => [reviewBatch(), 'other'],
  };
  for (const [label, make] of Object.entries(cases)) {
    it(label, () => {
      const [rows, kind = 'review'] = make();
      reject(rows, kind);
    });
  }
});

describe('the classifier this guards really would misclassify those rows', () => {
  it('an unknown status silently leaves every bucket (why the batch must be rejected instead)', () => {
    const { counts, actionItems } = summarizeAdminWorkflows([assignment(1, [summarySubmission(1, 'pending')])]);
    expect(counts).toEqual({ principal_check: 0, submitted: 0, needs_revision: 0, overdue: 0 });
    expect(actionItems).toEqual([]);
  });
});
