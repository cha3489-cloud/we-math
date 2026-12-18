# Consultation-only schedule page work order

## Product scope
Implement only the web page used while the operator consults with a parent/student to choose possible regular learning times. All broader academy-operations development remains paused.

Route: `/consultation-schedule/`
Entry: the existing admin consultation-schedule planner selects one inquiry and opens the route in a new tab.
Auth: reuse the already logged-in admin Supabase browser session. This is not a public/shared guardian link.

## Must do
- Separate privacy-minimized page for in-person consultation.
- Allow `consult_scheduled`, `consulted`, `decision_pending` inquiries.
- Read only coarse per-cell availability (`가능`, `마감 임박`, `마감`, `확인 불가`) and the selected inquiry's own candidate.
- Never expose another student's name, contact, grade/course, notes, status, IDs, or mix labels.
- Transport only opaque inquiry UUID in URL fragment; erase fragment and any query immediately. Never persist the consultation target, draft, or request IDs in localStorage/sessionStorage/cookies. The existing Supabase auth client may use its configured localStorage solely to share the already-established admin session with the new tab; no consultation data is written there.
- Basic: three distinct weekdays, 120 minutes each. Intensive: two distinct weekdays at 120 minutes plus Saturday at 180 minutes. 30-minute starts; weekday 15:00–22:00, Saturday 11:00–20:00.
- Saving creates/updates only a tentative `schedule_assignments` candidate using the existing canonical occupancy/capacity source and global lock. It must not create/link students, enrollments, class groups, recurring schedules, sessions, or attendance.
- Existing operator planner should list `consult_scheduled`, but its old post-consultation save button remains disabled for that state. It provides `선택한 상담 학생으로 상담용 시간표 열기`.
- Leaving eligible consultation states must release a live candidate transactionally so ghost occupancy does not remain. Do not add any candidate→registration conversion or block the legacy admission conversion in this consultation-only release.
- Reuse existing `schedule_assignment_requests` with payload-bound idempotency; same request/same payload replays, changed payload conflicts. Keep request ID for uncertain same-payload retry in the live page only.
- Server revalidates latest capacity/CAS; UI availability is not authority.
- Admin-only `SECURITY DEFINER`, empty search_path, fully-qualified objects, explicit auth.uid/is_admin checks, least grants, no direct table writes.
- Add immutable, PII-free slot-change audit only if needed to prove candidate changes; no broader operations schema.

## Source reuse
A previously paused checkpoint exists at `b39699211b880cbc826ba0d1471f659f6f095855`. You may reuse/adapt only these consultation-surface pieces:
- `consultation-schedule/index.html`
- `src/consultation-schedule/main.js`
- `src/portal/consultation-schedule-view.js`
- `src/portal/consultation-schedule-page.js`
- `src/portal/consultation-schedule-page.css`
- consultation page/view/entry tests
- the narrow consultation read/save portion of migration `20261216000000_consultation_schedule_view_v1.sql` (roughly alter mix rule, optional slot audit, lifecycle release, consultation read/save). Do NOT copy conversion ledger, recurring schedule core, registration linkage, admissions conversion, recurring board, or canonical registration graph.

Base is clean `origin/main` at `c9158386ce968cd936d1eb64270b213bc9771665` in `/opt/data/worktrees/we-math-consultation-page`. Create one new uniquely versioned migration after `20261214000000`; scan open branches for numeric collision before finalizing.

## TDD
For every new behavior, RED first, then minimal GREEN. Required tests:
- privacy projection has exact keys and no PII canaries;
- first-consultation eligibility and ineligible denial;
- admin/non-admin/null UID grants;
- malformed/null/duplicate slots and mode/domain boundaries;
- capacity at 6, own-candidate exclusion, CAS, idempotency conflict/replay;
- close/cancel state releases capacity; reschedule can create a fresh candidate safely;
- no student/enrollment/recurring/session/attendance mutation;
- fragment erasure, empty fragment closes authority, pagehide/bfcache and stale responses;
- exact response validation, uncertain save reconciliation, focus preservation, arrow keys skip disabled, touch/mobile CSS;
- source and fresh production bundle contain zero `sessionStorage`.

## Exclusions
- No recurring schedule operator board.
- No registration/enrollment conversion.
- No learning-plan/today-class/attendance/parent-message work.
- No SOLAPI.
- Do not modify/deploy hosted credentials or data during implementation.
- Do not commit/push/deploy until Hermes independently reviews and authorizes the exact candidate.

## Verification
Run focused DB/domain/UI tests, full suite, build, audit, diff check, source/fresh-dist sessionStorage scan. Report exact changed files and RED/GREEN evidence. Native/hosted migration and real browser/mobile checks remain separate release gates.
