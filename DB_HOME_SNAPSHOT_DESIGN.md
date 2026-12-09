# Admin Home canonical snapshot — `admin_home_snapshot_v1`

Repository-only. The migration has **not** been applied to any hosted database.

## Why

Admin Home (`src/portal/admin-home.js`) built its KPIs on the client from four requests: the
`admin_today_operations` snapshot, every assignment plus open question (keyset-paged), an exact
open-question head count, and the full student registry. The numbers were computed in the browser,
grouped "students needing action" **by display name**, and counted `is_test_data` students in the
attendance and learning numbers.

`public.admin_home_snapshot_v1()` returns all Home facts in one versioned, PII-free payload derived
in PostgreSQL. The frontend validates it fail-closed. The old loaders stay as the staged-rollout
fallback, used **only** when this exact RPC is missing.

## Source map (declared keys only)

| Metric | Source tables → join | Existing definition mirrored |
|---|---|---|
| `students_{active,paused,returning,withdrawn}` | `students.status` | registry counts in `computeHomeMetrics` |
| `sessions_today` | `class_sessions` (KST day range, not cancelled) → `attendance_records.class_session_id` → `students` | non-cancelled rows of `admin_operations_snapshot_for(day).sessions` |
| `attendance_missing_today`, `checkout_needed_today` | same + `attendance_exceptions` (unique active), `attendance_followups` (open) | `classifySessions` in `operations-dashboard.js` + `isMissingAttendance` / `isCheckoutOverdue` in `kiosk/rules.js` |
| `attendance_missing_older`, `checkout_needed_older` | `private.is_older_unresolved(r, s, day)` (no rolling cutoff) | `private.operations_queue_counts(day).unresolved_sessions` |
| `assignments_{principal_check,submitted,needs_revision,overdue}` | `assignments.student_id` → `profiles` (not suspended), latest `submissions` by `attempt_no` | `adminWorkflowMeta` / `summarizeAdminWorkflows` in `domain.js` |
| `questions_open` | `questions.status = 'open'` → `profiles` | the 질문 inbox population (every account) |
| `students_needing_action` + `needs_action_students` | distinct `profiles.id` with an action/submitted assignment or an open question on an active account | `summarizeStudentOperations`, keyed by **profile UUID** |

Registry ↔ account bridge: `students.account_profile_id` is `unique` and references `profiles(id)`,
so one profile maps to at most one student (an ambiguous mapping is impossible by schema). An
account with no registry row is counted and reported in `unlinked`. Names and phones are never used
to match anyone.

Planned exceptions: a scheduled row with an **active** exception is planned, not missing. The SQL uses
the canonical unique-active predicate (`attendance_exceptions_one_active_idx`), the same one
`operations_queue_counts` already uses. It is the same rule as the row JSON's "latest non-cancelled
exception is active": exceptions are always inserted active with an immutable `created_at := now()`,
at most one is active, and a final status never changes back. Only an exact `created_at` tie made
"latest" ambiguous. `operations_session_json` now breaks that tie the same way (active first, then
id), so the today-operations card and the Home count agree. Outside a tie nothing changes.

## Home actions and their destinations: one population

Every Home action count describes exactly the population its destination shows.

| Home action | Destination | How the destination gets the same population |
|---|---|---|
| 출석 미확인, 하원 확인 필요 | 오늘 출결 (`admin_today_operations_v1(p_as_of)`, `admin_operations_queue_page_v1(..., p_as_of)`), opened on **exactly** the `missing` / `checkout_needed` bucket | each row now carries `is_test_data`; `queues.unresolved_sessions.excluded_test` carries the test subset of every older bucket. `buildOperationsBuckets` keeps test rows out of every operational bucket (counts = all − test) and lists them in a separate **가상 테스트 (집계 제외)** bucket with the usual actions. The Home action passes its canonical `generated_at` and bucket through `navigateTo` → `switchTab` → `bindTodayOperations`; both the first page and every keyset page derive the KST day from that immutable instant, so crossing midnight cannot change the population. Direct sidebar visits, which have no Home reference instant, retain the existing current-day RPCs. |
| 제출 검토 대기 | 제출 검토 queue | Home population first; test-linked submissions listed after it, tagged 가상 테스트 · 홈 집계 제외, still reviewable |
| 원장 확인 필요, 수정 대기, 미제출 지연 | 후속 확인 (filtered) | test-linked work excluded, with a note giving how many were excluded |
| 미답변 질문 | 학생 질문 inbox | **every** open question (complete keyset scan, no display cap), Home population first, oldest first; test-linked questions after it, tagged and still answerable |
| 조치 필요한 학생 | 학생별 현재 상태 | one card per **profile UUID** (two students named 김학생 are two cards); the card's 검토 / 질문 / 과제 이력 buttons filter by that UUID (`student_id`), never by name |

The learning destinations decide membership in one place, `src/portal/admin-population.js`, using
the declared bridge embedded under each row's profile:
`profiles!…(name,…,students!students_account_profile_id_fkey(id,is_test_data))` plus the row's own
`student_id`. A row without a canonical profile UUID, or with a missing, malformed or contradictory
link, makes the whole list unprovable. The destination then shows no list and states that the
student population could not be verified (`확인 불가`), never a list that might include or drop rows.
The today-attendance split fails closed the same way. The one exception is a backend from before
this migration that sends neither the row flags nor the split: there the screen keeps its old
all-rows population, which matches the legacy Home on such a backend.

### Complete lists, strict rows

- **Complete unique-id keyset** (`collectIdKeyset`, `admin-population.js`): the open-question inbox,
  the legacy Home question count, the review queue and the operations summary read every row with
  `order('id')`, `gt('id', cursor)` and `limit(1000)` — never an offset, never a display cap. Each
  page must be an array of at most `limit` plain rows whose lowercase UUID ids strictly increase past
  the cursor (so no row is skipped or read twice); the scan ends only on an empty page, so a server
  row cap below the page size cannot truncate it. The inbox then sorts for display by `created_at`
  (exact to the microsecond) with `id` breaking an exact tie (`orderByCreatedAt`). A page that breaks
  the contract is `AdminRowContractError` (확인 불가); a fetch error propagates unchanged
  (불러오지 못했습니다). The answered-question tab is a recent-history view (newest 100, `created_at`
  then `id`); it is not the destination of any count.
- **Legacy fallback count = inbox population.** While the RPC is missing, the Home 미답변 질문 number
  is `loadOpenQuestionPopulation().eligible.length` — the same select, bridge, row contract, complete
  scan and test split as the inbox — not a head count. Unprovable rows give 확인 불가 (null), never 0;
  permission/network/SQL errors give 불러오지 못했습니다 and never start another fallback.
- **Row contract before classification** (`admin-learning-rows.js`). Assignment batches (review
  queue and summary selects) and question batches are validated whole before the active-account
  filter, the population split or any classifier reads them: plain-object rows; UUID ids unique in
  the batch; `title` string; `due_at` null or a zoned timestamp; `profiles` to-one (object or a
  one-element array — never null, the FK is NOT NULL) with `suspended_at` null or a timestamp;
  `submissions` always an array (to-many); each submission a plain object with a positive safe
  integer `attempt_no` unique per assignment, status `submitted | needs_revision | completed` and a
  zoned `submitted_at`; review rows also need a unique UUID `id`, string `body`, string[]
  `file_paths`; summary rows need `reviewed_at` (null or timestamp). The latest attempt is then
  order-independent (max unique `attempt_no`). One violating row makes the destination 확인 불가 and
  clears what an earlier load published (queue, open submission, 후속 확인, 학생별 현재 상태); the
  legacy Home learning numbers become 확인 불가.
- **Question inbox authority.** A load is bound to the admin navigation that started it and to its
  own request generation. Its start synchronously retires the previous cards and their answer/close
  controls (state `loading`, 불러오는 중); a failure shows the error with no cards and no empty state;
  leaving the inbox retires its loads and cards. A card acts only within the epoch it was rendered in
  while that load is the published one, and a mutation that settles after the operator left neither
  reloads nor renders.

No new privilege: the embed reads `students.id` / `is_test_data` through the existing admin-only
`students` select policy, and the two redefined private helpers keep their `revoke … from public,
anon, authenticated, service_role`.

## Deliberate differences from the legacy client numbers

1. **Test data excluded everywhere** in Home and in the population each Home action opens (above).
   Test rows stay visible and usable, apart and labelled.
2. **Distinct students by UUID, not by name.** Two students who share a display name are two
   students. The legacy count merged them.
3. **Server clock.** Time thresholds (missing after `missing_after_minutes`, checkout 30 min after
   the end, overdue, principal_check at ≥ 48 h) use the database `now()`, not the browser clock.

Every other status rule is unchanged. The PGlite tests check this by running the existing JS/SQL
definitions over the same rows.

## Frontend

- `src/portal/admin-home-snapshot.js` holds the RPC name, the strict parser, the exact
  missing-RPC predicate and the repository.
- `parseAdminHomeSnapshot` rejects the payload unless all of these hold:
  - the exact top-level key set, and version `admin_home_snapshot.v1`;
  - a canonical UTC `generated_at`, and an `as_of_day` equal to its KST day;
  - exactly 17 metrics, in order, with no duplicates or extra fields;
  - non-negative safe-integer counts, and `unlinked` null or `0..count` by domain;
  - attendance totals equal to today + older, and today's missing + checkout ≤ today's sessions;
  - **every derived sum a safe integer**: assignment work, work + questions, 수정 대기 + 미제출 지연,
    and excluded test students;
  - **students-needing-action bounds per dimension** (all, excluded test, unlinked, linked = count −
    unlinked): students ≤ work + questions, and work > 0 ⇒ students > 0;
  - lowercase UUID identities with no duplicates, and a list length and null-student count that
    match the metric.

  Any violation throws `AdminHomeSnapshotContractError`, and the Home shows 확인 불가 everywhere,
  never 0 or 완료. `computeHomeFromSnapshot` also refuses to render an unsafe sum.
- `bindAdminHome` prefers `loaders.canonical`. It falls back to the legacy loaders only for
  `PGRST202`/`42883` whose message names exactly `public.admin_home_snapshot_v1` (identifier-safe
  boundaries). Permission, network, timeout, look-alike-function and internal-dependency errors show
  불러오지 못했습니다. Generation and navigation guards stop a stale response from publishing or
  starting the fallback.

## Migration boundary of the two redefined private helpers

`tests/admin-home-migration-boundary-pglite.test.js` seeds representative rows on the chain before
this migration (real and test students; missing, planned, checkout-by-time, follow-up, absent with a
draft message, excused with a manual-follow-up batch, checked-out with a draft plan, cancelled and
individual sessions; exact `created_at` exception ties in both physical orders), captures every
`operations_session_json` and `operations_queue_counts` payload for five days, applies **only**
`20261214000000`, and captures them again. Every pre-existing field and count is byte-identical
(jsonb text) except the additive `is_test_data` (equal to the registry flag) and
`unresolved_sessions.excluded_test` (exactly the pre-existing keys, each ≤ its count), and the tie
rows, which keep every other field and now always show the active exception. Mutating a
pre-existing field or count in the migration makes the test fail.

## Rollout-only checks (cannot run here)

- **PostgREST embed.** The fake client and PGlite cannot run PostgREST. The embed
  `students!students_account_profile_id_fkey(id,is_test_data)` under `profiles!…` (a to-one embed
  through a unique FK) must be checked on staging; if it fails, every learning destination fails
  closed rather than showing a wrong list.

## Rollout gates (not done here)

1. Apply the migration through the normal reviewed migration workflow, to staging first.
2. On staging, check that every learning destination request with the embedded
   `students!students_account_profile_id_fkey(id,is_test_data)` succeeds and returns an object or
   null per profile.
3. On native PostgreSQL at production volume, run `EXPLAIN (ANALYZE, BUFFERS)` on
   `private.admin_home_snapshot_for(now())` and `private.operations_queue_counts(current_date)`.
   Today's sessions use `class_sessions_starts_idx`. The older-unresolved branches evaluate
   `private.is_older_unresolved` for every attendance row. That is the same cost as the existing
   `operations_queue_counts`, which now also joins `students` by primary key.
4. PGlite runs the auth helpers as test stubs (`auth.uid()` / `is_admin()` from settings). Re-check
   the admin-only RPC rejection on staging with real JWTs.
5. Compare staging Home numbers with the legacy numbers. Differences should come only from the
   three deliberate changes above.
6. After production has the RPC, remove the legacy fallback in a separate change.
