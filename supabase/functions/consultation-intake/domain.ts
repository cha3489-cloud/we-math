export type ConsultationInput = {
  studentName?: unknown;
  parentPhone?: unknown;
  grade?: unknown;
  learningType?: unknown;
  difficulties?: unknown;
  studyHabit?: unknown;
  learningGoal?: unknown;
  message?: unknown;
  contactTimes?: unknown;
  privacyConsent?: unknown;
  website?: unknown;
  submissionId?: unknown;
};

export type ValidatedConsultation = {
  studentName: string;
  parentPhone: string;
  grade: string;
  learningType: string;
  difficulties: string[];
  studyHabit: string;
  learningGoal: string;
  message: string;
  contactTimes: string[];
  privacyConsent: true;
  submissionId: string;
};

const grades = new Set([
  '초등 저학년 (1–3학년)',
  '초등 고학년 (4–6학년)',
  '중학교 1학년',
  '중학교 2학년',
  '중학교 3학년',
  '고등학교 1학년',
  '고등학교 2학년',
  '고등학교 3학년 (수능)',
]);
const difficultyOptions = new Set([
  '개념 이해', '문제 해석', '계산', '풀이 습관',
  '학습 습관', '학습 자신감', '진도 부적응', '기타',
]);
const habitOptions = new Set(['있음', '부분적으로 있음', '없음', '확인 필요']);
const contactOptions = new Set([
  '오전 9시 ~ 12시', '점심시간(12시 ~ 1시)', '오후 1시 ~ 6시',
  '저녁 6시 이후', '주말', '기타',
]);
const learningTypeOptions = new Set([
  '대형학원', '소규모학원', '과외', '인강', '혼자 공부', '기타',
]);

function text(value: unknown, label: string, max: number) {
  const normalized = String(value ?? '').trim();
  if (!normalized) throw new Error(`${label}을(를) 입력해주세요.`);
  if (normalized.length > max) throw new Error(`${label}이(가) 너무 깁니다.`);
  return normalized;
}

function optionalText(value: unknown, label: string, max: number) {
  const normalized = String(value ?? '').trim();
  if (normalized.length > max) throw new Error(`${label}이(가) 너무 깁니다.`);
  return normalized;
}

function selections(value: unknown, label: string, allowed: Set<string>, required: boolean, max: number) {
  if (!Array.isArray(value)) throw new Error(`${label}을(를) 선택해주세요.`);
  const normalized = [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
  if (required && normalized.length === 0) throw new Error(`${label}을(를) 선택해주세요.`);
  if (normalized.length > max || normalized.some((item) => !allowed.has(item))) {
    throw new Error(`${label} 선택값이 올바르지 않습니다.`);
  }
  return normalized;
}

export function validateConsultationInput(input: ConsultationInput): ValidatedConsultation {
  if (String(input.website ?? '').trim()) throw new Error('접수할 수 없습니다.');
  const studentName = text(input.studentName, '학생 이름', 40);
  const parentPhoneInput = String(input.parentPhone ?? '').trim();
  if (!/^[0-9 -]+$/.test(parentPhoneInput)) throw new Error('연락처를 확인해주세요.');
  const parentPhone = parentPhoneInput.replace(/[ -]/g, '');
  if (!/^01[016789][0-9]{7,8}$/.test(parentPhone)) throw new Error('연락처를 확인해주세요.');
  const grade = text(input.grade, '학년', 30);
  if (!grades.has(grade)) throw new Error('학년 선택값이 올바르지 않습니다.');
  const learningType = text(input.learningType, '기존 학습 형태', 100);
  if (!learningTypeOptions.has(learningType)) throw new Error('기존 학습 형태 선택값이 올바르지 않습니다.');
  const difficulties = selections(input.difficulties, '어려움', difficultyOptions, true, 3);
  const studyHabit = text(input.studyHabit, '학습 습관', 30);
  if (!habitOptions.has(studyHabit)) throw new Error('학습 습관 선택값이 올바르지 않습니다.');
  const learningGoal = text(input.learningGoal, '학습 목표', 500);
  const message = optionalText(input.message, '추가 문의', 1000);
  const contactTimes = selections(input.contactTimes ?? [], '연락 가능 시간', contactOptions, false, 3);
  if (input.privacyConsent !== true) throw new Error('개인정보 수집·이용에 동의해주세요.');
  const submissionId = String(input.submissionId ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(submissionId)) {
    throw new Error('접수 식별자가 올바르지 않습니다.');
  }
  return {
    studentName, parentPhone, grade, learningType, difficulties,
    studyHabit, learningGoal, message, contactTimes, privacyConsent: true, submissionId,
  };
}

const admissionLedgerFunction = 'service_record_admission_inquiry';

// The same validated submission recorded in the Supabase admissions ledger (idempotent by submission id).
export function admissionLedgerPayload(input: ValidatedConsultation) {
  return {
    p_submission_id: input.submissionId,
    p_student_name: input.studentName,
    p_grade: input.grade,
    p_guardian_phone: input.parentPhone,
    p_intake: {
      learningType: input.learningType,
      difficulties: input.difficulties,
      studyHabit: input.studyHabit,
      learningGoal: input.learningGoal,
      message: input.message,
      contactTimes: input.contactTimes,
    },
  };
}

// True only when PostgREST/Postgres reports that exactly the recorder RPC does not exist yet
// (migration not applied). Permission, network and every other error must fail closed.
export function isMissingAdmissionLedger(status: number, body: unknown) {
  if (!body || typeof body !== 'object') return false;
  const { code, message } = body as { code?: unknown; message?: unknown };
  if (typeof message !== 'string') return false;
  const name = `public.${admissionLedgerFunction}`;
  if (code === 'PGRST202' && status === 404) {
    return message.includes(`${name}(`) || message.includes(`${name} `) || message.endsWith(name);
  }
  if (code === '42883') return message.includes(`${name}(`);
  return false;
}

// True only for the recorder's own idempotency conflict: the submission id was already recorded
// with different content (Postgres 23505 'admission request conflict', which PostgREST maps to 409).
export function isAdmissionLedgerConflict(status: number, body: unknown) {
  if (status !== 409 || !body || typeof body !== 'object') return false;
  const { code, message } = body as { code?: unknown; message?: unknown };
  return code === '23505' && message === 'admission request conflict';
}

// Canonical JSON (sorted object keys, arrays kept in order) so the same validated payload always
// hashes the same, whatever key order the object was built in.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// SHA-256 (hex) of the normalized validated payload. The claim binds the submission id to it, so a
// reused id with other content is a conflict before anything is written.
export async function consultationPayloadFingerprint(input: ValidatedConsultation | ValidatedHabitDiagnostic) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(input)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const claimFunction = 'public.claim_consultation_intake_submission';

// True only when exactly the fingerprint-aware claim (uuid, text) is missing (new Edge, old DB).
// The one-argument claim existing, permission and every other error must not count as missing.
export function isMissingBoundClaim(status: number, body: unknown) {
  if (!body || typeof body !== 'object') return false;
  const { code, message } = body as { code?: unknown; message?: unknown };
  if (typeof message !== 'string') return false;
  if (code === 'PGRST202' && status === 404) {
    return message.includes(`${claimFunction}(`) && message.includes('p_payload_fingerprint');
  }
  if (code === '42883') return message.includes(`${claimFunction}(uuid, text)`);
  return false;
}

const richText = (content: string) => content ? [{ text: { content } }] : [];
const heading = (content: string) => ({
  object: 'block', type: 'heading_2', heading_2: { rich_text: richText(content) },
});
const paragraph = (content: string) => ({
  object: 'block', type: 'paragraph', paragraph: { rich_text: richText(content) },
});

export const submissionMarker = (submissionId: string) => `[홈페이지 접수 ID: ${submissionId}]`;

export function buildNotionPage(databaseId: string, input: ValidatedConsultation) {
  const contactTimes = input.contactTimes.map((name) => name === '주말' ? '주말만 가능' : name);
  const detail = [
    `학년: ${input.grade}`,
    `기존 학습 형태: ${input.learningType}`,
    `어려움: ${input.difficulties.join(', ')}`,
    `학습 습관: ${input.studyHabit}`,
    `학습 목표: ${input.learningGoal}`,
    input.message ? `추가 문의: ${input.message}` : '',
    `연락 가능 시간: ${contactTimes.join(', ') || '미지정'}`,
  ].filter(Boolean).join('\n');
  return {
    parent: { database_id: databaseId },
    properties: {
      '이름': { title: richText(input.studentName) },
      '학부모연락처': { phone_number: input.parentPhone },
      '간단 전화상담이 가능한 시간': { multi_select: contactTimes.map((name) => ({ name })) },
      '접수유형': { select: { name: '온라인 상담' } },
      '학생학년': { rich_text: richText(input.grade) },
      '처리상태': { select: { name: '신규접수' } },
      '개인정보동의': { checkbox: true },
      '홈페이지접수ID': { rich_text: richText(submissionMarker(input.submissionId)) },
    },
    children: [
      heading('홈페이지 상담 접수'),
      paragraph(detail),
      paragraph(submissionMarker(input.submissionId)),
    ],
  };
}

export type HabitDiagnosticInput = {
  kind?: unknown;
  questionnaireVersion?: unknown;
  respondent?: unknown;
  grade?: unknown;
  studentName?: unknown;
  parentPhone?: unknown;
  answers?: unknown;
  privacyConsent?: unknown;
  marketingConsent?: unknown;
  guardianConsent?: unknown;
  website?: unknown;
  submissionId?: unknown;
};

export type ValidatedHabitDiagnostic = {
  kind: 'habit-diagnostic';
  questionnaireVersion: 'habit-v1' | 'habit-v2' | 'habit-v3';
  respondent: 'parent' | 'student';
  grade: string;
  studentName: string;
  parentPhone: string;
  answers: Array<number | 'u'>;
  privacyConsent: true;
  marketingConsent: boolean;
  guardianConsent: boolean;
  submissionId: string;
};

const habitGrades = new Set(['초4', '초5', '초6', '중1', '중2', '중3', '고1', '고2', '고3']);
const under14Grades = new Set(['초4', '초5', '초6', '중1']);
const reverseQuestionIndexes = new Set([2, 5, 8, 10, 14]);
const habitDomainKeys = ['concept', 'repeat', 'wrong', 'self', 'routine'] as const;
const habitDomainLabels = {
  concept: '개념 이해', repeat: '반복·복습', wrong: '오답 관리', self: '스스로 푸는 힘', routine: '학습 루틴',
};
export function evaluateHabitDiagnostic(answers: Array<number | 'u'>) {
  const raw = { concept: 0, repeat: 0, wrong: 0, self: 0, routine: 0 };
  let unknown = 0;
  answers.forEach((answer, index) => {
    let score = answer === 'u' ? 1 : answer;
    if (answer === 'u') unknown += 1;
    else if (reverseQuestionIndexes.has(index)) score = 3 - score;
    raw[habitDomainKeys[Math.floor(index / 3)]] += score;
  });
  const percent = Object.fromEntries(
    habitDomainKeys.map((key) => [key, Math.round(raw[key] / 9 * 100)]),
  ) as Record<(typeof habitDomainKeys)[number], number>;
  const total = Math.round(Object.values(raw).reduce((sum, value) => sum + value, 0) / 45 * 100);
  const level = total >= 80 ? { step: 4, name: '반복 설계형' }
    : total >= 60 ? { step: 3, name: '성장 대기형' }
    : total >= 40 ? { step: 2, name: '노력 누수형' }
    : { step: 1, name: '루틴 재설계형' };
  const sorted = [...habitDomainKeys].sort((a, b) => percent[a] - percent[b]);
  const weak = sorted.filter((key) => percent[key] < 75).slice(0, 2);
  if (!weak.length) weak.push(sorted[0]);
  return { raw, percent, total, level, weak, unknown };
}

export function validateHabitDiagnosticInput(input: HabitDiagnosticInput): ValidatedHabitDiagnostic {
  if (String(input.website ?? '').trim()) throw new Error('접수할 수 없습니다.');
  if (input.kind !== 'habit-diagnostic') throw new Error('접수 유형이 올바르지 않습니다.');
  const questionnaireVersion = input.questionnaireVersion ?? 'habit-v1';
  if (questionnaireVersion !== 'habit-v1' && questionnaireVersion !== 'habit-v2' && questionnaireVersion !== 'habit-v3') {
    throw new Error('문항 버전이 올바르지 않습니다.');
  }
  if (input.respondent !== 'parent' && input.respondent !== 'student') throw new Error('응답자를 선택해주세요.');
  const grade = text(input.grade, '학년', 10);
  if (!habitGrades.has(grade)) throw new Error('학년 선택값이 올바르지 않습니다.');
  const studentName = text(input.studentName, '학생 이름', 40);
  const parentPhoneInput = String(input.parentPhone ?? '').trim();
  if (!/^[0-9 -]+$/.test(parentPhoneInput)) throw new Error('연락처를 확인해주세요.');
  const parentPhone = parentPhoneInput.replace(/[ -]/g, '');
  if (!/^01[016789][0-9]{7,8}$/.test(parentPhone)) throw new Error('연락처를 확인해주세요.');
  if (!Array.isArray(input.answers) || input.answers.length !== 15) throw new Error('15개 질문에 모두 응답해주세요.');
  if (input.answers.some((answer) => answer !== 'u'
    && (typeof answer !== 'number' || !Number.isInteger(answer) || answer < 0 || answer > 3))) {
    throw new Error('진단 응답이 올바르지 않습니다.');
  }
  const answers = input.answers as Array<number | 'u'>;
  if (input.respondent === 'student' && answers.includes('u')) throw new Error('학생 응답에는 잘 모르겠어요를 선택할 수 없습니다.');
  if (input.privacyConsent !== true) throw new Error('개인정보 수집·이용에 동의해주세요.');
  if (input.respondent === 'student' && under14Grades.has(grade) && input.guardianConsent !== true) {
    throw new Error('만 14세 미만 학생은 법정대리인 동의가 필요합니다.');
  }
  const submissionId = String(input.submissionId ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(submissionId)) {
    throw new Error('접수 식별자가 올바르지 않습니다.');
  }
  return {
    kind: 'habit-diagnostic', questionnaireVersion, respondent: input.respondent, grade, studentName, parentPhone,
    answers, privacyConsent: true, marketingConsent: input.marketingConsent === true,
    guardianConsent: input.guardianConsent === true, submissionId,
  };
}

export function buildHabitDiagnosticNotionPage(databaseId: string, input: ValidatedHabitDiagnostic) {
  const result = evaluateHabitDiagnostic(input.answers);
  const scoreLine = habitDomainKeys.map((key) => `${habitDomainLabels[key]} ${result.percent[key]}`).join(' · ');
  const answerLine = input.answers.map((answer) => answer === 'u' ? '?' : String(answer + 1)).join(',');
  const weakLabels = result.weak.map((key) => habitDomainLabels[key]).join(', ');
  const detail = [
    `[수학 공부 습관 진단] ${result.level.step}단계 ${result.level.name} · 종합 ${result.total}점`,
    `문항 버전: ${input.questionnaireVersion}`,
    `응답자: ${input.respondent === 'parent' ? '학부모' : '학생'} · 실제 학년: ${input.grade}`,
    `영역별: ${scoreLine}`,
    `우선 확인: ${weakLabels}`,
    `잘 모르겠어요: ${result.unknown}개 · 마케팅 동의: ${input.marketingConsent ? 'Y' : 'N'} · 법정대리인 동의: ${input.guardianConsent ? 'Y' : 'N'}`,
    `응답: ${answerLine}`,
    submissionMarker(input.submissionId),
  ].join('\n');
  return {
    parent: { database_id: databaseId },
    properties: {
      '이름': { title: richText(input.studentName) },
      '학부모연락처': { phone_number: input.parentPhone },
      '접수유형': { select: { name: '학습습관 진단' } },
      '학생학년': { rich_text: richText(input.grade) },
      '처리상태': { select: { name: '신규접수' } },
      '응답구분': { select: { name: input.respondent === 'parent' ? '학부모' : '학생' } },
      '진단총점': { number: result.total },
      '개인정보동의': { checkbox: true },
      '마케팅동의': { checkbox: input.marketingConsent },
      '법정대리인동의': { checkbox: input.guardianConsent },
      '홈페이지접수ID': { rich_text: richText(submissionMarker(input.submissionId)) },
    },
    children: [
      heading('학습습관 진단 결과'),
      paragraph(detail),
    ],
  };
}
