// Read-only data access for 학생 360도 통합 상세: only the two bounded admin RPCs. No table reads,
// no broad PII list, no writes. Invalid input is rejected before any request is sent.
import { HISTORY_PAGE_SIZE, SECTION_KEYS, isStudentUuid } from './student-360.js';

export function createStudent360Repository(client) {
  async function call(fn, args) {
    const response = await client.rpc(fn, args);
    if (response?.error) throw response.error;
    return response?.data ?? null;
  }
  const requireStudent = (studentId) => {
    if (!isStudentUuid(studentId)) throw new Error('올바른 학생 ID가 아닙니다.');
  };
  return {
    async summary(studentId) {
      requireStudent(studentId);
      return call('admin_student_360', { p_student_id: studentId });
    },
    async history(studentId, section, cursor = null, limit = HISTORY_PAGE_SIZE) {
      requireStudent(studentId);
      if (!SECTION_KEYS.includes(section)) throw new Error('알 수 없는 이력 구간입니다.');
      return call('admin_student_360_history', {
        p_student_id: studentId,
        p_section: section,
        p_before_at: cursor?.before_at ?? null,
        p_before_id: cursor?.before_id ?? null,
        p_limit: limit,
      });
    },
  };
}
