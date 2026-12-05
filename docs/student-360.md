# 학생 360도 통합 상세 (2단계)

관리자 > 학생 관리 > 학생 명단의 **상세** 버튼으로 연다. 한 학생의 운영 이력을 메뉴 이동 없이 한 패널에서 확인한다.
읽기 전용이며 관리자만 볼 수 있다. 기존 기본정보 수정 폼과 입구 출석번호 발급은 그대로이며, 수정 폼은 아래쪽 접힌 패널(`기본정보 수정`)로 이동했다. 학생 등록(신규) 때는 수정 패널이 열리고 통합 상세는 숨겨진다.

## 화면 구성

1. **현재 정보(먼저 표시)** — 이름·재원 상태·학년·학교·등록일, 주 보호자, 로그인 계정 연결 상태, 다음 수업, 보강 예정 건수, 답변 대기 질문, 재풀이 대기 과제, 알림 실패 건수.
2. **현재 수강·시간표** — 수강 중인 반(최대 20개, 넘으면 `현재 수강 N건 중 20건` 안내)과 그 반의 주간 시간표 전체(운영 종료 슬롯은 `운영 종료` 표시). 지난·중지 수강을 포함한 모든 수강 기록은 아래 `수강 이력 전체` 구간에서 페이지로 모두 볼 수 있다.
3. **성적·수납** — 원본 테이블이 없으므로 `연결된 원본 없음`으로 표시한다. 입력 기능은 없다.
4. **이력(모두 접힘, 펼칠 때 불러옴)** — 출결·보강 / 수업기록(체크인·하원 체크·최신 개입의 선택형 상태만) / 학습 계획 / 수강 이력 전체 / 과제·최신 제출 / 제출·재풀이 이력(모든 제출 차수) / 질문 / 상담·입학 이력 / 상담 상태 변경 이력(모든 상태 변경) / 학부모 알림 이력. 구간마다 20건씩 서버에서 받아 `더 보기`로 이어 붙이고, `표시 건수 / 전체 건수`를 함께 보여 준다. 모든 구간은 끝까지 `더 보기`로 도달할 수 있으며 잘라 낸 목록은 없다.

상태 표시: 불러오는 중, 기록 없음, 계정 미연결, 서버 migration 미적용, 오류(권한·네트워크 원문 노출 + 다시 불러오기), 새로고침 실패 시 마지막 정보 유지 표시.
다른 학생 선택·검색/상태 필터로 선택 해제·저장·학생 등록 전환 시 통합 상세를 초기화하며, 늦게 도착한 이전 학생의 응답은 버린다. 같은 학생을 연달아 새로고침해도 가장 마지막 요청의 결과만 그린다(먼저 보낸 요청이 늦게 성공·실패해도 무시). 새로고침은 열린 구간의 첫 페이지를 다시 받으며, 그 전에 보낸 구간 요청의 응답은 버린다.
버튼·접기 제목 등 누를 수 있는 요소는 높이 44px 이상이다.

## 서버 (supabase/migrations/20261206000000_student_360_detail.sql)

- `public.admin_student_360(p_student_id uuid) → jsonb`: 현재 정보·수강 중인 반(최대 20, 시간표 포함)·`enrollments_total`·`active_enrollments_total`·구간별 전체 건수·`sources: {scores, payments} = not_connected`.
- `public.admin_student_360_history(p_student_id uuid, p_section text, p_before_at timestamptz, p_before_id text, p_limit integer) → jsonb`:
  `{section, available, reason, total, limit, items, has_more, next_cursor}`. 정렬은 `(구간 시각 desc, id desc)`, 커서는 마지막 행의 `(시각, id)` keyset(`next_cursor.before_id`는 문자열). 기본 20건, 최대 50건, 1 미만은 오류.
  - 구간(정렬 시각): attendance(scheduled_at), sessions(submitted_at), plans(created_at), enrollments(created_at), assignments(created_at), submissions(submitted_at), questions(created_at), admissions(created_at), admission_events(occurred_at), messages(created_at).
  - 커서 id는 구간의 id 형식에 맞아야 한다: UUID 구간은 UUID만, `admission_events`(operations_audit.id, bigint)는 양의 정수(최대 bigint)만. 형식이 다르면 캐스팅 전에 `invalid cursor`(22023)로 거부하므로 SQL 캐스팅 오류 원문이 나가지 않는다. bigint 커서는 OR 평가 순서에 기대지 않도록 별도 IF로 ① 정규식(`^[1-9][0-9]{0,18}$`) ② numeric 범위(≤ 9223372036854775807) ③ bigint 캐스팅 순서로 검사한다.
  - `enrollments`: 모든 수강(활성·종료·중지·중단)과 반 시간표. `submissions`: 모든 제출 차수의 과제명·차수·상태·제출/검토 시각·피드백 여부·재풀이 필요 문항 수. `admission_events`: 이 학생으로 전환된 상담의 상태 이벤트(상담 ID·접수 경로·action·이전/이후 상태(정해진 상태값만)·actor 종류·시각). `admissions`에는 상태 이벤트 전체 건수(`history_total`)만 있고 목록은 `admission_events`에서 페이지로 본다.
  - 상태 이벤트 정의(`private.student_360_is_admission_state_event`, 구간 total·`history_total`·페이지가 모두 이 한 술어를 쓴다): `INSERT`는 접수 시 상태가 정해진 상태값일 때만 최초 상태 이벤트, `UPDATE`는 이전·이후 상태가 모두 정해진 상태값이고 서로 다를 때만. 상태가 그대로인 수정(희망 시간표·상담 시각 변경 등)이나 알 수 없는/없는 상태값은 세지도, 보여 주지도 않는다.
  - `messages`: outbox 상태·시각·시도 횟수·provider와 `failure_reason`. 원본 `failure_code`는 서비스 역할이 넘긴 provider 결과 코드(최대 80자 자유 문자열)라 개인정보·provider 원문이 섞일 수 있으므로 반환하지 않는다. `failure_reason`은 `no_primary_guardian_phone`·`provider_failed`·`retry_exhausted`만 그대로, 그 밖의 값은 `unknown`, 코드가 없으면 null. 화면은 고정 문구(`실패 사유: 대표 보호자 연락처 없음/발송 업체 처리 실패/재시도 한도 초과/기타`)만 그리며 응답에 원본 코드가 섞여 와도 그리지 않는다.
- 둘 다 SECURITY DEFINER, `search_path=''`, `auth.uid()` + `public.is_admin()` 확인, EXECUTE는 authenticated만(public/anon/service_role 회수). `private.student_360_*` 도우미 함수는 어떤 API 역할도 실행할 수 없고 private 스키마 USAGE도 없다. 기존 테이블 RLS·권한은 바꾸지 않는다. 조회는 감사로그를 남기지 않는다.
- 이전 DB(마이그레이션 미적용)에서는 정확히 `public.admin_student_360` / `public.admin_student_360_history`가 없다는 오류(PGRST202·42883)일 때만 `서버 업데이트 후 사용` 안내로 바뀐다. `$`도 식별자 문자로 보므로 `admin_student_360$archive` 같은 다른 함수는 해당하지 않는다. 권한·네트워크·일반 SQL 오류는 그대로 보여 준다.

### 인덱스 (추가만, 개인정보 컬럼 없음)

학생별 건수와 keyset 페이지를 정렬 없이 인덱스로 처리하기 위해 다음을 추가한다: `session_checkins(student_id, submitted_at desc, id desc)`, `daily_learning_plans(student_id, created_at desc, id desc)`, `assignments(student_id, created_at desc, id desc)`, `admission_inquiries(converted_student_id, created_at desc, id desc) where converted_student_id is not null`, `parent_messages(student_id, created_at desc, id desc)`, `enrollments(student_id, created_at desc, id desc)`, `submissions(student_id, submitted_at desc, id desc)`, `class_schedules(class_group_id)`(기존 인덱스는 활성 슬롯 부분 인덱스뿐), `operations_audit(occurred_at desc, id desc, entity_id) where entity = 'admission_inquiries'`.
`admission_events` 페이지: 학생의 전환 상담 ID 배열을 먼저 구한 뒤 위 부분 인덱스를 `(occurred_at, id)` 순서로 한 번 훑는다. keyset 경계(첫 페이지는 `infinity` 센티널, OR 없음)와 `entity_id = any(상담 ID)`가 모두 Index Cond라 정렬 없이 `limit+1`건에서 멈춘다. 남는 비용(솔직한 tradeoff): 커서와 페이지 끝 사이에 있는 **다른 학생** 상담의 감사 행도 인덱스 항목으로는 훑는다(heap 방문은 없음). 이 학생 상담의 비상태 수정 행은 상태 술어 확인을 위해 heap을 방문한다. 통계상 후보가 적다고 보면 플래너가 기존 `operations_audit(entity, entity_id, occurred_at desc)` + Sort를 고를 수 있는데, 이때 정렬 대상은 이 학생 상담들의 감사 행뿐이다. total·`history_total`은 상담별로 기존 인덱스를 쓴다.
이미 있는 인덱스로 충분해 추가하지 않은 것: `attendance_records(student_id, scheduled_at desc)`(학생·시각 unique라 동률 없음), `questions(student_id, created_at desc)`, `operations_audit(entity, entity_id, occurred_at desc)`(상담별 상태 이벤트 건수), 체크아웃·개입·보강·피드백·계획 항목·발송 시도의 기존 FK/unique 인덱스.
PGlite(WASM PostgreSQL 17) 테스트는 인덱스 정의를 그대로 확인하고, 통계가 없는 작은 테이블이라 `enable_seqscan=off`(admission_events는 `enable_sort=off`도)로 각 keyset 쿼리가 해당 인덱스를 정렬 없이 쓸 수 있는지(적격성)만 확인한다. 네이티브 PostgreSQL EXPLAIN이나 실제 운영 DB의 비용 기반 선택은 검증하지 않았다.
- 학생 ID 누락·형식 오류·미존재, 알 수 없는 구간, 한쪽만 있는 커서는 모두 오류로 거부한다.

### ID 규칙

- 운영 기록(출결·보강·수업기록·학습 계획·알림·입학)은 `students.id` 기준.
- 과제·제출·피드백·질문은 로그인 계정(`profiles.id`) 기준이므로 **`students.account_profile_id`로만** 연결한다. 값이 없으면 `available=false, reason=account_not_linked`이며 이름·전화번호로 추정 연결하지 않는다.
- 상담 이력은 `admission_inquiries.converted_student_id = 학생 id`인 접수와 그 `operations_audit` 상태 변경 이력(`admission_events` 구간에서 전부 페이지로)만 보여 준다. 전화번호로 묶지 않는다.

### 반환하지 않는 항목

학생·출결·보강·학습 계획 메모, 내부 메모, 결석 사유 원문(기록 여부만), 과제 설명, 제출 본문·첨부 경로, 피드백 본문·문항 코멘트, 질문·답변 본문, 알림 본문, 수신 전화번호(전체·끝 4자리), 알림 실패 원본 코드(`failure_code`), 수동 후속 메모, 상담 메모·신청서 원문(`intake`)·상담 보호자 전화번호, 감사로그 before/after 원본 JSON·actor id·device id.
수업기록은 선택형 상태·건수·날짜만 반환한다: 체크인 문제 번호(`problem_refs`), 하원 다음 문제(`next_problem_refs`), 개입의 실제 진도·다음 시작 행동·확인 숙제·막힘 메모(`actual_progress`, `next_first_action`, `confirmed_homework`, `blocked_note`)는 모두 자유 입력이라 반환하지 않으며, 화면도 응답에 섞여 와도 그리지 않는다.

## 알림 dry-run

알림 이력은 outbox 상태만 보여 준다. `dry_run` 또는 마지막 시도 provider가 `dry_run`이면 `dry-run · 실제 발송 아님` 배지를 붙인다. 이 화면에서는 메시지를 만들거나 승인·발송하지 않는다.

## 범위 밖 (3단계 이후)

데일리·월간 리포트, 실제 발송, 성적·수납 입력, 상담 녹음, 일괄 등록, PWA.
