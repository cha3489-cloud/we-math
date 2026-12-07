# 관리자 출석번호 재확인 경계

- 입구 키오스크의 6자리 출석번호는 전화번호+PIN 로그인과 별개다. 검증은 기존처럼 `student_attendance_codes.code_verifier`의 HMAC 경로만 사용한다.
- 현재 번호의 재확인을 위해 **현재 활성 번호 한 건의 평문**을 `private.student_attendance_code_values`에 저장한다. 이는 복호화 가능한 값을 저장하는 at-rest 보안 절충이다. DB 백업/DB 소유자 수준에서는 평문이 노출될 수 있으므로 백업과 DB 관리자 권한 보호가 필요하다.
- 이 private 테이블은 `PUBLIC`, `anon`, `authenticated`, `service_role`에 모든 직접 권한을 회수한다. 브라우저가 호출할 수 있는 읽기 경로는 `public.admin_read_attendance_code(uuid)`뿐이며, 이 함수는 `auth.uid()`와 활성 관리자 `public.is_admin()`을 모두 확인한다.
- 발급은 Edge Function이 사용자 JWT를 `auth.getUser()`로 검증하고 활성 관리자 여부를 확인한 뒤, canonical 사용자 ID와 난수 6자리/HMAC verifier를 service-role 전용 `public.service_issue_attendance_code(uuid,uuid,text,text)`에 전달한다. 이 RPC는 전달된 actor가 현재 활성 관리자임을 DB에서 다시 확인하고, 기존 verifier 폐기·새 verifier 삽입·private 현재값 교체를 한 트랜잭션으로 처리한다. `PUBLIC`/`anon`/`authenticated`에는 실행 권한이 없으며 기존 verifier-only 및 raw browser 발급 RPC는 폐기한다.
- 배포 순서는 **DB migration 먼저, Edge Function 즉시 다음**으로 고정한다. 중간 구간의 구버전 Edge 발급은 권한 오류로 fail-closed되며 조회·키오스크 검증은 유지된다. Edge를 먼저 배포하면 아직 없는 service RPC를 호출하므로 금지한다.
- 발급과 폐기는 모두 같은 `students` 행을 `FOR UPDATE`로 잠근 뒤 코드 상태를 바꾼다. 존재하지 않거나 탈퇴한 학생은 `student not found`, 활성 코드가 없는 재학생은 `no active attendance code`로 처리한다.
- 번호는 학생 목록, 학생/회원 API, 학생 360 응답, 감사 메타데이터에 포함하지 않는다. 관리자 학생 상세를 연 뒤 선택된 학생 번호만 별도 RPC로 지연 조회한다.
- 화면 값은 상세 닫기·학생 변경·탭 이동·로그아웃·`pagehide` 때 즉시 지우고, epoch/선택 학생 검증으로 늦은 비동기 응답을 폐기한다. `localStorage`/`sessionStorage`에는 저장하지 않는다.
