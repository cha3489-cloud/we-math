# 입학관리 1단계 (상담 → 희망 시간표 → 등록 전환)

- DB: `supabase/migrations/20261205000000_admissions_enrollment.sql` (`20261116000000` 다음). 실데이터 seed 없음, 기존 행 수정·삭제 없음. 기존 함수를 앞으로의 동작만 바꾸도록 교체한다(시그니처·권한 유지): `audit_student_registry_row`(학생·보호자 감사 최소화), `admin_update_class_schedule`(시간표 행 → 반 행 잠금 후 중복·정원 변경), `admin_create_class_schedule`(반 행 잠금 후 중복 확인·추가), `claim_consultation_intake_submission(uuid)`(구 Edge 호환, 실패 건 재선점 시 지문 초기화).
- 목록: `admin_admissions_board(p_state, p_offset, p_limit)` — 건수 타일은 전체 대상 기준, 목록·total·has_more는 선택한 단계 기준으로 서버에서 필터·페이지(최대 100건). 필터 없음 = 진행 중 단계. 화면은 50건씩 불러오고 ‘더 보기’로 이어 붙이며, 필터 변경·변경 작업 후에는 첫 페이지로 돌아간다.
- 공개 상담 접수: `consultation_intake_submissions.payload_fingerprint`(검증된 입력의 SHA-256)와 `claim_consultation_intake_submission(uuid, text)`. 새 Edge는 원장 기록·Notion 작성 전에 지문 결합 선점을 먼저 한다. 지문 없는 기존 행이나 다른 지문은 409(conflict) — 브라우저가 접수 번호를 버린다. 새 선점 RPC가 없을 때(DB 미적용)만 기존 흐름으로 동작한다. 선점 후 원장 기록 실패 시 선점을 해제해 바로 재시도할 수 있다.
- 관리자 화면: `/admin/` → 학생 › **입학관리** (`src/portal/admissions-admin.js`, `src/portal/admissions.js`).
- 공개 상담 신청: `consultation-intake` Edge Function이 검증한 같은 접수를 Notion 저장 **전에** `service_record_admission_inquiry`(service_role 전용)로 기록한다. 같은 접수 ID + 같은 정규화 내용일 때만 멱등(`duplicate`). 같은 ID에 내용(학생·학년·연락처·답변)이 다르면 `admission request conflict`(23505 → 409)이고 Edge Function은 Notion에 쓰지 않고 409로 응답한다. 홈페이지 폼은 내용이 바뀌면 새 접수 ID를 쓰고, 409 충돌을 받으면 ID를 버린다.
  - 마이그레이션 적용 전에는 정확히 "그 RPC가 없음"(PGRST202/42883) 응답일 때만 Notion 단독 접수로 계속한다. 권한·네트워크·기타 오류는 503으로 실패시키며 Notion에도 쓰지 않는다(재시도 시 같은 접수 ID로 중복 없이 기록).
  - 습관 진단(habit-diagnostic)은 입학 상담이 아니므로 기록하지 않는다.

## 상태

`new 신규 접수 → contacted 연락 완료 → consult_scheduled 상담 예약(일시 필수) → consulted 상담 완료 → decision_pending 결정 대기 → enrolled 등록 전환`

- 진행 중 어느 단계에서든 `closed 종료`, 종료 → `contacted`(다시 진행), 상담 예약 → `contacted`(예약 취소).
- `enrolled`는 `admin_convert_admission`으로만 도달하며 이후 변경 불가.
- 모든 변경은 revision CAS(오래된 화면에서의 변경은 충돌로 거절)와 `operations_audit`(불변) 기록. 감사 JSON은 허용 목록(식별자·경로·상태·revision·상담 일시·희망 시간표·전환 결과·작성자·시각)만 담고 학생/보호자 이름·연락처·학년·메모·접수 답변은 담지 않는다.
- 이 마이그레이션 이후 `student_registry_audit`의 학생 행은 식별자·상태·날짜만, 보호자 행은 식별자·`is_primary`·`has_name`/`has_phone` 플래그만 남긴다(과거 행은 그대로).
- 직접 등록의 요청 ID도 같은 규칙: 화면은 입력값이 그대로일 때만 같은 ID로 재시도하고, 서버는 같은 ID·다른 내용을 충돌로 거절한다.

## 잔여석

한 반(class_group)의 학생은 그 반의 모든 주간 시간표에 참석하므로
`잔여석 = 반의 운영 중 시간표 최소 정원 − 반의 active 수강 수`. 화면과 등록 확정이 같은 서버 함수를 쓴다.
희망 시간표 저장만으로는 자리를 잡아두지 않는다(예약 유지시간은 0단계 운영 규칙 확정 후).
각 순위는 고른 시간이 속한 **반 전체 시간표**를 뜻한다(등록은 반 단위). 그래서 1·2순위가 같은 반이면 DB가 거절한다.

## 등록 전환 (`admin_convert_admission`)

한 트랜잭션에서: 상담 행 잠금 → 선택한 시간표 행 잠금 → 반 행 잠금(→ 과정 행 공유 잠금) → 잠근 행으로 운영 여부 확인 → 잔여석 재계산 → 학생+보호자 생성(또는 관리자가 **명시적으로** 고른 기존 학생 연결) → 수강 생성 → 상담 `enrolled`.

- 같은 연락처의 기존 학생은 후보로만 보여 주며 자동 병합하지 않는다.
- 이미 전환된 상담을 다시 확정하면 같은 학생/수강을 돌려준다(중복 생성 없음).
- 같은 과정에 이미 active 수강이 있는 학생 연결, 정원 초과는 거절되며 어떤 행도 남지 않는다.
- 입력값은 등록일이며, 첫 수업은 등록일 이후 반이 실제로 수업하는 첫 날짜로 서버가 계산해 `first_class_on`으로 돌려준다(화면도 확인 단계에서 같은 규칙으로 표시). 등록일 이후 수업이 없으면 거절한다.
- 입학 문자·첫 수업 안내 발송은 하지 않는다(dry-run 유지).
