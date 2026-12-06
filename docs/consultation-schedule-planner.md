# 학습시간 배정 배포·복구 절차

## 대상

- 관리자 화면: `학습시간 배정`
- migration: `20261208500000_consultation_schedule_planner.sql`
- 용도: 상담 후 학습시간 결정을 기록하고 기존 활성 수강 시간표와 합쳐 학원 전체 동시 정원 6명을 강제한다.
- 이 기능은 상담 문의를 수강 등록으로 전환하거나 기존 고정 반 시간표를 자동 수정하지 않는다.

## 배포 순서

1. 전체 테스트, production build, 독립 DB·UI·release review가 통과한 **전체 commit SHA**를 기록한다.
2. `Supabase migrations` workflow를 해당 feature branch에서 실행한다.
   - `release_sha`: 검토를 통과한 전체 SHA
   - `mode`: `dry-run`
   - 적용 대상이 `20261208500000_consultation_schedule_planner.sql` 한 건뿐인지 확인한다.
3. 같은 `release_sha`로 workflow를 다시 실행한다.
   - `mode`: `apply`
   - `confirm`: `APPLY`
4. apply 성공 후 같은 SHA로 dry-run을 한 번 더 실행해 pending migration이 0건인지 확인한다.
5. PR을 main에 병합한다. 이 순서를 지켜야 main push로 배포되는 프런트가 DB보다 먼저 공개되지 않는다.
6. main의 정확한 merge SHA에 대한 Cloudflare Pages와 GitHub Pages 배포 성공을 확인한다.
7. `https://sequencemath.co.kr/admin/`을 캐시 우회 쿼리와 함께 열어 아래 운영 검증을 수행한다.

## 배포 후 검증

개인정보를 출력하거나 로그에 남기지 않는다. 실제 학생 대신 허용된 테스트 상담 기록을 사용하거나, 읽기 전용 catalog/RPC shape를 확인한다.

- `public.admin_schedule_planner()`와 `public.admin_save_schedule_assignment(...)`가 존재한다.
- 두 공개 함수는 `SECURITY DEFINER`, 빈 `search_path`, `authenticated`만 실행 가능하다.
- `anon`, `authenticated`, `service_role`이 assignment/request/audit 테이블을 직접 쓰지 못한다. 정원 직렬화는 내부 transaction advisory lock으로만 수행한다.
- 관리자 로그인 후 `학습시간 배정` 화면이 열리고 주간표가 표시된다.
- 상담 문의 선택 → 과정·단원 → 기본/집중 시간 입력 → 과정 구성 확인 → 저장이 된다.
- 기본은 평일 3일×120분, 집중은 평일 2일×120분+토요일 180분만 허용된다.
- 7번째 중첩 배정과 7번째 중첩 수강 등록은 모두 서버에서 `schedule capacity exceeded`로 거부된다.
- 기존 수업표의 일요일·운영시간 밖 실제 구간과 미래 시작 일정도 정원 검사에 포함되며, 화면 주간표는 현재 유효 일정만 표시한다.
- 다른 정원 변경이 진행 중이면 기다리며 교착하지 않고 SQLSTATE `40001`로 실패해 안전하게 재시도된다.
- 저장 후 revision이 증가하고 audit 1건이 생성되며 audit JSON에는 학생명·전화번호·과정명·단원명이 없다.
- 저장 중 다른 관리자 화면으로 이동했다 돌아와도 저장 버튼이 다시 활성화된다.
- 320px·375px에서 문서 전체 가로 overflow가 없고 주간표만 내부 스크롤된다.

## 장애 시 복구

이 migration은 추가형이며 기존 상담·수강 테이블의 데이터를 파괴하지 않는다. 운영 데이터가 생긴 뒤 즉시 down migration으로 테이블을 삭제하면 판단 기록과 audit가 유실될 수 있으므로 기본 복구는 다음과 같다.

1. 신규 저장을 중지하고 workflow run, exact SHA, 오류 시각을 기록한다.
2. 프런트를 직전 main commit으로 재배포해 `학습시간 배정` 메뉴를 숨긴다.
3. 신규 DB 객체와 이미 저장된 assignment/audit 데이터는 그대로 보존한다.
4. 권한·함수 문제는 새로운 append-only 교정 migration으로 수정한다. 적용된 migration 파일을 수정하거나 migration history를 위조하지 않는다.
5. 정원 trigger가 기존 수강 등록을 잘못 차단하는 긴급 장애라면, 원인을 재현한 교정 migration을 독립 검토한 뒤 trigger만 명시적으로 비활성화/교체한다. 테이블·audit 삭제는 별도 승인 없이는 수행하지 않는다.
6. 수정 후 dry-run → apply → zero-pending → 프런트 재배포 → 운영 검증 순서를 다시 따른다.

## 출결 PR #85와 통합

- 배정 migration `20261208500000`을 먼저 main과 운영 DB에 적용한다.
- 이후 출결 PR #85를 최신 main에 rebase/merge한다.
- `tests/helpers/ops-db.js` 충돌은 `20261208500000_consultation_schedule_planner.sql`, `20261209000000_attendance_auto_kiosk.sql`, `20261209010000_pause_redo_reporting.sql` 순서로 모두 유지한다.
- 결합 후 migration-chain, 학습시간 배정, 입학 전환, 출결, 보호자 outbox 테스트와 전체 회귀·build를 다시 실행한다.
- 출결 migration과 Edge Function은 새 exact SHA로 dry-run·독립 검토 후 배포한다.
