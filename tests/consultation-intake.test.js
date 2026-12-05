import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  admissionLedgerPayload,
  buildNotionPage,
  isAdmissionLedgerConflict,
  isMissingAdmissionLedger,
  consultationPayloadFingerprint,
  isMissingBoundClaim,
  validateConsultationInput,
} from '../supabase/functions/consultation-intake/domain.ts';
import { claimConsultationIntake } from '../supabase/functions/consultation-intake/claim-flow.ts';

const root = resolve(import.meta.dirname, '..');
const read = (path) => readFileSync(resolve(root, path), 'utf8');

const validInput = {
  studentName: ' 홍길동 ',
  parentPhone: '010-1234-5678',
  grade: '중학교 2학년',
  learningType: '대형학원',
  difficulties: ['개념 이해', '학습 자신감'],
  studyHabit: '부분적으로 있음',
  learningGoal: '중2 과정의 개념을 다시 정리하고 싶습니다.',
  message: '전화 전에 문자 부탁드립니다.',
  contactTimes: ['저녁 6시 이후'],
  privacyConsent: true,
  website: '',
  submissionId: '4f61bbcc-577d-4da8-a96c-0f83d50331d6',
};

describe('public consultation intake', () => {
  it('normalizes the five diagnostic fields and parent contact data', () => {
    expect(validateConsultationInput(validInput)).toEqual({
      studentName: '홍길동',
      parentPhone: '01012345678',
      grade: '중학교 2학년',
      learningType: '대형학원',
      difficulties: ['개념 이해', '학습 자신감'],
      studyHabit: '부분적으로 있음',
      learningGoal: '중2 과정의 개념을 다시 정리하고 싶습니다.',
      message: '전화 전에 문자 부탁드립니다.',
      contactTimes: ['저녁 6시 이후'],
      privacyConsent: true,
      submissionId: '4f61bbcc-577d-4da8-a96c-0f83d50331d6',
    });
  });

  it.each([
    [{ ...validInput, studentName: '' }, '학생 이름'],
    [{ ...validInput, parentPhone: '1234' }, '연락처'],
    [{ ...validInput, parentPhone: 'call 010-1234-5678' }, '연락처'],
    [{ ...validInput, grade: '' }, '학년'],
    [{ ...validInput, learningType: '' }, '기존 학습 형태'],
    [{ ...validInput, learningType: '임의 입력' }, '기존 학습 형태 선택값'],
    [{ ...validInput, difficulties: [] }, '어려움'],
    [{ ...validInput, studyHabit: '' }, '학습 습관'],
    [{ ...validInput, learningGoal: '' }, '학습 목표'],
    [{ ...validInput, privacyConsent: false }, '개인정보'],
    [{ ...validInput, website: 'spam.example' }, '접수할 수 없습니다'],
    [{ ...validInput, submissionId: 'not-a-uuid' }, '접수 식별자'],
  ])('rejects invalid or automated input', (input, message) => {
    expect(() => validateConsultationInput(input)).toThrow(message);
  });

  it.each(['대형학원', '소규모학원', '과외', '인강', '혼자 공부', '기타'])(
    'accepts the UI learning type allowlist value %s',
    (learningType) => {
      expect(validateConsultationInput({ ...validInput, learningType }).learningType).toBe(learningType);
    },
  );

  it('maps a validated request to the 11-template consultation database contract', () => {
    const validated = validateConsultationInput(validInput);
    const page = buildNotionPage('4aa1bec4-97ad-83f3-b4e8-01445090b75f', validated);

    expect(page.parent).toEqual({ database_id: '4aa1bec4-97ad-83f3-b4e8-01445090b75f' });
    expect(page.properties['이름'].title[0].text.content).toBe('홍길동');
    expect(page.properties['학부모연락처'].phone_number).toBe('01012345678');
    expect(page.properties['학생학년'].rich_text[0].text.content).toBe('중학교 2학년');
    expect(page.properties['접수유형'].select.name).toBe('온라인 상담');
    expect(page.properties['처리상태'].select.name).toBe('신규접수');
    expect(page.properties['개인정보동의'].checkbox).toBe(true);
    expect(page.properties['홈페이지접수ID'].rich_text[0].text.content).toContain(validInput.submissionId);
    expect(page.properties['간단 전화상담이 가능한 시간'].multi_select).toEqual([{ name: '저녁 6시 이후' }]);
    const body = JSON.stringify(page.children);
    for (const value of ['기존 학습 형태: 대형학원', '어려움: 개념 이해, 학습 자신감', '학습 습관: 부분적으로 있음', '중2 과정의 개념', '전화 전에 문자']) {
      expect(body).toContain(value);
    }
  });

  it('requires server-side rate limiting backed by a service-only RPC', () => {
    const edge = read('supabase/functions/consultation-intake/index.ts');
    const migration = read('supabase/migrations/20260804045106_consultation_intake_rate_limit.sql');

    expect(edge).toContain('checkConsultationRateLimit');
    expect(edge).toContain('CONSULTATION_RATE_LIMIT_SALT');
    expect(edge).toContain('check_consultation_intake_rate_limit');
    expect(edge).toContain("request.headers.get('cf-connecting-ip')");
    expect(edge).not.toContain("request.headers.get('x-forwarded-for')");
    expect(edge).not.toContain("request.headers.get('x-real-ip')");
    expect(edge).toContain("hash('ip', clientIp)");
    expect(edge).toContain("hash('phone', parentPhone)");
    expect(edge).toContain('p_max_requests: 20');
    expect(edge).toContain('p_max_requests: 3');
    expect(edge).toContain("Deno.env.get('CONSULTATION_SERVICE_ROLE_KEY')");
    expect(edge).not.toContain("Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')");
    expect(edge).toContain("'apikey': serviceRoleKey");
    expect(edge).toContain("'authorization': `Bearer ${serviceRoleKey}`");
    expect(edge).toContain('signal: AbortSignal.timeout(rpcTimeoutMs)');
    expect(migration).toContain('enable row level security');
    expect(migration).toContain('grant execute on function public.check_consultation_intake_rate_limit(text, integer) to service_role');
    expect(migration).toContain("interval '1 hour'");
    expect(migration).toContain('consultation_intake_rate_limits_window_started_at_idx');
  });

  it('claims a service-only UUID ledger before Notion and completes or releases it explicitly', () => {
    const edge = read('supabase/functions/consultation-intake/index.ts');
    const migration = read('supabase/migrations/20260804045106_consultation_intake_rate_limit.sql');

    for (const action of ['claim', 'complete', 'fail']) {
      expect(edge).toContain(`${action}_consultation_intake_submission`);
      expect(migration).toContain(`public.${action}_consultation_intake_submission`);
    }
    expect(edge.indexOf('await checkConsultationRateLimit')).toBeLessThan(edge.indexOf('await claimConsultationIntake('));
    expect(edge.indexOf('await claimConsultationIntake(')).toBeLessThan(edge.indexOf('await fetch(notionUrl'));
    expect(edge).toContain("decision.kind === 'completed'");
    expect(edge).toContain('deduplicated: true');
    expect(edge).toContain("decision.kind === 'pending'");
    expect(edge).toContain("decision.claim === 'reconcile'");
    expect(edge).toContain('findNotionPageBySubmission');
    expect(edge).toContain('/v1/data_sources/${dataSourceId}/query');
    expect(edge).toContain("property: '홈페이지접수ID'");
    expect(edge).toContain('submissionMarker(submissionId)');
    expect(edge).toContain('}, 409)');
    expect(edge).toContain('signal: AbortSignal.timeout(notionTimeoutMs)');
    expect(edge).toContain("'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info'");
    expect(edge).toContain('if (notionResponse.status < 500) await failSubmission');
    expect(edge).not.toContain('trackingDelayed: true');
    expect(edge).toContain('status === 204 ? null');
    expect(migration).toContain('submission_id uuid primary key');
    expect(migration).toContain('notion_page_id text');
    expect(migration).toContain("interval '2 minutes'");
    expect(migration).toContain('consultation_intake_submissions_updated_at_idx');
    expect(migration).toContain('alter table public.consultation_intake_submissions enable row level security');
    expect(migration).toMatch(/revoke all on function public[.]claim_consultation_intake_submission\(uuid\) from public, anon, authenticated/);
    expect(migration).toMatch(/grant execute on function public[.]claim_consultation_intake_submission\(uuid\) to service_role/);
    expect(migration).toMatch(/grant execute on function public[.]complete_consultation_intake_submission\(uuid, text\) to service_role/);
  });

  it('keeps Notion credentials server-side and configures the function as public with in-function checks', () => {
    const edge = read('supabase/functions/consultation-intake/index.ts');
    const config = read('supabase/config.toml');
    const deployWorkflow = read('.github/workflows/supabase-function-deploy.yml');
    const browser = read('src/main.js');

    expect(edge).toContain("Deno.env.get('NOTION_API_KEY')");
    expect(edge).toContain("Deno.env.get('NOTION_CONSULTATION_DATABASE_ID')");
    expect(edge).toContain('isAllowedOrigin');
    expect(edge).toContain("https://api.notion.com/v1/pages");
    expect(config).toMatch(/\[functions[.]consultation-intake\]\s+verify_jwt = false/);
    expect(deployWorkflow).toContain('NOTION_CONSULTATION_DATABASE_ID: 4aa1bec497ad83f3b4e801445090b75f');
    expect(deployWorkflow).toContain('supabase secrets set NOTION_CONSULTATION_DATABASE_ID');
    expect(browser).not.toMatch(/NOTION_API|secret_/);
  });
});

describe('consultation intake → Supabase admissions ledger', () => {
  it('records exactly the validated submission, keyed by its submission id', () => {
    const validated = validateConsultationInput(validInput);
    expect(admissionLedgerPayload(validated)).toEqual({
      p_submission_id: '4f61bbcc-577d-4da8-a96c-0f83d50331d6',
      p_student_name: '홍길동',
      p_grade: '중학교 2학년',
      p_guardian_phone: '01012345678',
      p_intake: {
        learningType: '대형학원',
        difficulties: ['개념 이해', '학습 자신감'],
        studyHabit: '부분적으로 있음',
        learningGoal: '중2 과정의 개념을 다시 정리하고 싶습니다.',
        message: '전화 전에 문자 부탁드립니다.',
        contactTimes: ['저녁 6시 이후'],
      },
    });
  });

  it('treats only the exact missing recorder RPC as a not-yet-migrated backend', () => {
    const missing = { code: 'PGRST202', message: 'Could not find the function public.service_record_admission_inquiry(p_grade, p_guardian_phone, p_intake, p_student_name, p_submission_id) in the schema cache' };
    expect(isMissingAdmissionLedger(404, missing)).toBe(true);
    expect(isMissingAdmissionLedger(404, { code: '42883', message: 'function public.service_record_admission_inquiry(uuid, text, text, text, jsonb) does not exist' })).toBe(true);
    expect(isMissingAdmissionLedger(404, { ...missing, message: 'Could not find the function public.service_record_admission_inquiry_v2 in the schema cache' })).toBe(false);
    expect(isMissingAdmissionLedger(404, { code: 'PGRST202', message: 'Could not find the function public.other_rpc in the schema cache' })).toBe(false);
    expect(isMissingAdmissionLedger(401, { code: '42501', message: 'permission denied for function service_record_admission_inquiry' })).toBe(false);
    expect(isMissingAdmissionLedger(500, null)).toBe(false);
    expect(isMissingAdmissionLedger(503, { message: 'service_record_admission_inquiry' })).toBe(false);
  });

  it('records the consultation server-side (inside the claim flow) before writing Notion, failing closed on real errors', () => {
    const edge = read('supabase/functions/consultation-intake/index.ts');
    expect(edge).toContain('/rest/v1/rpc/service_record_admission_inquiry`');
    expect(edge).toContain('admissionLedgerPayload(input)');
    expect(edge).toContain('isMissingAdmissionLedger(');
    expect(edge.indexOf('await checkConsultationRateLimit')).toBeLessThan(edge.indexOf('await claimConsultationIntake('));
    expect(edge.indexOf('await claimConsultationIntake(')).toBeLessThan(edge.indexOf('await fetch(notionUrl'));
    // Habit diagnostics are not admissions inquiries; only the consultation form is recorded.
    expect(edge).toContain("recordsLedger: !('answers' in input)");
    expect(edge).toContain("'ledger_missing'");
  });
});

describe('consultation intake → admissions ledger idempotency conflict', () => {
  it('recognizes only the recorder conflict (23505 → 409) as a submission-id conflict', () => {
    const conflict = { code: '23505', message: 'admission request conflict' };
    expect(isAdmissionLedgerConflict(409, conflict)).toBe(true);
    expect(isAdmissionLedgerConflict(409, { code: '23505', message: 'duplicate key value violates unique constraint' })).toBe(false);
    expect(isAdmissionLedgerConflict(400, conflict)).toBe(false);
    expect(isAdmissionLedgerConflict(409, null)).toBe(false);
    expect(isMissingAdmissionLedger(409, conflict)).toBe(false);
  });

  it('answers a reused submission id with different content with 409 before any Notion write', () => {
    const edge = read('supabase/functions/consultation-intake/index.ts');
    expect(edge).toContain('isAdmissionLedgerConflict(');
    expect(edge).toContain("'ledger_conflict'");
    const conflictReturn = edge.search(/decision\.kind === 'conflict'[\s\S]{0,400}, 409\)/);
    expect(conflictReturn).toBeGreaterThan(0);
    expect(conflictReturn).toBeLessThan(edge.indexOf('await fetch(notionUrl'));
    // The missing-RPC fallback is unchanged and still the only tolerated failure.
    expect(edge).toMatch(/if \(isMissingAdmissionLedger\(rpcResponse\.status, errorBody\)\) return 'ledger_missing';/);
  });
});

// ── mixed-version claim binding: claim bound to the validated payload before any ledger/Notion write ──
describe('consultation intake payload-bound claim', () => {
  const fake = ({ boundMissing = false, legacyRows = {}, ledger = () => 'recorded' } = {}) => {
    // In-memory mirror of the database claim semantics (pglite tests cover the real SQL).
    const rows = new Map(Object.entries(legacyRows).map(([id, status]) => [id, { status, fingerprint: null, stale: false }]));
    const events = [];
    const deps = {
      claimBound: async (id, fingerprint) => {
        events.push('claimBound');
        if (boundMissing) return { missing: true };
        const row = rows.get(id);
        if (!row) { rows.set(id, { status: 'pending', fingerprint, stale: false }); return { state: 'claimed' }; }
        if (row.fingerprint === null || row.fingerprint !== fingerprint) return { state: 'conflict' };
        if (row.status === 'completed') return { state: 'completed' };
        if (row.status === 'failed') { row.status = 'pending'; return { state: 'claimed' }; }
        if (row.stale) { row.stale = false; return { state: 'reconcile' }; }
        return { state: 'pending' };
      },
      claimLegacy: async (id) => {
        events.push('claimLegacy');
        const row = rows.get(id);
        if (!row) { rows.set(id, { status: 'pending', fingerprint: null, stale: false }); return 'claimed'; }
        if (row.status === 'completed') return 'completed';
        if (row.status === 'failed') { row.status = 'pending'; return 'claimed'; }
        return 'pending';
      },
      recordLedger: async () => { events.push('recordLedger'); return ledger(); },
      releaseClaim: async (id) => { events.push('releaseClaim'); const row = rows.get(id); if (row?.status === 'pending') row.status = 'failed'; },
    };
    return { deps, events, rows };
  };
  const ID = '4f61bbcc-577d-4da8-a96c-0f83d50331d6';
  const consultation = (fingerprint) => ({ submissionId: ID, fingerprint, recordsLedger: true });

  it('fingerprints the normalized validated payload, not the raw request', async () => {
    const a = await consultationPayloadFingerprint(validateConsultationInput(validInput));
    const same = await consultationPayloadFingerprint(validateConsultationInput({ ...validInput, studentName: '홍길동', parentPhone: '01012345678', difficulties: ['개념 이해', '학습 자신감', '개념 이해'] }));
    const changed = await consultationPayloadFingerprint(validateConsultationInput({ ...validInput, learningGoal: '다른 목표' }));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(same).toBe(a);
    expect(changed).not.toBe(a);
    // Key order of the validated object does not matter.
    const validated = validateConsultationInput(validInput);
    const reordered = Object.fromEntries(Object.entries(validated).reverse());
    expect(await consultationPayloadFingerprint(reordered)).toBe(a);
  });

  it('detects only the exactly missing fingerprint-aware claim RPC', () => {
    const name = 'public.claim_consultation_intake_submission';
    expect(isMissingBoundClaim(404, { code: 'PGRST202', message: `Could not find the function ${name}(p_payload_fingerprint, p_submission_id) in the schema cache` })).toBe(true);
    expect(isMissingBoundClaim(404, { code: '42883', message: `function ${name}(uuid, text) does not exist` })).toBe(true);
    expect(isMissingBoundClaim(404, { code: 'PGRST202', message: `Could not find the function ${name}(p_submission_id) in the schema cache` })).toBe(false);
    expect(isMissingBoundClaim(404, { code: 'PGRST202', message: 'Could not find the function public.other(p_payload_fingerprint, p_submission_id)' })).toBe(false);
    expect(isMissingBoundClaim(403, { code: '42501', message: `permission denied for function ${name}` })).toBe(false);
    expect(isMissingBoundClaim(500, null)).toBe(false);
  });

  it('Edge-first (new Edge, old DB): falls back to the old flow so intake stays available', async () => {
    const { deps, events } = fake({ boundMissing: true, ledger: () => 'ledger_missing' });
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'proceed', claim: 'claimed', legacy: true });
    expect(events).toEqual(['claimBound', 'recordLedger', 'claimLegacy']);
  });

  it('migration-first legacy rows (null fingerprint): 409 conflict with no ledger row and no success', async () => {
    for (const status of ['completed', 'pending', 'failed']) {
      const { deps, events } = fake({ legacyRows: { [ID]: status } });
      expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'conflict' });
      expect(events).toEqual(['claimBound']);
    }
  });

  it('same payload keeps claimed/pending/completed; a different payload is a conflict before any write', async () => {
    const { deps, events, rows } = fake();
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toMatchObject({ kind: 'proceed', claim: 'claimed', legacy: false });
    expect(events).toEqual(['claimBound', 'recordLedger']);
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'pending' });
    events.length = 0;
    expect(await claimConsultationIntake(consultation('b'.repeat(64)), deps)).toEqual({ kind: 'conflict' });
    expect(events).toEqual(['claimBound']);
    rows.get(ID).stale = true;
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toMatchObject({ kind: 'proceed', claim: 'reconcile' });
    rows.get(ID).status = 'completed';
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'completed' });
  });

  it('releases a fresh claim when the ledger write fails so an immediate retry recovers', async () => {
    let fail = true;
    const { deps, events } = fake({ ledger: () => { if (fail) throw new Error('timeout'); return 'recorded'; } });
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'unavailable' });
    expect(events).toEqual(['claimBound', 'recordLedger', 'releaseClaim']);
    fail = false;
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toMatchObject({ kind: 'proceed', claim: 'claimed' });
  });

  it('releases and reports a conflict when the ledger reports one after the claim', async () => {
    const { deps, events } = fake({ ledger: () => 'ledger_conflict' });
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'conflict' });
    expect(events).toEqual(['claimBound', 'recordLedger', 'releaseClaim']);
  });

  it('does not release a reconcile claim (Notion may already hold the page) and never falls back on real errors', async () => {
    const { deps, events, rows } = fake({ ledger: () => { throw new Error('down'); } });
    rows.set(ID, { status: 'pending', fingerprint: 'a'.repeat(64), stale: true });
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), deps)).toEqual({ kind: 'unavailable' });
    expect(events).not.toContain('releaseClaim');
    const broken = fake();
    broken.deps.claimBound = async () => { throw new Error('503'); };
    expect(await claimConsultationIntake(consultation('a'.repeat(64)), broken.deps)).toEqual({ kind: 'unavailable' });
    expect(broken.events).toEqual([]);
  });

  it('does not record habit diagnostics in the admissions ledger', async () => {
    const { deps, events } = fake();
    expect(await claimConsultationIntake({ submissionId: ID, fingerprint: 'a'.repeat(64), recordsLedger: false }, deps)).toMatchObject({ kind: 'proceed' });
    expect(events).toEqual(['claimBound']);
  });

  it('wires the bound claim before the ledger and Notion in the Edge Function', () => {
    const edge = read('supabase/functions/consultation-intake/index.ts');
    const claimAt = edge.indexOf('await claimConsultationIntake(');
    expect(claimAt).toBeGreaterThan(0);
    expect(claimAt).toBeLessThan(edge.indexOf('await fetch(notionUrl'));
    expect(edge.indexOf('await checkConsultationRateLimit')).toBeLessThan(claimAt);
    expect(edge.indexOf('consultationPayloadFingerprint(')).toBeLessThan(claimAt);
    // The only ledger write happens inside the claim flow (after the bound claim).
    expect(edge.slice(0, claimAt)).not.toMatch(/await recordAdmissionInquiry\(/);
    expect(edge).toContain("p_payload_fingerprint");
    expect(edge).toMatch(/decision\.kind === 'conflict'[\s\S]{0,400}conflict: true[\s\S]{0,40}409\)/);
    expect(edge).toContain('isMissingBoundClaim(');
  });
});
