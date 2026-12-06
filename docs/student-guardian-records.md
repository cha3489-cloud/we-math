# 학생 학습기록 요약 · 보호자 보호 링크 (v1)

Migration: `supabase/migrations/20261208000000_student_guardian_records.sql`

## 기준 데이터

- 운영 학생 식별자는 `public.students.id`. 로그인 계정(`profiles.id = auth.users.id`)과는 `students.account_profile_id`
  bridge와 `private.student_for_current_user()`로만 연결한다. 이름·전화번호로 학생을 추정하지 않는다.
- 기존 `assignments`(profile 기준 과거 모델)는 그대로 두고 새 요약에서 읽지 않는다.
- 데일리 리포트는 `parent_messages`(message_type `daily_report`)의 승인된 정확한 `(daily_report_revision, daily_report_body_hash)`만 공유한다.

## 학생 화면 (`/student/`)

`public.student_portal_overview()` (authenticated, self-only):

| key | 의미 |
| --- | --- |
| `status` | `ready` 또는 `unlinked` (연결 없음·정지·PIN 변경 전·비활성·비학생) |
| `as_of_date`, `from_date`, `window_days` | KST 오늘 포함 28일 창 |
| `next_session` | `{starts_at, ends_at}` 또는 `null`. 취소되지 않은(`scheduled`) 수업 중 아직 끝나지 않은 가장 이른 수업(진행 중 수업 포함), 결석·인정결석 예정은 제외 |
| `attendance` | 창 안에서 시작해 이미 끝난, 취소되지 않은 수업: `eligible`, `attended`(present+late), `late`, `absent`, `excused` |
| `plans` | published 계획 중 note 외 항목이 있는 날 `planned_days`, 그 항목이 모두 `teacher_status=confirmed`인 날 `completed_days` |
| `redo` | 같은 계획의 `item_type='redo'` 항목 `confirmed` / `total` |

이름·전화·내부 UUID·메모(`internal_note`, `owner_note`, 학생 메모)·상담·다른 학생 데이터는 반환하지 않는다.
프론트(`src/portal/student-overview.js`)는 키 집합을 정확히 비교하고 수치 일관성을 검사해 어긋나면 아무것도 그리지 않는다.
분모가 0이면 "기록이 쌓이면 표시돼요"를 보여 주고 0%를 만들지 않는다. 마지막 요청만 화면에 반영된다.

## 보호자 보호 링크

- 링크: `https://<현재 origin>/report/#access=<token>` — 브라우저가 `location.origin`으로 조립한다. fragment는 HTTP/CDN 로그로 전송되지 않고, DB는 도메인을 모른다.
- 토큰: `extensions.gen_random_bytes(32)` → base64url(패딩 없음, 43자). 마지막 글자는 `[AEIMQUYcgkosw048]` 중 하나다.
  DB에는 `sha256(token)`만 `private.daily_report_shares.token_hash`에 저장한다. 원문·학생명·전화번호는 저장·감사하지 않는다.
- `public.admin_issue_daily_report_share(message_id, expected_revision, expected_body_hash, expires_at default null)`
  (authenticated + admin): 행 잠금 → `daily_report` + `approved/queued/sent/delivered/failed` + 정확한 revision/hash 확인 →
  같은 메시지의 기존 유효 링크를 모두 폐기 → 새 토큰 발급. 만료 기본·최대 14일. 반환은 `{token, expires_at}`뿐.
- `public.admin_revoke_daily_report_shares(message_id)` (authenticated + admin): 메시지의 모든 유효 링크 폐기.
- `public.read_shared_daily_report(token)` (anon만): 형식 검증 → hash 조회 → 만료·폐기 → 메시지가 여전히 같은 승인 revision/hash인지
  확인. 성공 시에만 `use_count/first_used_at/last_used_at` 갱신. 반환 `{status:'ready', student_display_name, lesson_date,
  rendered_body, revision, approved_at}`. 실패는 모두 `{status:'unavailable'}` 하나로, 만료·폐기·무효를 구분하지 않는다.
- `/report/` 페이지: `no-referrer`, `noindex`, 외부 자산·분석 없음. 토큰은 읽자마자 `history.replaceState`로 주소창에서 지우고
  메모리에만 둔다(웹 스토리지·쿠키 미사용, 세션 비저장 anon 클라이언트). 본문은 `textContent`로만 렌더한다.
- 관리자 workbench: 승인 이후 상태 + 정확한 revision/hash + 편집 없음 + 미리보기 불일치 없음일 때만 "보호 링크 만들기".
  링크는 화면에 출력하지 않고 "링크 복사"로만 전달하며, 클립보드 실패 시 읽기 전용 입력칸을 선택해 준다.
  링크 생성은 발송이 아니다. 발행은 계속 dry-run이며 Solapi/실발송 코드는 없다.

## 권한

- `private.daily_report_shares`와 새 private helper는 public/anon/authenticated/service_role 모두 revoke.
- public RPC: overview·issue·revoke → authenticated, read → anon. service_role 없음. 모두 SECURITY DEFINER + `search_path=''`.
- 테이블 trigger가 승인된 daily_report의 정확한 revision/hash에만 share 행을 허용하고, 이후에는 폐기와 사용 카운터만 바뀐다.

## 혼합 버전 (마이그레이션 먼저)

마이그레이션을 먼저 적용한다. 프론트가 먼저 배포되면 학생 요약은 정확히 `public.student_portal_overview`가 없다는 오류에서만
"준비 중"을 보이고, 관리자 링크 버튼은 정확히 share RPC가 없다는 오류에서만 "DB 적용 전"을 보인다. 권한·네트워크 오류는 숨기지 않는다.

## 한계

- 보호자 계정·여러 자녀·전화번호 매칭은 없다. 링크를 가진 사람은 그 리포트 한 건을 볼 수 있다(bearer link).
- 읽기 RPC에 별도 rate limit은 없다(256bit 토큰이라 추측은 불가능하지만 호출량 제한은 API gateway에 의존).
- 링크 발송(알림톡) 자동화·포인트·월간 리포트·매쓰플랫 PDF는 이번 범위가 아니다.
