// Strict row contract for the learning destinations, applied to a whole batch before anything is
// classified or published. The classifier (adminWorkflowMeta / reviewQueue / summarizeStudentOperations)
// reads the assignment's due date, the account's suspension and the latest submission by attempt_no;
// a row that cannot prove exactly those facts could be silently dropped from, or misfiled into, a
// bucket the Home count describes. One such row makes the batch unprovable (AdminRowContractError),
// and the destination shows 확인 불가 instead of a list.
//
// Declared shapes (PostgREST, admin.js selects):
//   assignments row      plain object; id uuid (unique in the batch); student_id uuid; title string;
//                        due_at null | timestamptz; profiles: to-one (object, or a one-element array
//                        from older PostgREST) — never null (assignments.student_id is NOT NULL);
//                        submissions: to-many, always an array.
//   profile              name string | null; suspended_at null | timestamptz (selected).
//   submission           plain object; attempt_no positive safe integer, unique per assignment
//                        (unique (assignment_id, attempt_no)); status submitted | needs_revision |
//                        completed; submitted_at timestamptz;
//     kind 'review'      + id uuid (unique in the batch), body string, file_paths string[];
//     kind 'summary'     + reviewed_at null | timestamptz.
//                        Any other selected field that is present is checked by the same rules.
import { failRow, isObject, isTimestamp, isUuid } from './admin-population.js';

const SUBMISSION_STATUSES = ['submitted', 'needs_revision', 'completed'];
const KINDS = ['review', 'summary'];
const nullableTimestamp = (value) => value === null || isTimestamp(value);

function toOneProfile(value) {
  if (isObject(value)) return value;
  if (Array.isArray(value) && value.length === 1 && isObject(value[0])) return value[0];
  return failRow('profile relation');
}

function checkSubmission(submission, kind, attempts, submissionIds) {
  if (!isObject(submission)) failRow('submission row');
  const { attempt_no: attempt, status } = submission;
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempts.has(attempt)) failRow('attempt_no');
  attempts.add(attempt);
  if (!SUBMISSION_STATUSES.includes(status)) failRow('submission status');
  if (!isTimestamp(submission.submitted_at)) failRow('submitted_at');
  const requireId = kind === 'review';
  if (requireId || Object.hasOwn(submission, 'id')) {
    if (!isUuid(submission.id) || submissionIds.has(submission.id)) failRow('submission id');
    submissionIds.add(submission.id);
  }
  if (requireId || Object.hasOwn(submission, 'body')) {
    if (typeof submission.body !== 'string') failRow('submission body');
  }
  if (requireId || Object.hasOwn(submission, 'file_paths')) {
    if (!Array.isArray(submission.file_paths) || !submission.file_paths.every((path) => typeof path === 'string')) failRow('file_paths');
  }
  if (kind === 'summary' || Object.hasOwn(submission, 'reviewed_at')) {
    if (!Object.hasOwn(submission, 'reviewed_at') || !nullableTimestamp(submission.reviewed_at)) failRow('reviewed_at');
  }
}

// Open-question rows (questions table, admin.js selects):
//   both kinds   plain object; id uuid (unique); student_id uuid; profiles to-one, never null
//                (questions.student_id is NOT NULL); profile name string | null.
//   'inbox'      + category string, body string, created_at timestamptz (display order).
//   'summary'    + profile suspended_at null | timestamptz (selected; decides 학생별 현재 상태).
export function assertQuestionRows(rows, kind) {
  if (!['inbox', 'summary'].includes(kind)) failRow('kind');
  if (!Array.isArray(rows)) failRow('rows');
  const ids = new Set();
  for (const row of rows) {
    if (!isObject(row) || !isUuid(row.id) || ids.has(row.id)) failRow('question id');
    ids.add(row.id);
    if (!isUuid(row.student_id)) failRow('student_id');
    const profile = toOneProfile(row.profiles);
    if (!(profile.name === null || typeof profile.name === 'string')) failRow('profile name');
    if (kind === 'inbox') {
      if (typeof row.category !== 'string' || typeof row.body !== 'string') failRow('question text');
      if (!isTimestamp(row.created_at)) failRow('created_at');
    } else if (!Object.hasOwn(profile, 'suspended_at') || !nullableTimestamp(profile.suspended_at)) {
      failRow('suspended_at');
    }
  }
  return rows;
}

// Returns rows unchanged when every row satisfies the contract of `kind`; throws otherwise.
export function assertLearningAssignments(rows, kind) {
  if (!KINDS.includes(kind)) failRow('kind');
  if (!Array.isArray(rows)) failRow('rows');
  const assignmentIds = new Set();
  const submissionIds = new Set();
  for (const row of rows) {
    if (!isObject(row) || !isUuid(row.id) || assignmentIds.has(row.id)) failRow('assignment id');
    assignmentIds.add(row.id);
    if (!isUuid(row.student_id)) failRow('student_id');
    if (typeof row.title !== 'string') failRow('title');
    if (!Object.hasOwn(row, 'due_at') || !nullableTimestamp(row.due_at)) failRow('due_at');
    const profile = toOneProfile(row.profiles);
    if (!(profile.name === null || typeof profile.name === 'string')) failRow('profile name');
    if (!Object.hasOwn(profile, 'suspended_at') || !nullableTimestamp(profile.suspended_at)) failRow('suspended_at');
    if (!Array.isArray(row.submissions)) failRow('submissions relation');
    const attempts = new Set();
    for (const submission of row.submissions) checkSubmission(submission, kind, attempts, submissionIds);
  }
  return rows;
}
