// Admin-side attendance-code issuance always goes through the authenticated attendance-code
// Edge Function. Browser code never calls the private-value database RPCs directly.
// Issuance has no server request-id idempotency yet: a lost response may hide a still-running issue,
// and a later `none`/`legacy_unavailable` read cannot prove otherwise. Until that exists, admin
// surfaces never offer issue/convert for those states; the current number stays retrievable.
export const ISSUANCE_UNAVAILABLE_COPY = '새 번호 발급·전환은 안전한 발급 기능이 준비될 때까지 일시적으로 사용할 수 없습니다.';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAttendanceCodeIssuer(invoke) {
  return async function issueAttendanceCode(studentId) {
    if (typeof studentId !== 'string' || !UUID_PATTERN.test(studentId)) throw new Error('저장된 학생만 출석번호를 발급할 수 있습니다.');
    const data = await invoke('attendance-code', { op: 'issue', student_id: studentId });
    if (!data || typeof data.code !== 'string' || !/^\d{6}$/.test(data.code)) throw new Error('출석번호 응답을 확인할 수 없습니다.');
    return { code: data.code, issue_kind: data.issue_kind === 'rotated' ? 'rotated' : 'issued' };
  };
}

export function createAttendanceCodeReader(client) {
  return async function readAttendanceCode(studentId) {
    if (typeof studentId !== 'string' || !UUID_PATTERN.test(studentId)) throw new Error('저장된 학생만 출석번호를 확인할 수 있습니다.');
    const { data, error } = await client.rpc('admin_read_attendance_code', { p_student_id: studentId });
    if (error) throw error;
    if (!data || typeof data !== 'object') throw new Error('출석번호 응답을 확인할 수 없습니다.');
    if (data.state === 'none' || data.state === 'legacy_unavailable') return { state: data.state };
    if (data.state !== 'retrievable' || typeof data.code !== 'string' || !/^\d{6}$/.test(data.code)) {
      throw new Error('출석번호 응답을 확인할 수 없습니다.');
    }
    return { state: 'retrievable', code: data.code };
  };
}
