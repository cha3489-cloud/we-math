# 데일리 리포트 (Phase 3: 수업기록 → 데일리 리포트)

마이그레이션: `supabase/migrations/20261207000000_daily_report.sql` (추가 전용, 관리자 전용).
화면: 관리자 대시보드 `#sessionPilotSection`(수업 개입 대기열) 카드의 리포트 버튼 → `#dailyReportWorkbench`.

30초 수업 체크(체크인·개입 기록·체크아웃)를 다시 입력하지 않고 학부모용 리포트 초안으로 모읍니다.
관리자는 공개 문구 하나만 고치고, 미리본 정확한 판(revision/hash)을 승인한 뒤, 명시적으로 기존
`parent_messages` 발송 대기열에 넣습니다. 실제 발송 업체 호출은 없으며 dispatcher는 기본 dry-run입니다
(dry-run · 실제 발송 아님).

## 기준 데이터

- 리포트의 기준은 `public.session_checkins.id` 하나입니다. 학생 식별은 `students.id`이며 이름·전화번호로
  찾거나 잇지 않습니다. 포털 계정 연결은 `students.account_profile_id`뿐입니다.
- 초안은 체크인 + 같은 체크인의 체크아웃(`checkin_id`) + 가장 최근 개입 기록(`recorded_at`, `id` 순) +
  체크인 시점에 발행된 계획 응답으로 결정적으로 만듭니다. 출석·계획·개입·체크아웃이 없어도 만들어집니다.
- 받는 사람은 초안 생성 시 주 보호자를 기존 비공개 저장소(`private.parent_message_recipients`)에 고정합니다.
  주 보호자 연락처가 없으면 초안을 만들지 않습니다.
- 초안 생성 후 수업 기록이 바뀌면 `source_changed`로 표시하고 승인을 막습니다(fail closed). 관리자가
  "새 기록으로 초안 다시 만들기"를 눌렀을 때만 본문을 다시 조립합니다. 고친 문구를 조용히 덮어쓰지 않습니다.

## 공개·비공개 필드 경계

- 초안에 들어갈 수 있는 자유 텍스트(관리자 검토 전 후보): `problem_refs`, `next_problem_refs`,
  `actual_progress`, `next_first_action`, `confirmed_homework`. 그 밖에는 정해진 선택값(숙제 상태, 먼저 할 것,
  재풀이, 목표)과 날짜만 씁니다. 학생이 체크한 값은 "(학생 체크)"로 표시해 성취를 지어내지 않습니다.
- 절대 자동 복사하지 않는 필드: `blocked_note`, 출석 메모/사유, 학생·보호자 메모, 계획 owner/internal 메모,
  감사 JSON, 원본 `failure_code`, 질문·제출·상담 본문, 전체 전화번호.
- 미리보기는 보호자 표시 이름과 전화번호 끝 4자리만 돌려줍니다. 화면은 모든 원격 텍스트를 `textContent`로만
  그립니다.
- 일반 운영 감사(`operations_audit`)는 `rendered_body`·수신자 정보를 지웁니다. 리포트 전용 감사
  (`entity = 'daily_report'`)는 ID, 상태, revision, 본문 해시, 변경 여부만 남기고 관리자에게 귀속됩니다.
  읽기(초안 열기·미리보기·상태 조회)는 감사 기록을 쓰지 않습니다.

## 상태 흐름

draft → approved → queued → dry_run 결과(sent/delivered/failed)

1. `admin_create_or_get_daily_report_draft(checkin)` — 항상 draft로 만들거나 기존 것을 그대로 돌려줍니다
   (템플릿이 승인돼 있어도 바로 보내지 않음).
2. `admin_update_daily_report_draft(message, expected_revision, body)` — draft만, 정수 revision CAS
   (어긋나면 SQLSTATE 40001), 1~1000자, 줄바꿈 외 제어 문자 금지. 저장마다 revision +1, 본문 해시 갱신.
3. `admin_daily_report_preview(message)` — 저장된 본문 그대로, 좁은 필드만. `dry_run_expected = true`.
4. `admin_approve_daily_report(message, revision, body_hash)` — 미리본 정확한 판만 draft → approved.
   `daily_report` 템플릿이 명시적으로 승인돼 있고 현재 판이어야 합니다. 아직 대기열에 넣지 않습니다.
5. `admin_publish_daily_report(message, revision, body_hash)` — 승인된 정확한 판만 approved → queued,
   `dry_run = true`. 재시도는 같은 결과(`already_published`)를 돌려주며 행을 새로 만들지 않습니다.
6. 이후는 기존 dispatcher(lease/idempotency/delivery attempts)가 그대로 처리합니다. 기본 provider는 dry_run이며
   이 기능은 provider 설정을 바꾸지 않습니다.

기존 단일 단계 승인(`admin_approve_parent_message`)과 운영 대시보드의 초안 대기열은 `daily_report`를 다루지
않습니다. 템플릿(`daily_report`)은 미승인 상태로 시드되며 승인은 별도의 명시적 관리자 작업입니다.

## 체크인당 리포트 하나

- `parent_messages.session_checkin_id`(nullable FK) + 부분 unique index
  `parent_messages_daily_report_checkin_key`로 체크인당 `daily_report` 메시지는 하나입니다.
- 멱등 키는 `daily_report:<checkin_id>`이며, 반복·동시 생성은 같은 메시지와 같은 수신자 행으로 수렴합니다.
- `session_checkin_id`는 식별자로 취급되어 바꿀 수 없고, 대기열에 들어간 뒤에는 본문·revision을 바꿀 수 없습니다.

## 혼합 버전 (마이그레이션 먼저)

- 마이그레이션을 먼저 적용하고 화면을 배포합니다. 화면이 먼저 나가도 기존 수업 개입 기록은 그대로 동작합니다.
- 새 RPC가 없을 때는 PostgREST `PGRST202` / Postgres `42883` 오류가 정확히 `public.<리포트 RPC 이름>`을
  식별자 경계(`A-Za-z0-9_$`)로 가리킬 때만 "DB 적용 전"으로 표시하고 카드 버튼을 비활성화합니다.
  권한·네트워크·일반 DB 오류와 형식이 맞지 않는 상태 응답은 "리포트 없음"으로 바꾸지 않습니다. 카드에
  "리포트 상태 확인 실패"와 "리포트 상태를 불러오지 못했습니다. 새로고침해 주세요."를 보여 주고 리포트 버튼만
  비활성화합니다(fail closed). 수업 개입 대기열·개입 기록은 그대로 동작하며, 다음 새로고침이 성공하면 다시 열립니다.

## 화면 경계

- 미리보기가 `source_changed`(true)를 돌려주면 경고를 보여 주고 그 미리보기를 승인 근거로 저장하지 않습니다.
  승인 버튼은 비활성 그대로이며, "새 기록으로 초안 다시 만들기"를 명시적으로 눌러 새 revision을 다시 미리봐야 합니다.
- 개입 기록 저장은 시작 시점의 선택 세대(intent)와 대상 체크인을 고정합니다. 저장 중에 폼을 닫거나, 다른 학생을
  고르거나, 리포트 편집으로 옮기거나, 화면을 떠나면 그 저장의 결과 문구·포커스 이동·폼 닫기·리포트 열기는 모두
  무시됩니다. 이미 커밋된 저장은 대기열 전체 새로고침만 일으킵니다.
- 학생 360의 학부모 알림 이력은 읽기 전용입니다. `daily_report`는 이름·상태만 보이고 본문이나 만들기·편집·승인·
  발송 버튼은 없습니다.

## 한계

- 현재 수업 체크 시범 운영은 학생당 KST 날짜별 체크인 하나이므로, 리포트 기준(root)도 학생당 KST 날짜별
  하나입니다. 하루 두 수업은 한 리포트로 묶입니다.
- 동시 생성 수렴은 `for update` 잠금과 unique index에 기대지만, PGlite는 연결이 하나라 별도 연결에서 동시에
  보낸 요청은 테스트하지 않았습니다. 운영 적용 전에 실제 Postgres에서 확인이 필요합니다.
- 초안 생성 뒤 주 보호자를 바꿔도 받는 사람은 바뀌지 않습니다(기존 outbox와 같은 고정 규칙).
- 실제 카카오 발송·provider 활성화·운영 마이그레이션 적용은 이 단계에 포함되지 않습니다.
