# 수업 체크 시범 운영 (2주 session pilot MVP)

학생이 수업 시작·마무리에 몇 번만 눌러 상태를 남기고, 선생님은 개입이 필요한 학생부터 보는 2주짜리 시범 기능입니다. 기존 출석 키오스크(6자리 출석번호), 전화번호+PIN 로그인, 매쓰플랫, 학습계획, 포인트·성장 기능은 바꾸지 않습니다.

- DB: `supabase/migrations/20261116000000_session_pilot.sql` (추가 전용, `20261115070000` 다음)
- 학생 태블릿: `src/tablet/session-pilot-view.js`, `tablet/index.html` `#sessionPilot`
- 관리자: `src/portal/session-pilot-admin.js`, `admin/index.html` `#sessionPilotSection`
- 공통 규칙: `src/portal/session-pilot.js`
- 테스트: `tests/session-pilot-pglite.test.js`(마이그레이션 체인·RLS·RPC·중복·KST), `tests/session-pilot-domain.test.js`, `tests/tablet-session-pilot.test.js`, `tests/admin-session-pilot.test.js`, `tests/session-pilot-docs.test.js`

## 기본값과 켜기/끄기

- `session_pilot_settings` 한 줄(singleton)이며 **기본값은 꺼짐(false)** 입니다.
- 관리자 대시보드 “수업 개입 대기열”의 스위치로만 바꿉니다. `admin_set_session_pilot_enabled(p_enabled, p_expected_revision)`은 revision 비교 후 변경(compare-and-set)이라, 다른 관리자가 먼저 바꿨으면 충돌로 알리고 스위치를 되돌립니다.
- 꺼져 있으면 학생 화면에는 아무것도 나타나지 않고(`{enabled:false}`), 체크인·체크아웃·개입 기록 RPC는 모두 `session pilot disabled`로 거절합니다. 이미 남은 기록과 지표 조회는 그대로 남습니다.

## 학생 체크인

로그인한 학생(전화번호+PIN, Supabase auth UUID → `students.account_profile_id`)만 씁니다. 이름으로 학생을 찾지 않습니다.

| 묻는 것 | 선택지 |
| --- | --- |
| 숙제 | `complete` 다 했어요 / `partial` 일부 / `not_done` 못 했어요 |
| 제일 먼저 할 것 | `previous_errors` 지난 오답 / `stuck_problem` 막힌 문제 / `concept` 개념 질문 / `new_progress` 새 진도 |
| 조심할 것 | `condition_marking` 조건 표시 / `first_line` 첫 줄 쓰기 / `calculation_work` 계산 과정 / `redo` 재풀이 |
| 오늘 계획 확인 (발행된 계획이 있을 때만) | `confirm` 이대로 / `request_change` 바꾸고 싶어요 |
| 막힌 문제 번호 (선택) | 숫자·글자·쉼표 등 60자 이내 |

- 계획 응답은 화면에 보였던 계획 revision과 함께 보냅니다. 그 사이 원장님이 다시 발행했으면 `plan revision changed`로 거절되고, 화면은 새 계획을 다시 읽으며 계획 응답만 지웁니다.
- 저장되면 체크 영역이 요약으로 바뀌고, 포커스가 기존 “오늘 학습 순서” 제목으로 이동해 기존 계획과 매쓰플랫으로 그대로 이어집니다.
- “변경 요청”은 선생님께 보이는 표시일 뿐입니다. 계획을 바꾸는 것은 지금처럼 원장님의 초안·발행뿐입니다.

## 학생 체크아웃

체크인한 날에만 “수업 마무리 체크”가 열립니다.

- 목표: `complete` / `partial` / `incomplete`
- 재풀이: `success` 혼자 풀었어요 / `needs_help` 도움이 필요해요 / `none` 오늘 재풀이 없음
- 다음에 볼 문제 번호(선택, 60자 이내)

## 개입 대기열 우선순위

관리자 대시보드 “수업 개입 대기열”은 오늘(KST) 체크인한 학생을 보여 줍니다.

1. **먼저 개입**: 숙제 `not_done` 또는 첫 할 일 `concept`
2. **막힌 문제**: `stuck_problem`
3. **지난 오답**: `previous_errors`
4. **바로 시작**: 그 밖(`new_progress`)

- 아직 개입 기록이 없는 학생(개입 전)이 위, 기록이 있는 학생(기록됨), 체크아웃한 학생 순서입니다. 같은 단계에서는 우선순위, 체크인 시각 순입니다.
- 카드에는 숙제 상태, 첫 할 일(발행 계획에서 아직 확인되지 않은 첫 항목), 권장 행동만 바로 보이고, 조심할 것·계획 응답·문제 번호·최근 기록·체크아웃은 “세부”에 접혀 있습니다.
- “개입 기록”에는 실제 진행, 막힌 곳(없음/조건/개념)과 메모, 다음 시간 첫 행동, 확정 숙제를 남깁니다. 선생님 재풀이 결과 확인은 신뢰도를 보완하는 동안 입력 화면에서 숨기며, 저장 시 호환 값 `not_checked`를 사용합니다. 기록은 추가만 되고(수정·삭제 없음) 최신 기록이 카드에 표시됩니다.
- **학습계획 승인 흐름을 대신하지 않습니다.** 학생 완료 제출 → 선생님 확인 → 원장님 새 진도 승인은 기존 `student_submit_learning_item` / `admin_confirm_learning_item` / `admin_approve_new_progress`로만 바뀝니다. 개입 기록의 “확정 숙제”는 메모입니다.

## 데이터·보안

- 표: `session_pilot_settings`, `session_checkins`, `session_checkouts`, `session_interventions`. 모두 RLS 사용, 관리자만 SELECT, 브라우저 역할의 직접 쓰기 권한 없음, anon·service_role 권한 없음.
- 쓰기는 SECURITY DEFINER RPC(`search_path=''`)만 가능하고, 트리거가 서버 함수 표시 없이 들어온 INSERT/UPDATE/DELETE를 거절합니다. 체크인·체크아웃·개입은 수정·삭제가 불가능합니다.
- 학생 RPC: `student_session_pilot_today()`, `student_submit_session_checkin(...)`, `student_submit_session_checkout(...)` — 모두 `private.student_for_current_user()`로 본인만 다룹니다(정지 계정·PIN 변경 필요 계정 제외).
- 관리자 RPC: `admin_session_pilot_setting()`, `admin_set_session_pilot_enabled(...)`, `admin_session_pilot_queue(date)`, `admin_record_session_intervention(...)`, `admin_session_pilot_metrics(date, date)` — `auth.uid()` + `public.is_admin()` 필수.
- 수업 날짜(`lesson_date`)는 항상 서버 시각의 Asia/Seoul 날짜입니다.
- 중복·재시도: 학생·날짜당 체크인 1건, 체크아웃 1건(unique). 화면은 요청 ID를 보내기 전에 정해 두고 실패 후 재시도에 같은 ID를 씁니다. 같은 ID나 같은 날 두 번째 요청은 `already_submitted`로 기존 기록을 돌려줍니다. 개입 기록은 `request_id` unique로 같은 요청이 두 번 저장되지 않습니다.
- 감사: 모든 쓰기가 `operations_audit`에 남습니다. 학생 쓰기는 `actor_kind='student'`(본인 auth UUID), 관리자 쓰기는 `admin`, 마이그레이션 시드는 `system`입니다. 이를 위해 `operations_audit.actor_kind` 허용 값에 `student`를 추가했습니다.
- 화면 상태 규칙: 최신 요청 결과만 반영, 대상(학생·체크인 ID·요청 ID·계획 revision)은 await 전에 고정, 새로고침 뒤 선택한 학생이 사라지면 선택 해제, 저장은 됐지만 새로고침이 실패하면 “저장됐지만 새로고침 실패”로 사실대로 알림, 로그아웃·화면 이동 뒤 늦게 온 응답은 무시.

### 동시 요청 검증의 한계

- 같은 학생의 같은 날 체크인·체크아웃은 서버 함수가 먼저 학생 행을 `for update`로 잠근 뒤 기존 기록을 찾고, 마지막 방어선으로 `unique (student_id, lesson_date)`·`request_id unique`가 있습니다. 개입 기록은 `on conflict (request_id) do nothing` 후 기존 행을 돌려줍니다.
- 로컬 테스트 DB인 PGlite는 연결이 하나라서, 별도 연결에서 동시에 보낸 요청은 테스트하지 않았습니다. 테스트는 같은 연결의 재시도·중복 요청과, 잠금을 건너뛴 쓰기도 unique 제약에 막힌다는 점만 확인합니다.
- 남은 위험: 설계상 같은 학생의 동시 요청은 잠금 때문에 차례로 처리되어 두 번째가 `already_submitted`를 받아야 하지만, 이것을 실제 두 연결로 확인하지는 않았습니다. 설계가 틀렸더라도 중복 행은 unique 제약이 막고, 그때 두 번째 요청은 `already_submitted` 대신 unique 위반 오류(23505)를 받을 수 있습니다. 운영 적용 전에 실제 Postgres(스테이징/로컬 Supabase)에서 두 연결로 동시 체크인·체크아웃·개입 기록을 보내 한 건만 저장되는지 확인합니다.

## 지표 (집계만)

`admin_session_pilot_metrics(p_from, p_to)` (최대 31일)은 숫자만 돌려줍니다. 학생 ID·이름·문제 번호·메모는 포함하지 않습니다.

- `client_reported_checkin_seconds` 체크인 소요 시간 **기기 보고값**(태블릿 시계로 잰 화면 표시 → 저장 누름, 0~3600초) 중앙값·평균. 참고용 텔레메트리입니다 — 아래 참고.
- `missing_checkin_rate` 체크인 누락률 = 체크인할 수 있는 학생의 출석(출석/지각, 취소 안 된 수업) 중 같은 날 체크인이 없는 비율. “체크인할 수 있는 학생”은 `private.student_for_current_user()`와 같은 조건(계정 연결 + `student` 역할 + 계정 정지 아님 + PIN 변경 완료 + 학생 상태 `active`/`returning`)입니다. 정지·PIN 초기화·다른 역할·휴원·퇴원 학생은 분모에 넣지 않습니다.
- `change_request_rate` 계획 변경 요청률 = 계획 응답 중 `request_change` 비율
- `first_intervention_minutes` 체크인부터 첫 개입 기록까지(분) 중앙값·평균
- `checkout_completion_rate` 체크아웃 완료율 = 체크아웃 / 체크인

관리자 화면은 최근 14일을 표시합니다.

### 체크인 소요 시간은 기기 보고값입니다

체크인 소요 시간은 서버가 측정한 값이 아닙니다. 태블릿이 자기 시계로 잰 초 단위 값을 `p_client_reported_duration_seconds`로 보내고, 서버는 범위(0~3600초)만 확인해 `session_checkins.client_reported_duration_seconds`에 그대로 저장합니다. 따라서 기기 시계 오류·화면 재진입·조작된 요청에 따라 틀릴 수 있으며, 개별 학생 평가나 운영 판단의 근거로 쓰지 않고 시범 운영의 대략적인 경향(“1분 안에 끝나는가”)을 보는 참고 지표로만 씁니다. 관리자 화면에도 “기기 보고값·참고용”으로 표시합니다. 값에는 학생 ID·이름이 붙지 않고 집계(중앙값·평균)로만 나갑니다.

서버 측 시작 시각 기록(오늘 화면 조회 때 시작 행 쓰기)은 이번 MVP에서 넣지 않았습니다. 현재 읽기 전용인 조회 RPC에 쓰기가 생기고, 시작 시점도 결국 기기가 정하므로 신뢰도가 크게 오르지 않기 때문입니다.

## 향후 Notion 요약 내보내기 경계

이 MVP는 Notion을 호출하지 않습니다. 외부 네트워크 호출도 없습니다.

나중에 내보내기를 붙인다면 다음 경계를 지킵니다.

- 대상은 **요약만**: 같은 학생의 반복 막힘(같은 조건·개념으로 여러 번 `blocked_type` 기록), 재풀이 실패(`needs_help`가 이어짐), 목표 미완료(`incomplete`가 이어짐) 같은 반복 패턴.
- 원본 체크인·체크아웃·개입 행, 자유 메모 원문, 문제 번호, 학부모 연락처, 출석번호, 기기 토큰은 내보내지 않습니다.
- 별도 서버 함수가 관리자 확인 뒤 요약 행을 만들고, 기존 Notion 학습기록 동기화와 같은 서버 측 경로(관리자 인증 Edge Function)로만 보냅니다. 브라우저나 학생 화면에서 직접 보내지 않습니다.

## 롤백

- 운영 중단: 관리자 스위치를 끄면 즉시 학생 화면에서 사라지고 새 쓰기가 막힙니다.
- 코드 배포 전 DB만 적용돼도 기본 꺼짐이라 화면 변화가 없습니다. DB 적용 전 코드가 먼저 나가도 학생 화면은 숨고 관리자 화면은 “DB 적용 전” 안내만 보입니다.
- 마이그레이션 검증은 PGlite 전체 체인 테스트(`npm test`)가 로컬 dry-run입니다. 운영 DB 적용은 별도 승인 절차를 따릅니다.
